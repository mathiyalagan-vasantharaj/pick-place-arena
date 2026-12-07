// Node test: calibration learns thresholds from synthetic hands, and the gesture engine then uses them.
import assert from 'node:assert/strict';
import { Calibration, thresholdsFrom } from '../../js/calibration.js';
import { GestureEngine, PALM_IDS, features } from '../../js/gestures.js';

const OPEN = [[0,0,0],[-.03,-.02,0],[-.05,-.045,0],[-.065,-.065,0],[-.08,-.085,0],[-.03,-.09,0],[-.032,-.12,0],[-.033,-.14,0],[-.034,-.16,0],
  [0,-.095,0],[0,-.13,0],[0,-.155,0],[0,-.18,0],[.028,-.09,0],[.03,-.12,0],[.031,-.14,0],[.032,-.16,0],[.055,-.08,0],[.058,-.105,0],[.06,-.12,0],[.061,-.135,0]];
// a "weak" pincher whose fingertips never quite touch, and a loose fist: default thresholds would miss both
function world(pose) {
  const w = OPEN.map((p) => p.slice());
  if (pose === 'pinch') w[4] = [-.045, -.135, 0];                         // gap ~0.03 m -> ratio ~0.33 (> default 0.28)
  if (pose === 'fist') { w[12] = [0,-.11,.03]; w[16] = [.03,-.1,.03]; w[20] = [.05,-.085,.03]; }   // curl ~1.2
  return w;
}
const sample = (pose, t) => {
  const w = world(pose), k = 0.15 / 0.095, img = w.map((p) => [p[0] * k * 0.75, p[1] * k, 0]);
  const c = [0, 1].map((j) => PALM_IDS.reduce((s, i) => s + img[i][j], 0) / 5);
  return { t, img: img.map((p) => [p[0] - c[0] + 0.5, p[1] - c[1] + 0.5, 0]), world: w };
};

const f = (p) => features(sample(p, 0).img, world(p));
console.log('weak pinch ratio', f('pinch').pinch.toFixed(2), 'loose fist curl', f('fist').curl.toFixed(2));
const def = new GestureEngine();
assert.equal(def.update(f('pinch'), 0).state, 'open', 'default thresholds miss this weak pinch');

const cal = new Calibration();
let t = 0;
const run = (pose, secs) => { for (let i = 0; i < secs * 30; i++) { t += 1 / 30; cal.update(sample(pose, t), t, 30, 120, 4 / 3); } };
run('open', 1.3); assert.equal(cal.step, 0, 'camera check passes');
run('open', 1.7); assert.equal(cal.step, 1, 'open learned');
run('open', 1.0); assert.equal(cal.step, 1, 'open hand does not count as fist');
run('fist', 1.7); assert.equal(cal.step, 2, 'fist learned');
run('pinch', 1.7); assert.ok(cal.done && cal.result, 'pinch learned');
console.log('learned', JSON.stringify(Object.fromEntries(['pinchOn','pinchOff','fistOn','fistOff'].map((k) => [k, +cal.result[k].toFixed(2)]))));

const e = new GestureEngine(cal.result);
assert.equal(e.update(f('open'), 0).state, 'open');
const p = e.update(f('pinch'), 1); assert.equal(p.state, 'pinch'); assert.ok(p.toggle);
assert.equal(e.update(f('open'), 2).state, 'open');
assert.equal(e.update(f('fist'), 3).state, 'fist');

// a pose that never separates -> rejected with a retry
assert.equal(thresholdsFrom({ openPinch: 0.9, openCurl: 1.9, fistCurl: 1.85, pinchPinch: 0.1 }).ok, false);
const w = new Calibration(); t = 0;
const runW = (pose, secs) => { for (let i = 0; i < secs * 30; i++) { t += 1 / 30; w.update(sample(pose, t), t, 9, 30, 4 / 3); } };
runW('open', 0.5); assert.match(w.warning, /only 9 pictures/); assert.match(w.warning, /dark/);
console.log('calibration OK');
