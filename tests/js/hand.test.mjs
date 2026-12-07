// Node test: synthetic hands drive the real robot through gestures -> clutch mapping -> IK -> physics.
import loadMujoco from '@mujoco/mujoco';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { Arena, COLORS, loadModel } from '../../js/arena.js';
import { Game } from '../../js/game.js';
import { HandControl } from '../../js/hand-core.js';
import { features, GestureEngine, ClutchMapper, OneEuro, PALM_IDS } from '../../js/gestures.js';

// ---- synthetic MediaPipe-style hands (same shapes as the Python tests) ----
const OPEN = [[0,0,0],[-.03,-.02,0],[-.05,-.045,0],[-.065,-.065,0],[-.08,-.085,0],[-.03,-.09,0],[-.032,-.12,0],[-.033,-.14,0],[-.034,-.16,0],
  [0,-.095,0],[0,-.13,0],[0,-.155,0],[0,-.18,0],[.028,-.09,0],[.03,-.12,0],[.031,-.14,0],[.032,-.16,0],[.055,-.08,0],[.058,-.105,0],[.06,-.12,0],[.061,-.135,0]];
function world(pose) {
  const w = OPEN.map((p) => p.slice());
  if (pose === 'pinch') w[4] = [-.036, -.158, 0];
  if (pose === 'fist') { w[12] = [0,-.07,.03]; w[16] = [.03,-.065,.03]; w[20] = [.05,-.055,.03]; w[8] = [-.03,-.07,.03]; w[4] = [-.04,-.06,.04]; }
  return w;
}
function sample(pose, palm, size, t, aspect = 4 / 3) {
  const w = world(pose), k = size / 0.095;
  const img = w.map((p) => [p[0] * k / aspect, p[1] * k, 0]);
  const c = [0, 1].map((j) => PALM_IDS.reduce((s, i) => s + img[i][j], 0) / 5);
  return { t, img: img.map((p) => [p[0] - c[0] + palm[0], p[1] - c[1] + palm[1], 0]), world: w };
}

// ---- unit checks ----
{
  const o = features(sample('open', [.5,.5], .15, 0).img, world('open'));
  const p = features(sample('pinch', [.5,.5], .15, 0).img, world('pinch'));
  const f = features(sample('fist', [.5,.5], .15, 0).img, world('fist'));
  assert.ok(o.pinch > 0.8 && o.curl > 1.5 && p.pinch < 0.1 && f.curl < 1.0 && Math.abs(o.size - 0.15) < 0.003);
  const e = new GestureEngine(); let toggles = 0;
  ['open','open','pinch','pinch','pinch','open','pinch'].forEach((s, i) => { if (e.update(features(sample(s,[.5,.5],.15,0).img, world(s)), i * 0.05).toggle) toggles++; });
  assert.equal(toggles, 1, 'second pinch inside the cooldown must not toggle');
  const of = new OneEuro(); const r = [], raw = []; let seed = 1;
  for (let i = 0; i < 300; i++) { seed = (seed * 16807) % 2147483647; const x = 0.5 + 0.034 * (seed / 2147483647 - 0.5); raw.push(x); r.push(of.filter([x], i / 30)[0]); }
  const sd = (a) => { const m = a.reduce((s, v) => s + v, 0) / a.length; return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length); };
  assert.ok(sd(r.slice(60)) < sd(raw.slice(60)) / 2, 'filter removes jitter');
  console.log('unit checks OK');
}

// ---- full task by hand ----
const mj = await loadMujoco();
const files = JSON.parse(fs.readFileSync('models/manifest.json'));
const arena = new Arena(mj, await loadModel(mj, files, (rel) => fs.readFileSync('models/' + rel)));
const game = new Game(arena);
const ctrl = new HandControl();
const axes = { forward: [-1, 0, 0], right: [0, 1, 0] };     // default camera: looking toward the robot
let t = 100, palm = [0.5, 0.5], size = 0.15;
const tick = (pose) => { ctrl.update(sample(pose, palm, size, t), t, arena, axes, game); arena.step(); game.update(); t += arena.controlDt; };
const hold = (n, pose = 'open') => { for (let i = 0; i < n; i++) tick(pose); };
const G = 0.12;
let servoTicks = 0;
function servo(goal, pose = 'open') {          // a "person" watching the target sphere and moving the hand
  let ok = 0;
  for (let i = 0; i < 4000; i++) {
    const e = goal.map((g, k) => g - arena.target[k]);
    ok = Math.hypot(...e) < 0.004 ? ok + 1 : 0;
    if (ok > 15 || game.state === 'done') { servoTicks += i; return; }   // done = round already complete
    const side = e[0] * axes.right[0] + e[1] * axes.right[1], fwd = e[0] * axes.forward[0] + e[1] * axes.forward[1];
    palm[0] += G * side / 0.7; palm[1] -= G * e[2] / 0.6; size *= 1 + G * fwd / 0.8;
    if (palm[0] < 0.25 || palm[0] > 0.75 || palm[1] < 0.2 || palm[1] > 0.8 || size < 0.1 || size > 0.22) {   // near the edge: clutch!
      hold(5, 'fist'); palm = [0.5, 0.5]; size = 0.15; hold(5, 'fist'); hold(5, 'open');
    }
    tick(pose);
  }
  throw new Error('could not reach ' + goal + ' target ' + arena.target);
}
game.newRound(11);
hold(10);
for (const c of COLORS) {
  const p = arena.cubePos(c), z = arena.zonePos(c);
  const q = arena.data.qpos, a = arena.cubeQpos[c], y = 2 * Math.atan2(q[a + 6], q[a + 3]);
  arena.setTarget(arena.target, ((y + Math.PI / 4) % (Math.PI / 2) + Math.PI / 2) % (Math.PI / 2) - Math.PI / 4);   // Q/E keys
  servo([p[0], p[1], 0.15]); servo([p[0], p[1], 0.02]); hold(40);
  hold(8, 'pinch'); assert.ok(arena.closed, 'pinch closes the gripper'); hold(30, 'open');
  servo([p[0], p[1], 0.15]); assert.ok(arena.cubePos(c)[2] > 0.1, c + ' lifted');
  servo([z[0], z[1], 0.15]); servo([z[0], z[1], 0.045]); hold(40);
  hold(8, 'pinch'); assert.ok(!arena.closed, 'pinch again opens'); hold(30, 'open');
  servo([z[0], z[1], 0.15]);
}
hold(60);
assert.equal(game.state, 'done'); assert.equal(game.result.finished_by, 'complete');
console.log('servo ticks', servoTicks);
console.log('full task by hand OK', JSON.stringify({ s: game.result.seconds, acc: game.result.accuracy_pct, score: game.result.score, grips: game.result.grips }));

// fist pauses: target must not move while the hand flies around in a fist
const before = arena.target.slice(); game.newRound(3); arena.setTarget(before, 0);
hold(10); const t0 = arena.target.slice(); palm = [0.3, 0.3]; hold(20, 'fist');
assert.deepEqual(arena.target.map((v) => +v.toFixed(6)), t0.map((v) => +v.toFixed(6)));
console.log('fist clutch OK');
