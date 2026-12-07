"""The pick-and-place game: random layout, timer, accuracy per cube, final score.

Time is measured in *simulated* seconds (data.time), so a slow computer does not make anyone's score worse.
"""
from __future__ import annotations

import json
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path

import numpy as np

from .robot import COLORS, Arena

ZONE_HALF = 0.05          # zones are 10 x 10 cm
CUBE_HALF = 0.02          # cubes are 4 cm
TIME_LIMIT = 180.0        # seconds per round
SETTLE = 0.5              # cubes must rest this long before the round counts as done


@dataclass
class CubeResult:
    color: str
    correct: bool             # resting inside the zone of its own color
    in_wrong_zone: bool
    off_table: bool
    distance_cm: float        # horizontal distance from the centre of its zone
    accuracy: float           # 0..1  (0 = not in its zone, 0.5 = at the zone edge, 1 = dead centre)


@dataclass
class RoundResult:
    round: int
    seed: int
    seconds: float
    finished_by: str          # "complete" | "player" | "time"
    accuracy_pct: float
    score: float
    grips: int
    cubes: list = field(default_factory=list)


def cube_accuracy(distance: float) -> float:
    """1.0 in the centre, 0.5 at the zone edge, 0 outside."""
    if distance > ZONE_HALF:
        return 0.0
    return 0.5 + 0.5 * (1.0 - distance / ZONE_HALF)


def round_score(accuracy_pct: float, seconds: float) -> float:
    """Half the points for accuracy alone, the other half shrink linearly with time (0 at the limit)."""
    time_factor = max(0.0, 1.0 - seconds / TIME_LIMIT)
    return round(accuracy_pct * (0.5 + 0.5 * time_factor), 1)


class Game:
    def __init__(self, arena: Arena, results_file: str | Path | None = None):
        self.arena = arena
        self.results_file = Path(results_file) if results_file else None
        self.round = 0
        self.history: list[RoundResult] = []
        self.new_round()

    # ------------------------------------------------------------------ layout
    def new_round(self, seed: int | None = None) -> None:
        self.round += 1
        self.seed = int(seed if seed is not None else np.random.SeedSequence().entropy % 2**31)
        rng = np.random.default_rng(self.seed)
        a = self.arena
        a.reset()

        # zones: three slots along the far side of the table, colors shuffled, a little jitter
        slots_y = np.array([-0.28, 0.0, 0.28])
        order = rng.permutation(3)
        zones = {}
        for i, c in enumerate(COLORS):
            zones[c] = np.array([rng.uniform(0.60, 0.68), slots_y[order[i]] + rng.uniform(-0.04, 0.04)])
            a.data.mocap_pos[a.model.body("zone_" + c).mocapid[0]] = [*zones[c], 0.0005]

        # cubes: random spots in the near half, not too close to each other, random yaw
        placed = []
        for c in COLORS:
            while True:
                xy = np.array([rng.uniform(0.32, 0.48), rng.uniform(-0.32, 0.32)])
                if all(np.linalg.norm(xy - p) > 0.11 for p in placed):
                    break
            placed.append(xy)
            yaw = rng.uniform(-np.pi / 4, np.pi / 4)
            adr = a.model.joint("cube_" + c).qposadr[0]
            a.data.qpos[adr:adr + 7] = [xy[0], xy[1], CUBE_HALF, np.cos(yaw / 2), 0, 0, np.sin(yaw / 2)]
        import mujoco
        mujoco.mj_forward(a.model, a.data)

        self.state = "waiting"            # waiting -> running -> done
        self.t_start = None
        self.t_end = None
        self.grips = 0
        self._settled_since = None
        self.result: RoundResult | None = None

    # ------------------------------------------------------------------ events from the player
    def on_input(self) -> None:
        """Call whenever the player moves or grips: the clock starts at the first input."""
        if self.state == "waiting":
            self.state, self.t_start = "running", self.arena.data.time

    def on_grip(self) -> None:
        self.on_input()
        if self.state == "running":
            self.grips += 1

    def finish(self, how: str = "player") -> RoundResult | None:
        if self.state != "running":
            return self.result
        self.state, self.t_end = "done", self.arena.data.time
        self.result = self._score(how)
        self.history.append(self.result)
        if self.results_file:
            self.results_file.parent.mkdir(parents=True, exist_ok=True)
            with self.results_file.open("a") as f:
                f.write(json.dumps({**asdict(self.result), "when": time.strftime("%Y-%m-%dT%H:%M:%S")}) + "\n")
        return self.result

    # ------------------------------------------------------------------ every tick
    def update(self) -> None:
        if self.state != "running":
            return
        if self.elapsed() >= TIME_LIMIT:
            self.finish("time")
            return
        status = self.cube_status()
        all_correct = all(s["correct"] for s in status.values())
        if all_correct and not self.arena.closed and max(self._cube_speeds()) < 0.02:
            self._settled_since = self._settled_since or self.arena.data.time
            if self.arena.data.time - self._settled_since >= SETTLE:
                self.finish("complete")
        else:
            self._settled_since = None

    # ------------------------------------------------------------------ state
    def elapsed(self) -> float:
        if self.t_start is None:
            return 0.0
        end = self.t_end if self.t_end is not None else self.arena.data.time
        return end - self.t_start

    def cube_status(self) -> dict:
        a, out = self.arena, {}
        for c in COLORS:
            p = a.cube_pos(c)
            on_table = p[2] < CUBE_HALF + 0.01 and p[2] > -0.01
            d = float(np.linalg.norm(p[:2] - a.zone_pos(c)[:2]))
            wrong = any(np.max(np.abs(p[:2] - a.zone_pos(o)[:2])) < ZONE_HALF for o in COLORS if o != c)
            inside = np.max(np.abs(p[:2] - a.zone_pos(c)[:2])) < ZONE_HALF
            out[c] = {"correct": bool(on_table and inside), "wrong_zone": bool(on_table and wrong),
                      "off_table": bool(p[2] < -0.05), "distance": d}
        return out

    def _cube_speeds(self):
        a = self.arena
        return [float(np.linalg.norm(a.data.qvel[a.model.joint("cube_" + c).dofadr[0]:][:3])) for c in COLORS]

    def _score(self, how: str) -> RoundResult:
        cubes = []
        for c, s in self.cube_status().items():
            acc = cube_accuracy(s["distance"]) if s["correct"] else 0.0
            cubes.append(asdict(CubeResult(c, s["correct"], s["wrong_zone"], s["off_table"],
                                           round(100 * s["distance"], 1), round(acc, 3))))
        accuracy_pct = round(100 * float(np.mean([cb["accuracy"] for cb in cubes])), 1)
        seconds = round(self.elapsed(), 2)
        return RoundResult(self.round, self.seed, seconds, how, accuracy_pct,
                           round_score(accuracy_pct, seconds), self.grips, cubes)
