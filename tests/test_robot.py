"""Checks that the robot + IK can do the whole task: each cube into the zone of its color."""
import numpy as np

from arena.robot import COLORS, Arena


def drive(arena, goal, secs, yaw=0.0, speed=0.4):
    """Move the target toward goal at a limited speed (like a person would), for `secs` seconds."""
    goal = np.asarray(goal, float)
    for _ in range(int(secs * 60)):
        step = goal - arena.target
        n = np.linalg.norm(step)
        if n > speed / 60:
            step *= (speed / 60) / n
        arena.set_target(arena.target + step, yaw)
        arena.step()


def test_ik_tracks_target():
    a = Arena()
    goal = [0.45, -0.2, 0.10]
    drive(a, goal, 2.0)
    assert np.linalg.norm(a.tcp_pos - goal) < 0.01


def test_pick_all_three_cubes_into_matching_zones():
    a = Arena()
    for c in COLORS:
        p, z = a.cube_pos(c), a.zone_pos(c)
        drive(a, [p[0], p[1], 0.15], 2.0)
        drive(a, [p[0], p[1], 0.02], 1.0)
        a.set_gripper(True)
        drive(a, [p[0], p[1], 0.02], 0.5)
        drive(a, [p[0], p[1], 0.15], 0.8)
        assert a.cube_pos(c)[2] > 0.1, f"{c} cube was not lifted"
        drive(a, [z[0], z[1], 0.15], 2.0)
        drive(a, [z[0], z[1], 0.04], 0.8)
        a.set_gripper(False)
        drive(a, [z[0], z[1], 0.04], 0.4)
        drive(a, [z[0], z[1], 0.15], 0.6)
        q = a.cube_pos(c)
        assert abs(q[0] - z[0]) < 0.05 and abs(q[1] - z[1]) < 0.05 and q[2] < 0.03, f"{c} not in zone: {q}"


def test_workspace_limits():
    a = Arena()
    a.set_target([2.0, 2.0, -1.0], 5.0)
    assert np.all(a.target <= [0.75, 0.45, 0.40]) and a.target[2] >= 0.012
    assert abs(a.yaw) <= np.pi / 2 + 1e-9
