// Glue: load MuJoCo + the model, run the control loop, read the keyboard, update the on-screen info.

import loadMujoco from '../vendor/mujoco.js';
import { Arena, COLORS, loadModel } from './arena.js';
import { Game, TIME_LIMIT } from './game.js';
import { SceneView } from './render.js';
import { HandControl, HandTracker, drawPreview } from './hand.js';

const SPEED = 0.25, SLOW = 0.3, YAW_SPEED = 1.5;      // m/s, factor with SHIFT, rad/s
const $ = (id) => document.getElementById(id);

async function boot() {
  setStatus('Loading physics engine...');
  const mj = await loadMujoco();

  setStatus('Loading robot model...');
  const files = await (await fetch('models/manifest.json')).json();
  let done = 0;
  const model = await loadModel(mj, files, async (rel) => {
    const bytes = new Uint8Array(await (await fetch('models/' + rel)).arrayBuffer());
    setStatus(`Loading robot model... ${++done} / ${files.length}`);
    return bytes;
  });

  const arena = new Arena(mj, model);
  const game = new Game(arena);
  const view = new SceneView($('view'), model);
  const held = new Set();
  const handCtrl = new HandControl();
  let tracker = null, handOn = false, showNumbers = false;
  let helpPinned = false;                              // F1 keeps the full help open while playing
  window.app = { mj, arena, game, view, held, handCtrl, fakeHand: undefined };   // handy for debugging in the console

  // ---------------------------------------------- hand tracking (optional, the keyboard always works)
  $('hand-btn').addEventListener('click', async () => {
    if (handOn) { tracker.stop(); tracker = null; handOn = false; showHandUi(false); return; }
    $('hand-btn').disabled = true;
    $('hand-msg').textContent = 'Starting camera and hand tracking...';
    try {
      tracker = new HandTracker($('video'));
      await tracker.start();
      handOn = true; showHandUi(true);
      $('hand-msg').textContent = '';
    } catch (err) {
      console.error(err);
      tracker?.stop(); tracker = null;
      $('hand-msg').textContent = 'Hand tracking could not start: ' + (err?.message ?? err);
    } finally {
      $('hand-btn').disabled = false;
    }
  });
  function showHandUi(on) {
    $('cam').classList.toggle('hidden', !on);
    $('hand-btn').textContent = on ? 'Turn hand control off' : 'Use hand control (webcam)';
  }

  // ---------------------------------------------- keyboard
  const STOP_SCROLL = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space']);
  window.addEventListener('keydown', (e) => {
    if (STOP_SCROLL.has(e.code)) e.preventDefault();
    if (e.repeat) return;
    held.add(e.code);
    const playing = game.state !== 'done';
    switch (e.code) {
      case 'Space': if (playing) { arena.setGripper(!arena.closed); game.onGrip(); } break;
      case 'KeyH': if (playing) { arena.setTarget(arena.homePos, 0); game.onInput(); } break;
      case 'Enter': game.finish('player'); break;
      case 'KeyN': game.newRound(); break;
      case 'KeyR': game.newRound(game.seed); break;
      case 'KeyC': view.resetCamera(); break;
      case 'KeyD': showNumbers = !showNumbers; break;
      case 'F1': e.preventDefault(); helpPinned = !$('help').classList.toggle('compact'); break;
    }
  });
  window.addEventListener('keyup', (e) => held.delete(e.code));
  window.addEventListener('blur', () => held.clear());   // releasing keys outside the window

  function keyVelocity() {
    const k = (c) => (held.has(c) ? 1 : 0);
    const { forward, right } = view.planeAxes();
    const v = [0, 1, 2].map((i) => forward[i] * (k('ArrowUp') - k('ArrowDown')) + right[i] * (k('ArrowRight') - k('ArrowLeft')));
    v[2] += k('KeyW') - k('KeyS');
    const n = Math.hypot(...v);
    const f = (held.has('ShiftLeft') || held.has('ShiftRight')) ? SLOW : 1;
    const vel = v.map((x) => (n > 1 ? x / n : x) * SPEED * f);
    return { vel, yawRate: YAW_SPEED * f * (k('KeyQ') - k('KeyE')) };
  }

  // ---------------------------------------------- main loop
  let last = performance.now(), accum = 0, fps = 60;
  function frame(now) {
    const dt = (now - last) / 1000; last = now;
    if (handOn) tracker.poll(now);
    fps = 0.95 * fps + 0.05 / Math.max(dt, 1e-3);
    accum = Math.min(accum + dt, 0.1);                   // never catch up more than 0.1 s
    if (window.app.paused) accum = 0;                   // tests can pause the live loop
    while (accum >= arena.controlDt) {
      if (game.state !== 'done') {
        const { vel, yawRate } = keyVelocity();
        if (vel.some((x) => x !== 0) || yawRate) game.onInput();
        const s = arena.controlDt;
        arena.setTarget(arena.target.map((x, i) => x + vel[i] * s), arena.yaw + yawRate * s);
      }
      const sample = window.app.fakeHand !== undefined ? window.app.fakeHand : (handOn ? tracker.sample : undefined);
      if (sample !== undefined) handCtrl.update(sample, now / 1000, arena, view.planeAxes(), game, tracker?.aspect);
      arena.step();
      game.update();
      accum -= arena.controlDt;
    }
    view.render(arena.data);
    updateHud(arena, game, fps);
    if (handOn) {
      drawPreview($('cam'), $('video'), tracker.sample, handCtrl, showNumbers);
      $('fps').textContent += ` · camera ${tracker.fps.toFixed(0)} fps`;
    }
    if (!helpPinned) $('help').classList.toggle('compact', game.state === 'running');
    requestAnimationFrame(frame);
  }
  $('loading').classList.add('hidden');
  requestAnimationFrame(frame);
}

// ---------------------------------------------- on-screen info
function updateHud(arena, game, fps) {
  const st = game.cubeStatus();
  const clock = { waiting: 'move to start', running: `${game.elapsed().toFixed(1)} / ${TIME_LIMIT} s`,
                  done: `${game.elapsed().toFixed(1)} s (finished)` }[game.state];
  const t = arena.target;
  $('round').textContent = game.round;
  $('clock').textContent = clock;
  $('cubes').innerHTML = COLORS.map((c) => {
    const s = st[c], cls = s.correct ? 'ok' : s.wrongZone ? 'bad' : 'todo';
    return `<span class="chip ${c} ${cls}">${c} ${s.correct ? '✓' : s.wrongZone ? '✗' : '–'}</span>`;
  }).join(' ');
  $('gripper').textContent = `${arena.closed ? 'CLOSED' : 'open'} · yaw ${(arena.yaw * 180 / Math.PI).toFixed(0)}°`;
  $('target').textContent = `x ${t[0].toFixed(3)}  y ${t[1].toFixed(3)}  z ${t[2].toFixed(3)} m`;
  $('fps').textContent = `${fps.toFixed(0)} fps`;

  const panel = $('result');
  if (game.state === 'done' && game.result) {
    const r = game.result;
    if (panel.dataset.round !== String(r.round)) {
      panel.dataset.round = String(r.round);
      $('r-how').textContent = { complete: 'all cubes placed', player: 'finished by you', time: 'time is up' }[r.finished_by];
      $('r-time').textContent = `${r.seconds.toFixed(1)} s`;
      $('r-acc').textContent = `${r.accuracy_pct.toFixed(1)} %`;
      $('r-score').textContent = `${r.score.toFixed(1)}`;
      $('r-cubes').innerHTML = r.cubes.map((c) => `<li><span class="chip ${c.color}">${c.color}</span> ${
        c.correct ? `in zone, ${c.distance_cm.toFixed(1)} cm off centre` : c.in_wrong_zone ? 'in the wrong zone'
          : c.off_table ? 'fell off the table' : 'not placed'}</li>`).join('');
    }
    panel.classList.remove('hidden');
  } else {
    panel.classList.add('hidden');
  }
}

function setStatus(text) { $('loading-text').textContent = text; }

boot().catch((err) => {
  console.error(err);
  setStatus('Something went wrong: ' + (err?.message ?? err));
});
