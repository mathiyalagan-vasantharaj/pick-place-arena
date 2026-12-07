// Node test: the JS robot + game can solve random layouts, same as the Python version.
import loadMujoco from '@mujoco/mujoco';
import fs from 'node:fs';
import { Arena, COLORS, loadModel } from '../../js/arena.js';
import { Game } from '../../js/game.js';

const mj = await loadMujoco();
const files = JSON.parse(fs.readFileSync('models/manifest.json'));
let t0 = performance.now();
const model = await loadModel(mj, files, (rel) => fs.readFileSync('models/' + rel));
console.log('model load ms', Math.round(performance.now() - t0));
const arena = new Arena(mj, model);
const game = new Game(arena);

function drive(goal, secs, yaw = 0, speed = 0.4) {
  for (let i = 0; i < Math.round(secs * 60); i++) {
    const d = goal.map((g, k) => g - arena.target[k]);
    const n = Math.hypot(...d), lim = speed / 60;
    const s = n > lim ? d.map((v) => v * lim / n) : d;
    arena.setTarget(arena.target.map((v, k) => v + s[k]), yaw);
    game.onInput(); arena.step(); game.update();
  }
}
function cubeYaw(c) {
  const q = arena.data.qpos, a = arena.cubeQpos[c];
  const yaw = 2 * Math.atan2(q[a + 6], q[a + 3]);
  return ((yaw + Math.PI / 4) % (Math.PI / 2) + Math.PI / 2) % (Math.PI / 2) - Math.PI / 4;
}
let fails = 0;
t0 = performance.now();
for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
  game.newRound(seed);
  for (const c of COLORS) {
    const p = arena.cubePos(c), z = arena.zonePos(c), yaw = cubeYaw(c);
    drive([p[0], p[1], 0.15], 2, yaw); drive([p[0], p[1], 0.02], 1, yaw);
    arena.setGripper(true); game.onGrip(); drive([p[0], p[1], 0.02], 0.5, yaw);
    drive([p[0], p[1], 0.15], 0.8, yaw); drive([z[0], z[1], 0.15], 2, yaw); drive([z[0], z[1], 0.04], 0.8, yaw);
    arena.setGripper(false); game.onGrip(); drive([z[0], z[1], 0.04], 0.4, yaw); drive([z[0], z[1], 0.15], 0.6, yaw);
  }
  drive(arena.target, 1.0);
  const r = game.result;
  const ok = game.state === 'done' && r.finished_by === 'complete' && r.accuracy_pct > 70;
  if (!ok) fails++;
  console.log(`seed ${seed}: ${ok ? 'OK ' : 'FAIL'} ${JSON.stringify(r ? {s: r.seconds, acc: r.accuracy_pct, score: r.score, by: r.finished_by} : game.cubeStatus())}`);
}
console.log('sim ms per round', Math.round((performance.now() - t0) / 8));
process.exit(fails ? 1 : 0);
