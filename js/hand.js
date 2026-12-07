// Webcam + MediaPipe hand tracking in the browser, and the glue from hand gestures to the robot.
// The video never leaves the computer: MediaPipe runs inside the page and only 21 hand points are used.

import { FilesetResolver, HandLandmarker } from '../vendor/mediapipe/vision_bundle.mjs';
import { GESTURE } from './gestures.js';
export { HandControl } from './hand-core.js';

const MODEL = 'vendor/mediapipe/hand_landmarker.task';
const WASM = 'vendor/mediapipe/wasm';
const BONES = [[0, 1], [1, 2], [2, 3], [3, 4], [0, 5], [5, 6], [6, 7], [7, 8], [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16], [13, 17], [17, 18], [18, 19], [19, 20], [0, 17]];

// ---------------------------------------------------------------- camera + MediaPipe
export class HandTracker {
  constructor(video) { this.video = video; this.sample = null; this.fps = 0; this._lastVideoTime = -1; this._lastT = 0; }

  async start() {
    const fileset = await FilesetResolver.forVisionTasks(WASM);
    const head = await fetch(MODEL, { method: 'HEAD' });
    if (!head.ok) throw new Error('Hand model not found at ' + MODEL + ' (see the download step).');
    const make = (delegate) => HandLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: MODEL, delegate },
      runningMode: 'VIDEO', numHands: 1,
      minHandDetectionConfidence: 0.5, minHandPresenceConfidence: 0.5, minTrackingConfidence: 0.5,
    });
    try { this.landmarker = await make('GPU'); } catch { this.landmarker = await make('CPU'); }

    this.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }, audio: false,
    });
    this.video.srcObject = this.stream;
    await this.video.play();
    this.aspect = this.video.videoWidth / this.video.videoHeight || 4 / 3;
  }

  /** Call every animation frame. Runs detection only when the camera delivered a new picture. */
  poll(nowMs) {
    const v = this.video;
    if (!this.landmarker || v.readyState < 2 || v.currentTime === this._lastVideoTime) return;
    this._lastVideoTime = v.currentTime;
    const r = this.landmarker.detectForVideo(v, nowMs);
    const t = nowMs / 1000;
    if (this._lastT) this.fps = 0.9 * this.fps + 0.1 / Math.max(t - this._lastT, 1e-3);
    this._lastT = t;
    if (r.landmarks?.length) {
      // mirror x so the picture behaves like a mirror: move your hand right, it goes right
      const img = r.landmarks[0].map((p) => [1 - p.x, p.y, p.z]);
      const world = r.worldLandmarks[0].map((p) => [-p.x, p.y, p.z]);
      this.sample = { t, img, world };
    } else {
      this.sample = null;
    }
  }

  stop() { this.stream?.getTracks().forEach((tr) => tr.stop()); this.landmarker?.close(); this.landmarker = null; }
}

// ---------------------------------------------------------------- small camera preview
const BOX_COLOR = { ok: '#4cd07a', edge: '#ffb020', out: '#ff5a5a' };
const STATE_TEXT = { open: '✋ moving', fist: '✊ paused', pinch: '🤏 gripper', out: 'hand outside box', none: 'no hand found',
  calib: 'calibrating...' };

export function drawPreview(canvas, video, sample, ctrl, showNumbers) {
  const g = canvas.getContext('2d'), w = canvas.width, h = canvas.height;
  g.save();
  g.translate(w, 0); g.scale(-1, 1);                    // mirror the picture
  if (video.readyState >= 2) g.drawImage(video, 0, 0, w, h); else { g.fillStyle = '#111'; g.fillRect(0, 0, w, h); }
  g.restore();

  const [x0, y0, x1, y1] = GESTURE.box;
  g.setLineDash([7, 5]); g.lineWidth = 2; g.strokeStyle = BOX_COLOR[ctrl.last.box];
  g.strokeRect(x0 * w, y0 * h, (x1 - x0) * w, (y1 - y0) * h);
  g.setLineDash([]);

  if (sample) {
    const P = sample.img.map((p) => [p[0] * w, p[1] * h]);
    g.strokeStyle = 'rgba(255,255,255,0.9)'; g.lineWidth = 2;
    for (const [a, b] of BONES) { g.beginPath(); g.moveTo(...P[a]); g.lineTo(...P[b]); g.stroke(); }
    g.fillStyle = '#ff4d6d';
    for (const p of P) { g.beginPath(); g.arc(p[0], p[1], 3, 0, 2 * Math.PI); g.fill(); }
  }
  g.font = '600 15px system-ui, sans-serif';
  g.fillStyle = 'rgba(0,0,0,0.55)'; g.fillRect(0, h - 26, w, 26);
  g.fillStyle = '#fff'; g.fillText(STATE_TEXT[ctrl.last.state], 8, h - 8);
  if (showNumbers && ctrl.feats) {
    const f = ctrl.feats;
    g.font = '12px ui-monospace, monospace';
    g.fillStyle = 'rgba(0,0,0,0.55)'; g.fillRect(0, 0, w, 20);
    g.fillStyle = '#fff';
    g.fillText(`pinch ${f.pinch.toFixed(2)}  curl ${f.curl.toFixed(2)}  size ${f.size.toFixed(3)}`, 6, 14);
  }
}
