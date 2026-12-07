"""Game logic: random layouts are solvable, the clock and scoring behave."""
import json

import numpy as np
import pytest

from arena.game import TIME_LIMIT, Game, cube_accuracy, round_score
from arena.robot import COLORS, Arena


def drive(game, goal, secs, yaw=0.0, speed=0.4):
    a = game.arena
    goal = np.asarray(goal, float)
    for _ in range(int(secs * 60)):
        step = goal - a.target
        n = np.linalg.norm(step)
        if n > speed / 60:
            step *= (speed / 60) / n
        a.set_target(a.target + step, yaw)
        game.on_input()
        a.step()
        game.update()


def cube_yaw(a, color):
    adr = a.model.joint("cube_" + color).qposadr[0]
    w, _, _, z = a.data.qpos[adr + 3:adr + 7]
    yaw = 2 * np.arctan2(z, w)
    return (yaw + np.pi / 4) % (np.pi / 2) - np.pi / 4          # a cube looks the same every 90 degrees


def solve(game):
    a = game.arena
    for c in COLORS:
        p, z, yaw = a.cube_pos(c), a.zone_pos(c), cube_yaw(a, c)
        drive(game, [p[0], p[1], 0.15], 2.0, yaw)
        drive(game, [p[0], p[1], 0.02], 1.0, yaw)
        a.set_gripper(True); game.on_grip()
        drive(game, [p[0], p[1], 0.02], 0.5, yaw)
        drive(game, [p[0], p[1], 0.15], 0.8, yaw)
        drive(game, [z[0], z[1], 0.15], 2.0, yaw)
        drive(game, [z[0], z[1], 0.04], 0.8, yaw)
        a.set_gripper(False); game.on_grip()
        drive(game, [z[0], z[1], 0.04], 0.4, yaw)
        drive(game, [z[0], z[1], 0.15], 0.6, yaw)
    drive(game, a.target, 1.0)


@pytest.mark.parametrize("seed", [1, 2, 3, 4, 5, 6])
def test_random_layouts_are_solvable_and_score_high(seed, tmp_path):
    game = Game(Arena(), tmp_path / "results.jsonl")
    game.new_round(seed)
    solve(game)
    assert game.state == "done" and game.result.finished_by == "complete", game.cube_status()
    r = game.result
    assert r.accuracy_pct > 70 and all(c["correct"] for c in r.cubes)
    assert 10 < r.seconds < 60 and r.grips == 6
    line = json.loads((tmp_path / "results.jsonl").read_text().splitlines()[-1])
    assert line["score"] == r.score and line["seed"] == seed


def test_layout_is_repeatable_from_seed():
    g = Game(Arena())
    g.new_round(42)
    first = [g.arena.cube_pos(c) for c in COLORS] + [g.arena.zone_pos(c) for c in COLORS]
    g.new_round(42)
    second = [g.arena.cube_pos(c) for c in COLORS] + [g.arena.zone_pos(c) for c in COLORS]
    assert np.allclose(first, second)


def test_clock_waits_for_first_input_and_player_can_finish():
    g = Game(Arena())
    for _ in range(60):
        g.arena.step(); g.update()
    assert g.state == "waiting" and g.elapsed() == 0.0
    g.on_input()
    for _ in range(120):
        g.arena.step(); g.update()
    assert g.elapsed() == pytest.approx(120 * g.arena.control_dt)
    r = g.finish()
    assert r.finished_by == "player" and r.accuracy_pct == 0.0 and r.score == 0.0


def test_scoring_formulas():
    assert cube_accuracy(0.0) == 1.0 and cube_accuracy(0.05) == 0.5 and cube_accuracy(0.06) == 0.0
    assert round_score(100, 0) == 100 and round_score(100, TIME_LIMIT) == 50 and round_score(0, 10) == 0
