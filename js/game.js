// The pick-and-place game: random layout from a seed, clock, accuracy per cube, final score.
// JavaScript port of arena/game.py. Time is *simulated* time, so slow computers are not penalised.

import { COLORS } from './arena.js';

export const ZONE_HALF = 0.05;       // zones are 10 x 10 cm
export const CUBE_HALF = 0.02;       // cubes are 4 cm
export const TIME_LIMIT = 180;       // seconds per round
export const SETTLE = 0.5;           // cubes must rest this long before the round counts as done
export const PAD_HALF = 0.045;       // stacking pad is 9 x 9 cm
export const STACK_TOL = 0.02;       // a cube more than 2 cm off the one below gets no alignment points
export const LEVEL_TOL = 0.012;      // height tolerance for 'this cube is at stack level k'
export const STATE_EVERY = 60;       // full simulation snapshot every 60 ticks (about 1 s), see Arena.snapshot()
const HIDDEN = -0.3;                 // z for zones / pad that are not used in this round (under the table top)
// Bump this whenever the scene, physics, IK or scoring change: episodes are only replayable with the
// exact code + model version that recorded them (tag that commit in git, e.g. `git tag data-v1`).
export const DATA_VERSION = 'arena-2';

// Games. 'sort': each cube into the zone of its color, any order. 'stack': build a tower on the dark pad in the
// order shown (order[0] at the bottom). 'sequence' (zones, in a given order) was game 2 in arena-1 and is kept
// only so old episodes still replay.
export const TASKS = ['sort', 'stack', 'sequence'];
export const TASK_NAMES = { sort: 'sort', stack: 'stack', sequence: 'in order' };
/** Plain-language instruction for a round: shown to the player, and stored as the language label of the
 *  episode (used later for language-conditioned robot policies). */
export function instruction(task, order) {
  if (task === 'stack') return `Stack the cubes on the dark pad: ${order[0]} at the bottom, ${order[1]} in the middle, ${order[2]} on top.`;
  if (task === 'sequence') return `Place the ${order[0]} cube, then the ${order[1]} cube, then the ${order[2]} cube into the zones of the same color.`;
  return 'Put each colored cube into the zone of the same color.';
}
export const SOURCE = { none: 0, keyboard: 1, hand: 2 };    // who moved the robot in a tick (logged)
const HOLD_DIST = 0.06;                                    // cube this close to the closed gripper = being held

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

  newRound(seed, task = 'sort') {
    this.round += 1;
    this.seed = seed ?? Math.floor(Math.random() * 2 ** 31);
    this.task = TASKS.includes(task) ? task : 'sort';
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

    // the required order (stack / sequence; drawn after the layout so every task gets the same cube layout)
    this.order = COLORS.slice();
    for (let i = 2; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [this.order[i], this.order[j]] = [this.order[j], this.order[i]]; }
    this.instruction = instruction(this.task, this.order);

    // stacking pad: drawn last (keeps the other draws identical). Only one of zones / pad is on the table.
    const pad = [uniform(r, 0.58, 0.66), uniform(r, -0.2, 0.2)];
    if (this.task === 'stack') { COLORS.forEach((c) => a.setZone(c, 0, 0, HIDDEN)); a.setPad(pad[0], pad[1]); }
    else a.setPad(pad[0], pad[1], HIDDEN);
    a.forward();

    this.state = 'waiting';           // waiting -> running -> done
    this.tStart = null; this.tEnd = null;
    this.grips = 0;
    this.settledSince = null;
    this.result = null;
    this.log = [];                    // every control tick while running: target, yaw, gripper (for replay checks)
    this.idleTicks = 0;               // ticks before the first input (the robot just waits)
    this.placedAt = {};               // colour -> time the cube came to rest in its zone (null = not there now)
    this.events = [];                 // grasp / release / place / remove, with times: automatic labels
    this.states = [];                 // [tick, ...Arena.snapshot()] every STATE_EVERY ticks + at the end
    this._closedBefore = false;
  }

  // ---------------------------------------------- events from the player
  onInput() { if (this.state === 'waiting') { this.state = 'running'; this.tStart = this.arena.time; } }
  onGrip() { this.onInput(); if (this.state === 'running') this.grips += 1; }

  finish(how = 'player') {
    // finishing before the first move is allowed too (e.g. the camera found no hand): 0 s, nothing placed
    if (this.state === 'waiting') { this.state = 'running'; this.tStart = this.arena.time; }
    if (this.state !== 'running') return this.result;
    this.state = 'done';
    this.tEnd = this.arena.time;
    this.states.push([this.log.length, ...this.arena.snapshot()]);      // final state
    this.result = this._score(how);
    this.history.push(this.result);
    return this.result;
  }

  /** Call once per control tick, after arena.step(). src = who moved the robot (SOURCE), only logged. */
  update(src = SOURCE.none) {
    if (this.state === 'waiting') { this.idleTicks += 1; return; }
    if (this.state !== 'running') return;
    const a = this.arena;
    this.log.push([...a.target, a.yaw, a.closed ? 1 : 0, src]);
    if (this.log.length % STATE_EVERY === 0) this.states.push([this.log.length, ...a.snapshot()]);
    if (this.elapsed() >= TIME_LIMIT) { this.finish('time'); return; }
    const st = this.goalStatus();
    this._trackEvents(st);
    const allCorrect = this.task === 'stack' ? this.stack().cubes.length === 3 : COLORS.every((c) => st[c].correct);
    const still = Math.max(...COLORS.map((c) => a.cubeSpeed(c))) < 0.02;
    if (allCorrect && !a.closed && still) {
      this.settledSince ??= a.time;
      if (a.time - this.settledSince >= SETTLE) this.finish('complete');
    } else {
      this.settledSince = null;
    }
  }

  // ---------------------------------------------- events (grasp, release, place) = automatic labels
  heldCube() {
    const a = this.arena;
    if (!a.closed) return null;
    const tcp = a.tcpPos;
    let best = null, bestD = HOLD_DIST;
    for (const c of COLORS) {
      const p = a.cubePos(c), d = Math.hypot(p[0] - tcp[0], p[1] - tcp[1], p[2] - tcp[2]);
      if (d < bestD) { best = c; bestD = d; }
    }
    return best;
  }

  _trackEvents(st) {
    const a = this.arena, t = Math.round(100 * this.elapsed()) / 100;
    if (a.closed !== this._closedBefore) {
      this._closedBefore = a.closed;
      const c = a.closed ? this.heldCube() : this._lastHeld ?? null;
      this.events.push({ t, type: a.closed ? 'close' : 'open', cube: c });
    }
    const held = this.heldCube();
    if (held) this._lastHeld = held;
    for (const c of COLORS) {
      const resting = st[c].correct && held !== c && a.cubeSpeed(c) < 0.03;
      if (resting && this.placedAt[c] == null) { this.placedAt[c] = t; this.events.push({ t, type: 'placed', cube: c }); }
      else if (!st[c].correct && this.placedAt[c] != null) { this.placedAt[c] = null; this.events.push({ t, type: 'removed', cube: c }); }
    }
  }

  /** Order in which cubes arrived in their zones (only cubes that are there now). */
  placedOrder() {
    return COLORS.filter((c) => this.placedAt[c] != null).sort((x, y) => this.placedAt[x] - this.placedAt[y]);
  }

  /** For the HUD (stack / sequence): the colour that should be placed next (null when all are placed). */
  nextInOrder() {
    const done = this.task === 'stack' ? this.stack().cubes : this.placedOrder();
    for (let i = 0; i < 3; i++) if (done[i] !== this.order[i]) return this.order[i];
    return null;
  }

  /** The tower on the pad, bottom first: cubes = colours that stand on the pad / on each other (a cube counts
   *  at level k if it rests at the height of level k and overlaps the cube below; level 0 must be on the pad).
   *  offsets[k] = horizontal distance to the pad centre (k = 0) or to the cube below (m). */
  stack() {
    const a = this.arena, pad = a.padPos(), cubes = [], offsets = [];
    let below = pad, half = PAD_HALF;
    for (let k = 0; k < 3; k++) {
      const z = CUBE_HALF + 2 * CUBE_HALF * k;
      let best = null, bestD = Infinity;
      for (const c of COLORS) {
        if (cubes.includes(c)) continue;
        const p = a.cubePos(c);
        if (Math.abs(p[2] - z) > LEVEL_TOL) continue;
        const inside = k === 0 ? Math.max(Math.abs(p[0] - below[0]), Math.abs(p[1] - below[1])) < half
                               : Math.hypot(p[0] - below[0], p[1] - below[1]) < 1.5 * STACK_TOL;
        const d = Math.hypot(p[0] - below[0], p[1] - below[1]);
        if (inside && d < bestD) { best = c; bestD = d; }
      }
      if (!best) break;
      cubes.push(best); offsets.push(bestD);
      below = a.cubePos(best);
    }
    return { cubes, offsets };
  }

  /** Per colour: is the cube where this round's task wants it ('correct'), plus details. */
  goalStatus() {
    if (this.task !== 'stack') return this.cubeStatus();
    const st = this.cubeStatus(), { cubes } = this.stack();
    for (const c of COLORS) st[c] = { ...st[c], correct: cubes.includes(c), wrongZone: false, level: cubes.indexOf(c) };
    return st;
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
    if (this.task === 'stack') return this._scoreStack(how);
    const st = this.cubeStatus();
    const placed = this.placedOrder();
    const cubes = COLORS.map((c) => {
      const s = st[c];
      // sequence task: a cube placed out of the shown order counts half
      const rank = placed.indexOf(c);
      const inOrder = this.task !== 'sequence' || (rank >= 0 && this.order[rank] === c);
      const acc = s.correct ? cubeAccuracy(s.distance) * (inOrder ? 1 : 0.5) : 0;
      return { color: c, correct: s.correct, in_wrong_zone: s.wrongZone, off_table: s.offTable,
               distance_cm: Math.round(1000 * s.distance) / 10, accuracy: Math.round(1000 * acc) / 1000,
               in_order: s.correct ? inOrder : null };
    });
    const accuracy_pct = Math.round(1000 * cubes.reduce((s, c) => s + c.accuracy, 0) / cubes.length) / 10;
    const seconds = Math.round(100 * this.elapsed()) / 100;
    return { round: this.round, seed: this.seed, seconds, finished_by: how, accuracy_pct,
             score: roundScore(accuracy_pct, seconds), grips: this.grips, cubes,
             idle_ticks: this.idleTicks, ticks: this.log.length, version: DATA_VERSION,
             task: this.task, order: this.task === 'sequence' ? this.order : null, placed_order: placed,
             order_errors: cubes.filter((c) => c.in_order === false).length, instruction: this.instruction,
             events: this.events.slice(0, 200) };
  }

  /** Stack scoring, per cube: on the right level and aligned = up to 1 (0.5 + 0.5 x alignment); in the tower but
   *  on the wrong level = half of that; not in the tower = 0. Alignment: distance to the pad centre (bottom cube,
   *  tolerance = pad half size) or to the cube below (tolerance 2 cm). */
  _scoreStack(how) {
    const a = this.arena, pad = a.padPos(), { cubes: tower, offsets } = this.stack();
    const cubes = COLORS.map((c) => {
      const level = tower.indexOf(c), p = a.cubePos(c), inTower = level >= 0;
      const tol = level === 0 ? PAD_HALF : STACK_TOL;
      const align = inTower ? Math.max(0, 1 - offsets[level] / tol) : 0;
      const inOrder = inTower ? this.order[level] === c : null;
      const acc = inTower ? (0.5 + 0.5 * align) * (inOrder ? 1 : 0.5) : 0;
      return { color: c, correct: inTower, level: inTower ? level : null, target_level: this.order.indexOf(c),
               offset_mm: inTower ? Math.round(10000 * offsets[level]) / 10 : null, off_table: p[2] < -0.05,
               distance_cm: Math.round(1000 * Math.hypot(p[0] - pad[0], p[1] - pad[1])) / 10,
               accuracy: Math.round(1000 * acc) / 1000, in_order: inOrder, in_wrong_zone: false };
    });
    const accuracy_pct = Math.round(1000 * cubes.reduce((s, c) => s + c.accuracy, 0) / cubes.length) / 10;
    const seconds = Math.round(100 * this.elapsed()) / 100;
    return { round: this.round, seed: this.seed, seconds, finished_by: how, accuracy_pct,
             score: roundScore(accuracy_pct, seconds), grips: this.grips, cubes,
             idle_ticks: this.idleTicks, ticks: this.log.length, version: DATA_VERSION,
             task: this.task, order: this.order, placed_order: tower, stack_height: tower.length,
             order_errors: cubes.filter((c) => c.in_order === false).length, instruction: this.instruction,
             events: this.events.slice(0, 200) };
  }
}
