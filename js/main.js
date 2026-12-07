// Glue: load MuJoCo + the model, run the control loop, read the keyboard, update the on-screen info.

import loadMujoco from '../vendor/mujoco.js';
import { Arena, COLORS, loadModel } from './arena.js';
import { Game, TIME_LIMIT } from './game.js';
import { SceneView } from './render.js';
import { HandControl, HandTracker, drawPreview } from './hand.js';
import { Session } from './session.js';
import { backendEnabled } from './backend.js';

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
  const session = new Session(game, () => updatePhase(session, game));
  window.app = { mj, arena, game, view, held, handCtrl, session, fakeHand: undefined };   // handy for debugging

  // ---------------------------------------------- registration form
  $('local-note').classList.toggle('hidden', backendEnabled());
  $('reg-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const player = { name: String(f.get('name')).trim(), email: String(f.get('email')).trim(),
                     consent: f.get('consent') === 'on' && f.get('camera') === 'on', control: f.get('control') };
    $('reg-btn').disabled = true; $('reg-error').textContent = '';
    try {
      await session.register(player);
      if (player.control === 'hand' && !handOn) $('hand-btn').click();
    } catch (err) {
      $('reg-error').textContent = err.message;
    } finally {
      $('reg-btn').disabled = false;
    }
  });
  $('start-scored').addEventListener('click', () => session.startScored());
  $('next-btn').addEventListener('click', () => session.next());
  $('finish-btn').addEventListener('click', () => {
    if (confirm('Finish this game now? Cubes already placed still count.')) game.finish('player');
  });
  $('retry-save').addEventListener('click', () => session.submit());
  window.addEventListener('beforeunload', (e) => { if (session.phase === 'scored' || session.phase === 'submitting') e.preventDefault(); });
  updatePhase(session, game);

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
    if (e.target.closest && e.target.closest('form')) return;      // typing in the registration form
    if (STOP_SCROLL.has(e.code)) e.preventDefault();
    if (e.repeat) return;
    held.add(e.code);
    const playing = session.playing && game.state !== 'done';
    switch (e.code) {
      case 'Space': if (playing) { arena.setGripper(!arena.closed); game.onGrip(); } break;
      case 'KeyH': if (playing) { arena.setTarget(arena.homePos, 0); game.onInput(); } break;
      case 'Enter': if (session.phase === 'practice') session.startScored(); break;
      case 'KeyN': if (session.phase === 'practice') session.newPractice(); else session.next(); break;
      case 'KeyR': session.newPractice(true); break;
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
      if (session.playing && game.state !== 'done') {
        const { vel, yawRate } = keyVelocity();
        if (vel.some((x) => x !== 0) || yawRate) game.onInput();
        const s = arena.controlDt;
        arena.setTarget(arena.target.map((x, i) => x + vel[i] * s), arena.yaw + yawRate * s);
      }
      const sample = window.app.fakeHand !== undefined ? window.app.fakeHand : (handOn ? tracker.sample : undefined);
      if (sample !== undefined && session.playing) handCtrl.update(sample, now / 1000, arena, view.planeAxes(), game, tracker?.aspect);
      arena.step();
      game.update();
      accum -= arena.controlDt;
    }
    session.update();
    view.render(arena.data);
    updateHud(arena, game, fps, session);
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
function updateHud(arena, game, fps, session) {
  const st = game.cubeStatus();
  const clock = { waiting: 'move to start', running: `${game.elapsed().toFixed(1)} / ${TIME_LIMIT} s`,
                  done: `${game.elapsed().toFixed(1)} s (finished)` }[game.state];
  const t = arena.target;
  $('round').textContent = session.label || '–';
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
    const scored = session.phase === 'scored';
    $('result-keys').classList.toggle('hidden', scored);
    $('next-btn').classList.toggle('hidden', !scored);
    $('next-btn').textContent = session.isLastRound ? 'Save my results' : 'Next game';
    panel.classList.remove('hidden');
  } else {
    panel.classList.add('hidden');
  }
}

// ---------------------------------------------- screens for each phase
function updatePhase(session, game) {
  const p = session.phase;
  $('register').classList.toggle('hidden', p !== 'register');
  $('banner').classList.toggle('hidden', !session.playing);
  $('banner-text').textContent = session.label;
  $('start-scored').classList.toggle('hidden', p !== 'practice');
  $('finish-btn').classList.toggle('hidden', p !== 'scored');
  $('final').classList.toggle('hidden', !['submitting', 'finished', 'error'].includes(p));
  if (['submitting', 'finished', 'error'].includes(p)) {
    const s = session.summary;
    $('final-title').textContent = { submitting: 'Saving your results...', finished: 'Thank you!', error: 'Saving failed' }[p];
    $('final-score').textContent = s.score.toFixed(1);
    $('final-acc').textContent = `${s.accuracy.toFixed(1)} %`;
    $('final-time').textContent = `${s.seconds.toFixed(1)} s`;
    $('final-games').innerHTML = session.results.map((r) =>
      `<li>Game ${r.game}: <b>${r.score.toFixed(1)}</b> points · ${r.accuracy_pct.toFixed(1)} % · ${r.seconds.toFixed(1)} s</li>`).join('');
    $('final-note').textContent = p === 'finished'
      ? (session.attempt.local ? 'Local test mode: results were NOT saved.' : 'Your results have been saved. You can close this tab.')
      : p === 'error' ? session.error + ' Please keep this tab open and try again.' : '';
    $('retry-save').classList.toggle('hidden', p !== 'error');
  }
}

function setStatus(text) { $('loading-text').textContent = text; }

boot().catch((err) => {
  console.error(err);
  setStatus('Something went wrong: ' + (err?.message ?? err));
});
