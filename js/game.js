// The pick-and-place game: random layout from a seed, clock, accuracy per cube, final score.
// JavaScript port of arena/game.py. Time is *simulated* time, so slow computers are not penalised.

import { COLORS } from './arena.js';

export const ZONE_HALF = 0.05;       // zones are 10 x 10 cm
export const CUBE_HALF = 0.02;       // cubes are 4 cm
export const TIME_LIMIT = 180;       // seconds per round
export const SETTLE = 0.5;           // cubes must rest this long before the round counts as done

/** Small, fast, repeatable random generator: the same seed always gives the same layout. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const uniform = (r, lo, hi) => lo + (hi - lo) * r();

export const cubeAccuracy = (d) => (d > ZONE_HALF ? 0 : 0.5 + 0.5 * (1 - d / ZONE_HALF));
export const roundScore = (accPct, secs) => Math.round(accPct * (0.5 + 0.5 * Math.max(0, 1 - secs / TIME_LIMIT)) * 10) / 10;

export class Game {
  constructor(arena) {
    this.arena = arena;
    this.round = 0;
    this.history = [];
    this.newRound();
  }

  newRound(seed) {
    this.round += 1;
    this.seed = seed ?? Math.floor(Math.random() * 2 ** 31);
    const r = rng(this.seed), a = this.arena;
    a.reset();

    // zones: three slots along the far side, colors shuffled, small jitter
    const slots = [-0.28, 0, 0.28];
    for (let i = slots.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [slots[i], slots[j]] = [slots[j], slots[i]]; }
    COLORS.forEach((c, i) => a.setZone(c, uniform(r, 0.60, 0.68), slots[i] + uniform(r, -0.04, 0.04)));

    // cubes: random spots in the near half, at least 11 cm apart, random yaw
    const placed = [];
    for (const c of COLORS) {
      let x, y;
      do { x = uniform(r, 0.32, 0.48); y = uniform(r, -0.32, 0.32); }
      while (placed.some(([px, py]) => Math.hypot(x - px, y - py) <= 0.11));
      placed.push([x, y]);
      a.setCube(c, x, y, uniform(r, -Math.PI / 4, Math.PI / 4));
    }
    a.forward();

    this.state = 'waiting';           // waiting -> running -> done
    this.tStart = null; this.tEnd = null;
    this.grips = 0;
    this.settledSince = null;
    this.result = null;
    this.log = [];                    // every control tick while running: target, yaw, gripper (for replay checks)
    this.idleTicks = 0;               // ticks before the first input (the robot just waits)
  }

  // ---------------------------------------------- events from the player
  onInput() { if (this.state === 'waiting') { this.state = 'running'; this.tStart = this.arena.time; } }
  onGrip() { this.onInput(); if (this.state === 'running') this.grips += 1; }

  finish(how = 'player') {
    if (this.state !== 'running') return this.result;
    this.state = 'done';
    this.tEnd = this.arena.time;
    this.result = this._score(how);
    this.history.push(this.result);
    return this.result;
  }

  /** Call once per control tick, after arena.step(). */
  update() {
    if (this.state === 'waiting') { this.idleTicks += 1; return; }
    if (this.state !== 'running') return;
    const a = this.arena;
    this.log.push([...a.target, a.yaw, a.closed ? 1 : 0]);
    if (this.elapsed() >= TIME_LIMIT) { this.finish('time'); return; }
    const st = this.cubeStatus();
    const allCorrect = COLORS.every((c) => st[c].correct);
    const still = Math.max(...COLORS.map((c) => a.cubeSpeed(c))) < 0.02;
    if (allCorrect && !a.closed && still) {
      this.settledSince ??= a.time;
      if (a.time - this.settledSince >= SETTLE) this.finish('complete');
    } else {
      this.settledSince = null;
    }
  }

  // ---------------------------------------------- state
  elapsed() {
    if (this.tStart === null) return 0;
    return (this.tEnd ?? this.arena.time) - this.tStart;
  }

  cubeStatus() {
    const a = this.arena, out = {};
    for (const c of COLORS) {
      const p = a.cubePos(c), z = a.zonePos(c);
      const onTable = p[2] < CUBE_HALF + 0.01 && p[2] > -0.01;
      const inside = (zz) => Math.max(Math.abs(p[0] - zz[0]), Math.abs(p[1] - zz[1])) < ZONE_HALF;
      out[c] = {
        correct: onTable && inside(z),
        wrongZone: onTable && COLORS.some((o) => o !== c && inside(a.zonePos(o))),
        offTable: p[2] < -0.05,
        distance: Math.hypot(p[0] - z[0], p[1] - z[1]),
      };
    }
    return out;
  }

  _score(how) {
    const st = this.cubeStatus();
    const cubes = COLORS.map((c) => {
      const s = st[c], acc = s.correct ? cubeAccuracy(s.distance) : 0;
      return { color: c, correct: s.correct, in_wrong_zone: s.wrongZone, off_table: s.offTable,
               distance_cm: Math.round(1000 * s.distance) / 10, accuracy: Math.round(1000 * acc) / 1000 };
    });
    const accuracy_pct = Math.round(1000 * cubes.reduce((s, c) => s + c.accuracy, 0) / cubes.length) / 10;
    const seconds = Math.round(100 * this.elapsed()) / 100;
    return { round: this.round, seed: this.seed, seconds, finished_by: how, accuracy_pct,
             score: roundScore(accuracy_pct, seconds), grips: this.grips, cubes,
             idle_ticks: this.idleTicks, ticks: this.log.length };
  }
}
