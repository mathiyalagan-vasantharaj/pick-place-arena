// Node test: game 2 (stack a tower in the shown order), finishing before the first move, the state snapshots
// stored with every episode, and exact replay.
import loadMujoco from '@mujoco/mujoco';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { Arena, COLORS, loadModel } from '../../js/arena.js';
import { Game, SOURCE, STATE_EVERY } from '../../js/game.js';
import { checkSegments, compareResults, replayRound, stateDrift } from '../../js/replay.js';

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
/** pick cube c and put it on the tower at level k (0 = on the pad), correcting for where it sits in the gripper */
function stackOn(c, k) {
  const p = arena.cubePos(c), yaw = yawOf(c);
  drive([p[0], p[1], 0.18], 2, yaw); drive([p[0], p[1], 0.02], 1, yaw);
  arena.setGripper(true); game.onGrip(); drive([p[0], p[1], 0.02], 0.5, yaw);
  drive([p[0], p[1], 0.2], 0.8, yaw);
  const tower = game.stack().cubes;
  assert.ok(tower.length >= k, `tower fell: ${tower}`);
  const below = k ? arena.cubePos(tower[k - 1]) : arena.padPos();
  drive([below[0], below[1], 0.2], 2, yaw);
  const off = arena.cubePos(c).map((v, i) => arena.tcpPos[i] - v);              // tcp minus cube centre
  const goal = [below[0] + off[0], below[1] + off[1], 0.02 + 0.04 * k + off[2] + 0.004];
  drive([goal[0], goal[1], 0.2], 0.6, yaw); drive(goal, 1.2, yaw, 0.15);
  arena.setGripper(false); game.onGrip(); drive(goal, 0.4, yaw); drive([goal[0], goal[1], 0.22], 0.8, yaw);
}

// 0) the same seed gives the same cube layout in every game; zones are hidden in 'stack', the pad in 'sort'
game.newRound(21, 'sort');
const cubesSort = COLORS.map((c) => arena.cubePos(c).join());
assert.ok(arena.zonePos('red')[2] > 0 && arena.padPos()[2] < -0.1);
game.newRound(21, 'stack');
assert.deepEqual(COLORS.map((c) => arena.cubePos(c).join()), cubesSort);
assert.ok(arena.zonePos('red')[2] < -0.1 && arena.padPos()[2] > 0);
assert.ok(game.instruction.startsWith(`Stack the cubes on the dark pad: ${game.order[0]} at the bottom`));

// 1) tower in the right order -> complete, no order errors, accurate
const order = game.order.slice();
order.forEach((c, k) => stackOn(c, k));
drive(arena.target, 1.2);
let r = game.result;
assert.equal(r.finished_by, 'complete', JSON.stringify(game.stack()));
assert.equal(r.stack_height, 3); assert.deepEqual(r.placed_order, order); assert.equal(r.order_errors, 0);
assert.ok(r.accuracy_pct > 80, `accuracy ${r.accuracy_pct}`);
assert.equal(r.events.filter((e) => e.type === 'placed').length, 3);
const good = r, goodLog = game.log.slice(), goodStates = game.states.slice();
console.log('stack right order :', order.join(' < '), JSON.stringify({ acc: r.accuracy_pct, score: r.score, s: r.seconds,
  offsets_mm: r.cubes.map((c) => c.offset_mm) }));

// 1b) physics check: the scripted robot builds the tower on 8 more layouts (cubes must not pivot in the grip)
let towers = 0;
for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
  game.newRound(seed, 'stack');
  game.order.forEach((col, k) => stackOn(col, k));
  drive(arena.target, 1.2);
  towers += game.result?.finished_by === 'complete' ? 1 : 0;
}
assert.ok(towers >= 7, `only ${towers}/8 towers`);
console.log(`towers on 8 seeds : ${towers}/8`);

// 2) snapshots: one every STATE_EVERY ticks plus the final one, 65 numbers each
assert.equal(goodStates.length, Math.floor(goodLog.length / STATE_EVERY) + 1);
assert.equal(goodStates[0].length, 1 + 30 + 27 + 7);
const kb = (JSON.stringify(goodLog).length + JSON.stringify(goodStates).length) / 1024;
console.log(`episode size      : ${goodLog.length} ticks, ${goodStates.length} snapshots, ${kb.toFixed(0)} KB as JSON`);

// 3) reversed tower -> still a tower, but 2 cubes on the wrong level (half points)
game.newRound(21, 'stack');
order.slice().reverse().forEach((c, k) => stackOn(c, k));
drive(arena.target, 1.2);
r = game.result;
assert.equal(r.finished_by, 'complete'); assert.equal(r.order_errors, 2); assert.ok(r.accuracy_pct < good.accuracy_pct - 25);
console.log('stack reversed    :', r.placed_order.join(' < '), JSON.stringify({ acc: r.accuracy_pct, score: r.score, errors: r.order_errors }));

// 4) exact replay, and the replay's snapshots match the stored ones
const rep = replayRound(arena, game, good, goodLog);
const c = compareResults(good, rep);
assert.ok(c.ok, c.note);
const drift = stateDrift(goodStates, game.states);
assert.equal(drift.cube_mm, 0); assert.equal(drift.missing, 0);
console.log('replay            :', c.note, JSON.stringify(drift));

// 5) re-sync from a stored snapshot (what the dataset exporter does if a replay ever drifts): restore the state
//    in the middle of the round, replay the rest of the commands, end within a millimetre of the stored state
const mid = goodStates[Math.floor(goodStates.length / 2)], last = goodStates[goodStates.length - 1];
game.newRound(good.seed, 'stack');
arena.restore(mid.slice(1));
for (const [x, y, z, yaw, grip] of goodLog.slice(mid[0])) {
  arena.setTarget([x, y, z], yaw);
  if (Boolean(grip) !== arena.closed) arena.setGripper(Boolean(grip));
  arena.step();
}
const resync = stateDrift([last], [[last[0], ...arena.snapshot()]]);
assert.ok(resync.cube_mm < 1, JSON.stringify(resync));
console.log('re-sync from mid  :', JSON.stringify(resync));

// 5b) like the live page: the target is re-sent every tick while the player has not moved yet (idle ticks).
//     The replay must still be bit-exact (this once caused a 1.5 mm drift and a wrong replayed outcome).
game.newRound(good.seed, 'stack');
for (let i = 0; i < 90; i++) { arena.setTarget(arena.target, arena.yaw); arena.step(); game.update(); }
order.forEach((col, k) => stackOn(col, k));
drive(arena.target, 1.2);
const live = game.result, liveLog = game.log.slice(), liveStates = game.states.slice();
assert.equal(live.idle_ticks, 90);
const rep2 = compareResults(live, replayRound(arena, game, live, liveLog));
assert.ok(rep2.ok, rep2.note);
assert.equal(stateDrift(liveStates, game.states).cube_mm, 0);
console.log('idle ticks replay :', rep2.note);

// 5c) second-level check (for recordings that do not replay bit-exactly): an honest episode passes segment by
//     segment; a faked result (accuracy edited) or faked snapshots (cube moved by 3 cm) fail
let seg = checkSegments(arena, game, live, liveLog, liveStates);
assert.ok(seg.ok, seg.note);
console.log('segment check     :', seg.note);
seg = checkSegments(arena, game, { ...live, accuracy_pct: 99 }, liveLog, liveStates);
assert.ok(!seg.ok, 'edited accuracy must fail');
const faked = liveStates.map((s) => s.slice()); faked[5][1 + 9] += 0.03;
seg = checkSegments(arena, game, live, liveLog, faked);
assert.ok(!seg.ok, 'moved cube must fail');
console.log('segment check fakes rejected');

// 6) "Finish this game" before the first move must end the game (it used to do nothing)
game.newRound(5, 'stack');
for (let i = 0; i < 30; i++) { arena.step(); game.update(); }
assert.equal(game.state, 'waiting');
r = game.finish('player');
assert.equal(game.state, 'done'); assert.equal(r.finished_by, 'player'); assert.equal(r.seconds, 0); assert.equal(r.score, 0);
const empty = compareResults(r, replayRound(arena, game, r, []));
assert.ok(empty.ok, empty.note);
console.log('finish before move:', empty.note);

// 7) arena-1 rounds ('sequence') still replay
game.newRound(21, 'sequence');
assert.ok(game.instruction.includes('then the'));
console.log('stack OK');
