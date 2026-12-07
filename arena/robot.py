"""Franka Panda arena: load the scene and steer the gripper with Cartesian targets.

You give:   a target position for the gripper (x, y, z in metres), a yaw angle, open/closed.
It does:    differential inverse kinematics (IK) to turn that into 7 joint angles, then steps physics.

Frame: x = forward (away from the robot base), y = left, z = up. The table top is z = 0.
"""
from __future__ import annotations

from pathlib import Path

import mujoco
import numpy as np

MODEL = Path(__file__).resolve().parents[1] / "models" / "arena.xml"
COLORS = ("red", "green", "blue")

# Where the gripper may go (TCP = point between the fingertips)
WS_LO = np.array([0.25, -0.45, 0.012])
WS_HI = np.array([0.75, 0.45, 0.40])
GRIP_OPEN, GRIP_CLOSED = 255.0, 0.0
SUBSTEPS = 8              # physics steps per control tick: 8 x 2 ms = 16 ms (62.5 ticks per second)


def _rotz(a: float) -> np.ndarray:
    c, s = np.cos(a), np.sin(a)
    return np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]])


class Arena:
    def __init__(self, model_path: str | Path = MODEL):
        self.model = mujoco.MjModel.from_xml_path(str(model_path))
        self.data = mujoco.MjData(self.model)
        self._ik_data = mujoco.MjData(self.model)       # scratch copy for IK math
        m = self.model
        self.tcp = m.site("tcp").id
        self.arm = np.arange(7)                          # qpos / dof / ctrl index of joints 1-7
        self.lo, self.hi = m.jnt_range[self.arm, 0], m.jnt_range[self.arm, 1]
        self._mocap = {n: m.body(n).mocapid[0] for n in ("target", "target_shadow") + tuple(
            "zone_" + c for c in COLORS)}
        self._jacp, self._jacr = np.zeros((3, m.nv)), np.zeros((3, m.nv))
        self.control_dt = SUBSTEPS * m.opt.timestep          # simulated seconds per step() call
        self.reset()

    # ------------------------------------------------------------------ episode
    def reset(self) -> None:
        mujoco.mj_resetDataKeyframe(self.model, self.data, self.model.key("home").id)
        mujoco.mj_forward(self.model, self.data)
        self.q_home = self.data.qpos[self.arm].copy()
        self.q_des = self.q_home.copy()
        self.R_down = self.data.site_xmat[self.tcp].reshape(3, 3).copy()   # gripper pointing down, yaw 0
        self.home_pos = self.data.site_xpos[self.tcp].copy()
        self.target = self.home_pos.copy()
        self.yaw = 0.0
        self.closed = False
        self._show_target()

    # ------------------------------------------------------------------ commands
    def set_target(self, pos, yaw: float) -> None:
        self.target = np.clip(np.asarray(pos, float), WS_LO, WS_HI)
        self.yaw = float(np.clip(yaw, -np.pi / 2, np.pi / 2))
        self._show_target()

    def set_gripper(self, closed: bool) -> None:
        self.closed = bool(closed)
        self.data.ctrl[7] = GRIP_CLOSED if closed else GRIP_OPEN

    def step(self, n_substeps: int = SUBSTEPS, ik_iters: int = 2) -> None:
        """One control tick: IK toward the target, then n physics steps (8 x 2 ms = 16 ms)."""
        for _ in range(ik_iters):
            self._ik_iteration()
        self.data.ctrl[:7] = self.q_des
        mujoco.mj_step(self.model, self.data, nstep=n_substeps)

    # ------------------------------------------------------------------ state
    @property
    def tcp_pos(self) -> np.ndarray:
        return self.data.site_xpos[self.tcp].copy()

    def cube_pos(self, color: str) -> np.ndarray:
        return self.data.body("cube_" + color).xpos.copy()

    def zone_pos(self, color: str) -> np.ndarray:
        return self.data.mocap_pos[self._mocap["zone_" + color]].copy()

    # ------------------------------------------------------------------ internals
    def _ik_iteration(self, damping: float = 0.05, max_step: float = 0.01, posture_gain: float = 0.05):
        """Damped-least-squares IK on the *desired* joint angles (so the command stays smooth)."""
        m, d2 = self.model, self._ik_data
        d2.qpos[:] = self.data.qpos
        d2.qpos[self.arm] = self.q_des
        mujoco.mj_kinematics(m, d2)
        mujoco.mj_comPos(m, d2)

        pos = d2.site_xpos[self.tcp]
        R = d2.site_xmat[self.tcp].reshape(3, 3)
        R_goal = _rotz(self.yaw) @ self.R_down
        e_pos = np.clip(self.target - pos, -max_step, max_step)
        e_rot = 0.5 * sum(np.cross(R[:, i], R_goal[:, i]) for i in range(3))
        e = np.concatenate([e_pos, e_rot])

        mujoco.mj_jacSite(m, d2, self._jacp, self._jacr, self.tcp)
        J = np.vstack([self._jacp[:, self.arm], self._jacr[:, self.arm]])            # 6 x 7
        dq = J.T @ np.linalg.solve(J @ J.T + damping ** 2 * np.eye(6), e)
        # 7 joints, 6 goals: use the spare freedom to stay close to the home posture
        N = np.eye(7) - np.linalg.pinv(J) @ J
        dq += N @ (posture_gain * (self.q_home - self.q_des))
        self.q_des = np.clip(self.q_des + dq, self.lo, self.hi)

    def _show_target(self) -> None:
        d = self.data
        d.mocap_pos[self._mocap["target"]] = self.target
        d.mocap_pos[self._mocap["target_shadow"]] = [self.target[0], self.target[1], 0.0008]
