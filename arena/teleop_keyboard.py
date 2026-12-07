"""Drive the Franka Panda with the keyboard, in a MuJoCo window.

    python -m arena.teleop_keyboard

Keys are relative to the camera, so "up arrow" always moves away from you, even after you orbit the view.
  Arrows      move on the table plane          W / S   up / down
  Q / E       rotate gripper                   SPACE   close / open gripper
  SHIFT       hold for slow, precise moves     H       gripper back home
  ENTER       finish the round now             N       new round (new random layout)
  R           restart this round               C       reset camera
  Mouse       left-drag = orbit, right-drag = pan, wheel = zoom          ESC quit

Each finished round is appended to results/local_results.jsonl.

The window is drawn straight to the screen with GLFW + MuJoCo's own renderer (the same way the official
MuJoCo viewer works), so no off-screen copy of the picture is needed.
"""
from __future__ import annotations

import glfw
import mujoco
import numpy as np

from .game import TIME_LIMIT, Game
from .robot import COLORS, Arena

SPEED = 0.25          # m/s for normal moves
SLOW = 0.3            # speed factor while SHIFT is held
YAW_SPEED = 1.5       # rad/s

HELP = ("Arrows\nW / S\nQ / E\nSPACE\nSHIFT\nENTER\nN / R\nH / C\nMouse\nESC\nF1",
        "move on table\nup / down\nrotate gripper\nclose / open gripper\nslow, precise\nfinish round\n"
        "new round / restart round\nhome / reset camera\ndrag = orbit, right-drag = pan, wheel = zoom\n"
        "quit\nhide this help")
RESULTS_FILE = "results/local_results.jsonl"


def plane_axes(azimuth_deg: float):
    """Unit vectors on the table for 'screen up' (forward) and 'screen right', from the camera azimuth."""
    a = np.radians(azimuth_deg)
    return np.array([np.cos(a), np.sin(a), 0.0]), np.array([np.sin(a), -np.cos(a), 0.0])


def key_velocity(held: set, forward, right):
    """Held keys -> target velocity (m/s) and yaw rate (rad/s)."""
    k = lambda key: 1.0 if key in held else 0.0
    v = forward * (k(glfw.KEY_UP) - k(glfw.KEY_DOWN)) + right * (k(glfw.KEY_RIGHT) - k(glfw.KEY_LEFT))
    v[2] += k(glfw.KEY_W) - k(glfw.KEY_S)
    n = np.linalg.norm(v)
    if n > 1:
        v /= n
    slow = glfw.KEY_LEFT_SHIFT in held or glfw.KEY_RIGHT_SHIFT in held
    f = SLOW if slow else 1.0
    return v * SPEED * f, YAW_SPEED * f * (k(glfw.KEY_Q) - k(glfw.KEY_E))


class TeleopApp:
    def __init__(self, width: int = 1280, height: int = 760, visible: bool = True):
        if not glfw.init():
            raise RuntimeError("GLFW could not start (is a display available?)")
        glfw.window_hint(glfw.VISIBLE, glfw.TRUE if visible else glfw.FALSE)
        glfw.window_hint(glfw.SAMPLES, 4)                       # anti-aliasing
        self.window = glfw.create_window(width, height, "Pick-Place Arena: keyboard teleop", None, None)
        glfw.make_context_current(self.window)
        glfw.swap_interval(1)                                   # sync to the monitor refresh

        self.arena = Arena()
        self.game = Game(self.arena, RESULTS_FILE)
        self.sim_hz = 1.0 / self.arena.control_dt               # 62.5 control ticks per second
        m = self.arena.model
        self.scene = mujoco.MjvScene(m, maxgeom=10000)
        self.context = mujoco.MjrContext(m, mujoco.mjtFontScale.mjFONTSCALE_150)
        self.opt = mujoco.MjvOption()
        self.pert = mujoco.MjvPerturb()
        self.cam = mujoco.MjvCamera()
        self.reset_camera()

        self.held: set[int] = set()
        self.show_help = True
        self._mouse = {"left": False, "right": False, "x": 0.0, "y": 0.0}
        self._accum = 0.0
        self._last = glfw.get_time()
        self.fps = 0.0

        glfw.set_key_callback(self.window, self.on_key)
        glfw.set_mouse_button_callback(self.window, self.on_mouse_button)
        glfw.set_cursor_pos_callback(self.window, self.on_mouse_move)
        glfw.set_scroll_callback(self.window, self.on_scroll)

    # ------------------------------------------------------------------ input
    def reset_camera(self):
        self.cam.lookat[:] = (0.5, 0.0, 0.05)
        self.cam.distance, self.cam.azimuth, self.cam.elevation = 1.25, 180.0, -42.0

    def on_key(self, _win, key, _scancode, action, _mods):
        if action == glfw.PRESS:
            self.held.add(key)
            if key == glfw.KEY_ESCAPE:
                glfw.set_window_should_close(self.window, True)
            elif key == glfw.KEY_SPACE and self.game.state != "done":
                self.arena.set_gripper(not self.arena.closed)
                self.game.on_grip()
            elif key == glfw.KEY_H and self.game.state != "done":
                self.arena.set_target(self.arena.home_pos, 0.0)
                self.game.on_input()
            elif key == glfw.KEY_ENTER:
                self.game.finish("player")
            elif key == glfw.KEY_N:
                self.game.new_round()
            elif key == glfw.KEY_R:
                self.game.new_round(self.game.seed)
            elif key == glfw.KEY_C:
                self.reset_camera()
            elif key == glfw.KEY_F1:
                self.show_help = not self.show_help
        elif action == glfw.RELEASE:
            self.held.discard(key)

    def on_mouse_button(self, win, button, action, _mods):
        down = action == glfw.PRESS
        if button == glfw.MOUSE_BUTTON_LEFT:
            self._mouse["left"] = down
        elif button == glfw.MOUSE_BUTTON_RIGHT:
            self._mouse["right"] = down
        self._mouse["x"], self._mouse["y"] = glfw.get_cursor_pos(win)

    def on_mouse_move(self, win, x, y):
        dx, dy = x - self._mouse["x"], y - self._mouse["y"]
        self._mouse["x"], self._mouse["y"] = x, y
        _, height = glfw.get_window_size(win)
        if self._mouse["left"]:
            action = mujoco.mjtMouse.mjMOUSE_ROTATE_V
        elif self._mouse["right"]:
            action = mujoco.mjtMouse.mjMOUSE_MOVE_H
        else:
            return
        mujoco.mjv_moveCamera(self.arena.model, action, dx / height, dy / height, self.cam)
        self.cam.elevation = float(np.clip(self.cam.elevation, -89, -5))

    def on_scroll(self, _win, _dx, dy):
        mujoco.mjv_moveCamera(self.arena.model, mujoco.mjtMouse.mjMOUSE_ZOOM, 0, 0.05 * dy, self.cam)   # wheel up = zoom in

    # ------------------------------------------------------------------ loop
    def tick(self, dt: float):
        """Move the target from held keys, then step the robot. Keeps simulated time in step with real time."""
        step = 1.0 / self.sim_hz
        self._accum = min(self._accum + dt, 0.1)               # never try to catch up more than 0.1 s
        while self._accum >= step:
            a, g = self.arena, self.game
            if g.state != "done":                                 # controls are frozen on the results screen
                forward, right = plane_axes(self.cam.azimuth)
                vel, yaw_rate = key_velocity(self.held, forward, right)
                if np.any(vel) or yaw_rate:
                    g.on_input()                                  # first movement starts the clock
                a.set_target(a.target + vel * step, a.yaw + yaw_rate * step)
            a.step()
            g.update()
            self._accum -= step

    def render(self):
        w, h = glfw.get_framebuffer_size(self.window)
        viewport = mujoco.MjrRect(0, 0, w, h)
        mujoco.mjv_updateScene(self.arena.model, self.arena.data, self.opt, self.pert, self.cam,
                               mujoco.mjtCatBit.mjCAT_ALL, self.scene)
        mujoco.mjr_render(viewport, self.scene, self.context)
        a, g, t = self.arena, self.game, self.arena.target
        clock = {"waiting": "move to start", "running": f"{g.elapsed():5.1f} / {TIME_LIMIT:.0f} s",
                 "done": f"{g.elapsed():5.1f} s  (finished)"}[g.state]
        cubes = g.cube_status()
        marks = "  ".join(f"{c}:{'OK' if cubes[c]['correct'] else ('WRONG' if cubes[c]['wrong_zone'] else '--')}"
                          for c in COLORS)
        mujoco.mjr_overlay(mujoco.mjtFont.mjFONT_NORMAL, mujoco.mjtGridPos.mjGRID_TOPLEFT, viewport,
                           "Round\nTime\nCubes\nGripper\nTarget",
                           f"{g.round}\n{clock}\n{marks}\n{'CLOSED' if a.closed else 'open'}  "
                           f"(yaw {np.degrees(a.yaw):+.0f} deg)\n"
                           f"x {t[0]:+.3f}  y {t[1]:+.3f}  z {t[2]:+.3f} m", self.context)
        mujoco.mjr_overlay(mujoco.mjtFont.mjFONT_NORMAL, mujoco.mjtGridPos.mjGRID_BOTTOMRIGHT, viewport,
                           f"{self.fps:.0f} fps", "", self.context)
        if g.state == "done" and g.result:
            r = g.result
            left = "RESULT\n\nTime\nAccuracy\nScore\nGrips\n" + "\n".join(c["color"] for c in r.cubes) + \
                   "\n\nN = next round"
            right = (f"({r.finished_by})\n\n{r.seconds:.1f} s\n{r.accuracy_pct:.1f} %\n{r.score:.1f} / 100\n"
                     f"{r.grips}\n" + "\n".join(
                         (f"in zone, {c['distance_cm']:.1f} cm off centre" if c["correct"] else
                          "in WRONG zone" if c["in_wrong_zone"] else
                          "fell off table" if c["off_table"] else "not placed") for c in r.cubes) + "\n\nR = retry")
            mujoco.mjr_overlay(mujoco.mjtFont.mjFONT_NORMAL, mujoco.mjtGridPos.mjGRID_TOPRIGHT, viewport,
                               left, right, self.context)
        if self.show_help and g.state != "done":
            mujoco.mjr_overlay(mujoco.mjtFont.mjFONT_NORMAL, mujoco.mjtGridPos.mjGRID_BOTTOMLEFT, viewport,
                               HELP[0], HELP[1], self.context)
        return viewport

    def run(self):
        while not glfw.window_should_close(self.window):
            now = glfw.get_time()
            dt, self._last = now - self._last, now
            if dt > 0:
                self.fps = 0.95 * self.fps + 0.05 / dt if self.fps else 1.0 / dt
            self.tick(dt)
            self.render()
            glfw.swap_buffers(self.window)
            glfw.poll_events()
        self.close()

    def close(self):
        self.context.free()
        glfw.terminate()


def main():
    TeleopApp().run()


if __name__ == "__main__":
    main()
