// Glue: load MuJoCo + the model, run the control loop, read the keyboard, update the on-screen info.

import loadMujoco from '../vendor/mujoco.js';
import { Arena, COLORS, loadModel } from './arena.js';
import { Game, SOURCE, TASK_NAMES, TIME_LIMIT } from './game.js';
import { SceneView } from './render.js';
import { HandControl, HandTracker, drawPreview } from './hand.js';
import { Session } from './session.js';
import { backendEnabled } from './backend.js';
import { Calibration, brightnessOf } from './calibration.js';
import { boxStatus, features } from './gestures.js';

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
  let calib = null;                                   // running hand calibration, or null
  let keyGrip = false;                                // SPACE pressed since the last tick (for the per-tick source log)
  let helpPinned = false;                              // F1 keeps the full help open while playing
  const session = new Session(game, () => updatePhase(session, game));
  window.app = { mj, arena, game, view, held, handCtrl, session, fakeHand: undefined };   // handy for debugging

  // ---------------------------------------------- registration form
  $('local-note').classList.toggle('hidden', backendEnabled());
  const chromium = navigator.userAgentData?.brands?.some((b) => /Chromium|Chrome|Edge/.test(b.brand));
  const mobile = navigator.userAgentData?.mobile ?? /Mobi|Android|iPhone/.test(navigator.userAgent);
  $('browser-note').classList.toggle('hidden', Boolean(chromium && !mobile));
  $('reg-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const player = { name: String(f.get('name')).trim(), email: String(f.get('email')).trim(),
                     consent: f.get('consent') === 'on' && f.get('camera') === 'on', control: f.get('control'),
                     datasetConsent: f.get('dataset') === 'on' };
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
  $('extra-btn').addEventListener('click', () => session.startExtra());
  $('stop-extra').addEventListener('click', () => session.stopExtra());
  for (const b of document.querySelectorAll('[data-view]')) b.addEventListener('click', () => setView(b.dataset.view));
  function setView(v) {
    if (v === 'default') view.resetCamera(); else if (v === 'gripper') view.inset.on = !view.inset.on; else view.viewFrom(v);
    $('view-gripper').classList.toggle('on', view.inset.on);
  }
  $('next-btn').addEventListener('click', () => session.next());
  $('finish-btn').addEventListener('click', () => {
    if (confirm('Finish this game now? Cubes already placed still count.')) game.finish('player');
  });
  $('retry-save').addEventListener('click', () => session.submit());

  // ---------------------------------------------- optional review after the games
  const review = { difficulty: 0, fun: 0 };
  for (const group of document.querySelectorAll('.stars')) {
    const key = group.dataset.key;
    group.innerHTML = [1, 2, 3, 4, 5].map((n) => `<button type="button" data-n="${n}" aria-label="${n} of 5">★</button>`).join('');
    group.addEventListener('click', (e) => {
      const n = Number(e.target.dataset.n); if (!n) return;
      review[key] = n;
      group.querySelectorAll('button').forEach((b) => b.classList.toggle('on', Number(b.dataset.n) <= n));
    });
  }
  $('fb-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('fb-send').disabled = true;
    const comment = $('fb-comment').value.trim().slice(0, 1500);
    const empty = !review.difficulty && !review.fun && !comment;
    await session.feedback(empty ? null : { difficulty: review.difficulty || null, fun: review.fun || null, comment });
    $('fb-send').disabled = false;
  });
  $('fb-skip').addEventListener('click', () => session.feedback(null));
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
      startCalibration();
    } catch (err) {
      console.error(err);
      tracker?.stop(); tracker = null;
      $('hand-msg').textContent = 'Hand tracking could not start: ' + (err?.message ?? err);
    } finally {
      $('hand-btn').disabled = false;
    }
  });
  // ---------------------------------------------- hand calibration (learns this person's open / fist / pinch)
  function startCalibration() { calib = new Calibration(); $('calib').classList.remove('hidden'); }
  function endCalibration(cfg, measured) {
    if (cfg) handCtrl.setConfig(cfg);
    session.calibration = cfg ? { measured, pinchOn: cfg.pinchOn, pinchOff: cfg.pinchOff, fistOn: cfg.fistOn, fistOff: cfg.fistOff } : 'default';
    session.controlUsed = 'hand';
    calib = null;
    $('calib').classList.add('hidden');
  }
  $('calib-skip').addEventListener('click', () => endCalibration(null));
  $('calib-done').addEventListener('click', () => calib?.done && endCalibration(calib.result, calib.measured));
  $('calib-keyboard').addEventListener('click', () => { calib = null; $('calib').classList.add('hidden'); if (handOn) $('hand-btn').click(); });
  $('recalib-btn').addEventListener('click', () => handOn && startCalibration());
  function drawCalibration(now) {
    const sample = window.app.fakeHand !== undefined ? window.app.fakeHand : tracker.sample;
    calib.update(sample, now / 1000, window.app.fakeHand !== undefined ? 30 : tracker.fps, brightnessOf($('video')), tracker.aspect);
    const f = sample ? features(sample.img, sample.world, tracker.aspect) : null;
    const view = { last: { state: f ? 'calib' : 'none', box: f ? boxStatus(f.palm) : 'out' }, feats: f };
    drawPreview($('calib-cam'), $('video'), sample, view, true);
    $('calib-title').textContent = calib.title;
    $('calib-text').textContent = calib.message;
    $('calib-warn').textContent = calib.warning;
    $('calib-bar').style.width = `${Math.round(100 * (calib.done ? 1 : calib.progress))}%`;
    $('calib-done').classList.toggle('hidden', !calib.done);
  }

  // test hook (automated browser tests have no real camera): pretend the camera started
  window.app.testHand = () => { tracker = { poll() {}, sample: null, fps: 30, aspect: 4 / 3, stop() {} }; handOn = true; showHandUi(true); startCalibration(); };

  function showHandUi(on) {
    $('cam').classList.toggle('hidden', !on);
    $('hand-btn').textContent = on ? 'Turn hand control off' : 'Use hand control (webcam)';
    $('recalib-btn').classList.toggle('hidden', !on);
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
      case 'Space': if (playing) { arena.setGripper(!arena.closed); game.onGrip(); keyGrip = true; } break;
      case 'KeyH': if (playing) { arena.setTarget(arena.homePos, 0); game.onInput(); } break;
      case 'Enter': if (session.phase === 'practice') session.startScored(); break;
      case 'KeyN': if (session.phase === 'practice') session.newPractice(); else session.next(); break;
      case 'KeyR': session.newPractice(true); break;
      case 'KeyC': case 'Digit1': setView('default'); break;
      case 'Digit2': setView('cam_top'); break;
      case 'Digit3': setView('cam_side'); break;
      case 'KeyV': setView('gripper'); break;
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
      let src = keyGrip ? SOURCE.keyboard : SOURCE.none;
      keyGrip = false;
      if (session.playing && game.state !== 'done') {
        const { vel, yawRate } = keyVelocity();
        if (vel.some((x) => x !== 0) || yawRate) { game.onInput(); src = SOURCE.keyboard; }
        const s = arena.controlDt;
        arena.setTarget(arena.target.map((x, i) => x + vel[i] * s), arena.yaw + yawRate * s);
      }
      const sample = window.app.fakeHand !== undefined ? window.app.fakeHand : (handOn ? tracker.sample : undefined);
      if (sample !== undefined && session.playing && !calib) {
        const before = arena.target.join(), wasClosed = arena.closed;
        handCtrl.update(sample, now / 1000, arena, view.planeAxes(), game, tracker?.aspect);
        if (arena.target.join() !== before || arena.closed !== wasClosed) src = SOURCE.hand;
      }
      arena.step();
      game.update(src);
      accum -= arena.controlDt;
    }
    session.update(fps, handOn ? tracker.fps : null);
    updateHelpers(arena, game, view, session);
    view.render(arena.data);
    updateHud(arena, game, fps, session);
    if (handOn && calib) drawCalibration(now);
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

// ---------------------------------------------- 3D helpers: height line, grab-ready ring, order numbers
function graspReady(arena) {
  if (arena.closed) return false;
  const tcp = arena.tcpPos;
  return tcp[2] < 0.035 && COLORS.some((c) => { const p = arena.cubePos(c); return Math.hypot(p[0] - tcp[0], p[1] - tcp[1]) < 0.02; });
}

function updateHelpers(arena, game, view, session) {
  view.setTargetHelpers(arena.target, graspReady(arena));
  const playing = session.playing && game.state !== 'done';
  if (game.task === 'stack') {
    // a number above every cube (its place in the tower), and a ghost cube where the next one should go
    const tower = game.stack().cubes, next = game.nextInOrder();
    view.setZoneLabels(session.playing ? game.order.map((c, i) => {
      const p = arena.cubePos(c);
      return { color: c, text: String(i + 1), pos: p, z: p[2] + 0.055, state: tower[i] === c ? 'done' : c === next ? 'next' : 'todo' };
    }).filter((it) => it.state !== 'done') : []);                       // cubes already in place: no number (no clutter)
    const k = tower.length, ok = tower.every((c, i) => game.order[i] === c);
    const below = k ? arena.cubePos(tower[k - 1]) : arena.padPos();
    view.setGhost(playing && next && ok && k < 3 ? [below[0], below[1], 0.02 + 0.04 * k] : null, next);
    return;
  }
  view.setGhost(null);
  const show = session.playing && game.task === 'sequence';
  const placed = game.placedOrder(), next = game.nextInOrder();
  view.setZoneLabels(show ? game.order.map((c, i) => ({
    color: c, text: String(i + 1), pos: arena.zonePos(c),
    state: placed[i] === c ? 'done' : c === next ? 'next' : 'todo' })) : []);
}

// ---------------------------------------------- on-screen info
function updateHud(arena, game, fps, session) {
  const st = game.goalStatus();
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
  $('ready').classList.toggle('hidden', !(session.playing && game.state !== 'done' && graspReady(arena)));
  $('task-text').textContent = game.instruction + (game.task === 'stack'
    ? ' Tip: line the cube up with the glowing outline and lower it slowly (hold Shift).' : '');
  const seq = game.task === 'sequence' || game.task === 'stack';
  $('order-row').classList.toggle('hidden', !seq);
  $('order-dd').classList.toggle('hidden', !seq);
  $('order-row').textContent = game.task === 'stack' ? 'Tower' : 'Order';
  if (seq) {
    const placed = game.task === 'stack' ? game.stack().cubes : game.placedOrder(), next = game.nextInOrder();
    const where = game.task === 'stack' ? ['bottom', 'middle', 'top'] : null;
    const html = game.order.map((c, i) => `<span class="chip ${c} ${placed[i] === c ? 'ok' : c === next ? 'next' : 'todo'}">${
      i + 1}. ${c}${where ? ` · ${where[i]}` : ''}${placed[i] === c ? ' ✓' : ''}</span>`);
    $('order-dd').innerHTML = (where ? html.reverse() : html).join(where ? '<br>' : ' ');   // the tower is drawn top first
  }
  $('finish-btn').classList.toggle('hidden', session.phase !== 'scored' || game.state === 'done');
  $('target').textContent = `x ${t[0].toFixed(3)}  y ${t[1].toFixed(3)}  z ${t[2].toFixed(3)} m`;
  $('fps').textContent = `${fps.toFixed(0)} fps`;

  const panel = $('result');
  if (game.state === 'done' && game.result) {
    const r = game.result;
    if (panel.dataset.round !== String(r.round)) {
      panel.dataset.round = String(r.round);
      $('r-how').textContent = { complete: r.task === 'stack' ? 'tower complete' : 'all cubes placed', player: 'finished by you',
                                 time: 'time is up', abandoned: 'stopped' }[r.finished_by] ?? r.finished_by;
      $('r-time').textContent = `${r.seconds.toFixed(1)} s`;
      $('r-acc').textContent = `${r.accuracy_pct.toFixed(1)} %`;
      $('r-score').textContent = `${r.score.toFixed(1)}`;
      const levels = ['bottom', 'middle', 'top'];
      $('r-cubes').innerHTML = r.cubes.map((c) => `<li><span class="chip ${c.color}">${c.color}</span> ${
        r.task === 'stack'
          ? (c.correct ? `${levels[c.level]} of the tower, ${(c.offset_mm / 10).toFixed(1)} cm off${c.in_order === false ? ` · <b class="warn">should be ${levels[c.target_level]} (½ points)</b>` : ''}`
            : c.off_table ? 'fell off the table' : 'not in the tower')
          : c.correct ? `in zone, ${c.distance_cm.toFixed(1)} cm off centre${c.in_order === false ? ' · <b class="warn">out of order (½ points)</b>' : ''}`
          : c.in_wrong_zone ? 'in the wrong zone' : c.off_table ? 'fell off the table' : 'not placed'}</li>`).join('');
    }
    const scored = session.phase === 'scored';
    $('result-keys').classList.toggle('hidden', scored || session.phase === 'extra');
    const extra = session.phase === 'extra';
    $('next-btn').classList.toggle('hidden', !scored && !extra);
    $('next-btn').textContent = extra ? 'Next bonus round' : session.isLastRound ? 'Save my results' : 'Next game';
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
  $('stop-extra').classList.toggle('hidden', p !== 'extra');
  $('extra-btn').classList.toggle('hidden', p !== 'finished' || session.attempt?.local);
  $('episodes-note').textContent = session.episodesSaved ? `Rounds stored for the robot-learning dataset: ${session.episodesSaved}` : '';
  $('finish-btn').classList.toggle('hidden', p !== 'scored');
  $('feedback').classList.toggle('hidden', p !== 'feedback');
  $('final').classList.toggle('hidden', !['submitting', 'finished', 'error'].includes(p));
  if (['submitting', 'finished', 'error'].includes(p)) {
    const s = session.summary;
    $('final-title').textContent = { submitting: 'Saving your results...', finished: 'Thank you!', error: 'Saving failed' }[p];
    $('final-score').textContent = s.score.toFixed(1);
    $('final-acc').textContent = `${s.accuracy.toFixed(1)} %`;
    $('final-time').textContent = `${s.seconds.toFixed(1)} s`;
    $('final-games').innerHTML = session.results.map((r) =>
      `<li>Game ${r.game} (${TASK_NAMES[r.task] ?? r.task}): <b>${r.score.toFixed(1)}</b> points · ${
        r.accuracy_pct.toFixed(1)} % · ${r.seconds.toFixed(1)} s</li>`).join('');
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
