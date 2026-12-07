// Hand setup: checks camera speed and light, then learns THIS person's open hand, fist and pinch,
// and sets the gesture thresholds halfway between them. Every hand and camera is different, so fixed
// thresholds fail for some people; a 10-second calibration fixes that.

import { GESTURE, boxStatus, features } from './gestures.js';

const HOLD = 1.5;               // seconds of good samples needed per pose
const STEPS = [
  { key: 'open',  title: 'Open hand ✋', text: 'Hold your OPEN hand in the middle of the box, palm to the camera, fingers relaxed.' },
  { key: 'fist',  title: 'Fist ✊',      text: 'Now make a FIST and hold it.' },
  { key: 'pinch', title: 'Pinch 🤏',     text: 'Now touch your THUMB and INDEX fingertips together and hold. Keep the other fingers relaxed.' },
];

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : NaN; };

/** From measured medians to thresholds. Returns { ok, cfg, problem }. Pure function, tested in Node. */
export function thresholdsFrom(m) {
  const pinchGap = m.openPinch - m.pinchPinch, curlGap = m.openCurl - m.fistCurl;
  if (!(pinchGap > 0.25)) return { ok: false, problem: 'pinch' };
  if (!(curlGap > 0.2)) return { ok: false, problem: 'fist' };
  return {
    ok: true,
    cfg: { ...GESTURE,
      pinchOn: m.pinchPinch + 0.35 * pinchGap, pinchOff: m.pinchPinch + 0.6 * pinchGap,
      fistOn: m.fistCurl + 0.35 * curlGap, fistOff: m.fistCurl + 0.6 * curlGap },
  };
}

export class Calibration {
  constructor() { this.reset(); }

  reset() {
    this.step = -1;               // -1 = camera / light check, 0..2 = poses, 3 = done
    this.samples = { open: [], fist: [], pinch: [] };
    this.good = 0;                // seconds of good samples in the current step
    this.lastT = null;
    this.message = 'Checking camera and light...';
    this.warning = '';
    this.result = null;
    this.measured = null;
    this._checkSince = null;
  }

  get done() { return this.step >= STEPS.length; }
  get title() { return this.step < 0 ? 'Camera check 📷' : this.done ? 'All set ✅' : STEPS[this.step].title; }
  get progress() { return this.step < 0 ? 0 : Math.min(1, (this.step + this.good / HOLD) / STEPS.length); }

  /** Call every frame with the newest hand sample, the camera fps and the picture brightness (0-255). */
  update(sample, t, fps, brightness, aspect) {
    const dt = this.lastT === null ? 0 : Math.min(t - this.lastT, 0.25);
    this.lastT = t;
    if (this.done) return;
    const f = sample && t - sample.t <= GESTURE.staleAfter ? features(sample.img, sample.world, aspect) : null;
    const inBox = f && boxStatus(f.palm) !== 'out';

    if (this.step < 0) {                                  // camera + light check, at least 1 s
      this._checkSince ??= t;
      const warn = [];
      if (fps && fps < 15) warn.push(`Your camera runs at only ${fps.toFixed(0)} pictures per second: close other apps and tabs, plug in the charger.`);
      if (brightness !== null && brightness < 60) warn.push('The picture is dark: turn on a light in front of you.');
      this.warning = warn.join(' ');
      this.message = f ? 'Hand found. Get ready...' : 'Show your hand to the camera.';
      if (f && inBox && t - this._checkSince > 1.0) { this.step = 0; this.good = 0; }
      return;
    }

    const s = STEPS[this.step];
    this.message = s.text;
    if (!f) { this.warning = 'No hand found: keep the whole hand (wrist to fingertips) inside the box.'; return; }
    if (!inBox) { this.warning = 'Move your hand back into the box.'; return; }
    this.warning = '';
    // only count frames that already look like the asked pose (loose check), so the switch between poses is ignored
    const o = this.samples.open;
    const looksRight = s.key === 'open' ? f.curl > 1.3 && f.pinch > 0.35        // clearly open, not a fist or pinch
      : s.key === 'fist' ? f.curl < median(o.map((x) => x.curl)) - 0.15
      : f.pinch < median(o.map((x) => x.pinch)) - 0.2;
    if (!looksRight) { this.good = Math.max(0, this.good - dt); return; }
    this.samples[s.key].push(f);
    this.good += dt;
    if (this.good >= HOLD) { this.step += 1; this.good = 0; if (this.done) this._finish(); }
  }

  _finish() {
    const S = this.samples;
    this.measured = {
      openPinch: median(S.open.map((x) => x.pinch)), openCurl: median(S.open.map((x) => x.curl)),
      fistCurl: median(S.fist.map((x) => x.curl)), pinchPinch: median(S.pinch.map((x) => x.pinch)),
    };
    const r = thresholdsFrom(this.measured);
    if (!r.ok) {
      const which = r.problem === 'pinch' ? 'pinch' : 'fist';
      this.reset();
      this.step = 0;
      this.warning = `Your ${which} looked too much like an open hand. Let's try again: make it clear and hold it still.`;
      return;
    }
    this.result = r.cfg;
    this.message = 'Calibrated to your hand. In the practice round: pinch once to close the gripper, pinch again to open.';
  }
}

/** Average brightness (0-255) of the camera picture, measured on a tiny copy. */
export function brightnessOf(video) {
  if (!video || video.readyState < 2) return null;
  brightnessOf.c ??= Object.assign(document.createElement('canvas'), { width: 32, height: 24 });
  const g = brightnessOf.c.getContext('2d', { willReadFrequently: true });
  g.drawImage(video, 0, 0, 32, 24);
  const d = g.getImageData(0, 0, 32, 24).data;
  let s = 0;
  for (let i = 0; i < d.length; i += 4) s += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
  return s / (d.length / 4);
}
