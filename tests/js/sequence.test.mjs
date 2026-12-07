// Node test: the 'sequence' task (place cubes in the shown order), events, and exact replay of both tasks.
import loadMujoco from '@mujoco/mujoco';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { Arena, COLORS, loadModel } from '../../js/arena.js';
import { Game, SOURCE } from '../../js/game.js';
import { compareResults, replayRound } from '../../js/replay.js';

const mj = await loadMujoco();
const files = JSON.parse(fs.readFileSync('models/manifest.json'));
const arena = new Arena(mj, await loadModel(mj, files, (rel) => fs.readFileSync('models/' + rel)));
const game = new Game(arena);

function drive(goal, secs, yaw = 0, speed = 0.4) {
  for (let i = 0; i < Math.round(secs / arena.controlDt); i++) {
    const d = goal.map((g, k) => g - arena.target[k]), n = Math.hypot(...d), lim = speed * arena.controlDt;
    arena.setTarget(arena.target.map((v, k) => v + (n > lim ? d[k] * lim / n : d[k])), yaw);
    game.onInput(); arena.step(); game.update(SOURCE.keyboard);
  }
}
const yawOf = (c) => { const q = arena.data.qpos, a = arena.cubeQpos[c]; const y = 2 * Math.atan2(q[a + 6], q[a + 3]);
  return ((y + Math.PI / 4) % (Math.PI / 2) + Math.PI / 2) % (Math.PI / 2) - Math.PI / 4; };
function place(c) {
  const p = arena.cubePos(c), z = arena.zonePos(c), yaw = yawOf(c);
  drive([p[0], p[1], 0.15], 2, yaw); drive([p[0], p[1], 0.02], 1, yaw);
  arena.setGripper(true); game.onGrip(); drive([p[0], p[1], 0.02], 0.5, yaw);
  drive([p[0], p[1], 0.15], 0.8, yaw); drive([z[0], z[1], 0.15], 2, yaw); drive([z[0], z[1], 0.04], 0.8, yaw);
  arena.setGripper(false); game.onGrip(); drive([z[0], z[1], 0.04], 0.4, yaw); drive([z[0], z[1], 0.15], 0.6, yaw);
}

// 1) correct order -> no penalty
game.newRound(21, 'sequence');
const order = game.order.slice();
assert.equal(game.nextInOrder(), order[0]);
for (const c of order) place(c);
drive(arena.target, 1.2);
let r = game.result;
assert.equal(r.finished_by, 'complete'); assert.deepEqual(r.placed_order, order); assert.equal(r.order_errors, 0);
assert.ok(r.instruction.includes(`${order[0]} cube, then`));
assert.ok(r.events.filter((e) => e.type === 'placed').length === 3 && r.events.some((e) => e.type === 'close' && e.cube === order[0]));
const good = r; const goodLog = game.log.slice();
console.log('in order   :', order.join(' > '), JSON.stringify({ acc: r.accuracy_pct, score: r.score, errors: r.order_errors }));

// 2) same layout, wrong order (reverse) -> penalty
game.newRound(21, 'sequence');
for (const c of order.slice().reverse()) place(c);
drive(arena.target, 1.2);
r = game.result;
assert.equal(r.finished_by, 'complete'); assert.ok(r.order_errors >= 2); assert.ok(r.accuracy_pct < good.accuracy_pct - 20);
console.log('reversed   :', r.placed_order.join(' > '), JSON.stringify({ acc: r.accuracy_pct, score: r.score, errors: r.order_errors }));

// 3) the sort task ignores order
game.newRound(21, 'sort');
for (const c of order.slice().reverse()) place(c);
drive(arena.target, 1.2);
assert.equal(game.result.order_errors, 0);

// 4) exact replay of a sequence round (logs now have 6 values per tick)
assert.equal(goodLog[0].length, 6);
const rep = replayRound(arena, game, good, goodLog);
const c = compareResults(good, rep);
assert.ok(c.ok, c.note);
console.log('replay     :', c.note);
console.log('sequence OK');
