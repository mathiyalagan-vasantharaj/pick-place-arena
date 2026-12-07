// Hand -> robot: smoothing filter, gestures (open / fist / pinch) and clutch mapping.
// Pure logic, no browser APIs, so it can be tested in Node with synthetic hands.
//
// MediaPipe landmark indices: 0 wrist, 4 thumb tip, 8 index tip, 9 middle knuckle, 12/16/20 other fingertips.

export const PALM_IDS = [0, 5, 9, 13, 17];

export const GESTURE = {
  pinchOn: 0.28, pinchOff: 0.42,      // thumb-index distance / palm length (with hysteresis)
  fistOn: 1.25, fistOff: 1.45,        // mean fingertip-to-wrist distance / palm length
  pinchCooldown: 0.30,                // s between two gripper toggles
  fistLockout: 0.25,                  // s after opening a fist during which a pinch cannot toggle
  staleAfter: 0.25,                   // s without a new camera result = hand lost
  box: [0.10, 0.08, 0.90, 0.92],      // x0, y0, x1, y1: where the hand must stay (image fractions)
  edge: 0.05,                         // inside the box but this close to its edge = amber warning
};

export const MAPPING = {
  gainSide: 0.7,                      // metres of robot motion per image width, left/right
  gainUp: 0.6,                        // metres per image height, up/down
  gainDepth: 0.8,                     // metres per 100 % change in palm size (toward/away from camera)
  maxSpeed: 1.2,                      // m/s limit for the target
};

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

// ---------------------------------------------------------------- One Euro filter
/** Smooths hard when the hand is still (no jitter), lightly when it moves fast (no lag). */
export class OneEuro {
  constructor(minCutoff = 1.2, beta = 4.0, dCutoff = 1.0) { Object.assign(this, { minCutoff, beta, dCutoff }); this.reset(); }
  reset() { this.x = null; this.dx = null; this.t = null; }
  static alpha(cutoff, dt) { const tau = 1 / (2 * Math.PI * cutoff); return 1 / (1 + tau / dt); }
  filter(x, t) {
    if (this.x === null) { this.x = x.slice(); this.dx = x.map(() => 0); this.t = t; return x.slice(); }
    const dt = Math.max(t - this.t, 1e-3);
    const ad = OneEuro.alpha(this.dCutoff, dt);
    this.dx = x.map((v, i) => ad * (v - this.x[i]) / dt + (1 - ad) * this.dx[i]);
    this.x = x.map((v, i) => {
      const a = OneEuro.alpha(this.minCutoff + this.beta * Math.abs(this.dx[i]), dt);
      return a * v + (1 - a) * this.x[i];
    });
    this.t = t;
    return this.x.slice();
  }
}

// ---------------------------------------------------------------- features
/** img: 21 points in image fractions (mirrored, x to the right), world: 21 points in metres. */
export function features(img, world, aspect = 4 / 3) {
  const palmLen = dist(world[0], world[9]) + 1e-9;
  const pinch = dist(world[4], world[8]) / palmLen;
  const curl = [12, 16, 20].reduce((s, i) => s + dist(world[i], world[0]), 0) / 3 / palmLen;
  const palm = [0, 1].map((k) => PALM_IDS.reduce((s, i) => s + img[i][k], 0) / PALM_IDS.length);
  const size = Math.hypot((img[0][0] - img[9][0]) * aspect, img[0][1] - img[9][1]);
  return { palm, size, pinch, curl };
}

export function boxStatus([x, y], cfg = GESTURE) {
  const [x0, y0, x1, y1] = cfg.box, m = cfg.edge;
  if (x < x0 || x > x1 || y < y0 || y > y1) return 'out';
  if (x < x0 + m || x > x1 - m || y < y0 + m || y > y1 - m) return 'edge';
  return 'ok';
}

// ---------------------------------------------------------------- gestures with hysteresis
export class GestureEngine {
  constructor(cfg = GESTURE) { this.cfg = cfg; this.fist = false; this.pinch = false; this.lastToggle = -1e9; this.fistReleased = -1e9; }

  /** Returns { state: 'none'|'out'|'fist'|'pinch'|'open', box, toggle } — toggle = pinch just started. */
  update(f, t) {
    const c = this.cfg;
    if (!f) { this.fist = this.pinch = false; return { state: 'none', box: 'out', toggle: false }; }
    const wasFist = this.fist;
    this.fist = f.curl < (this.fist ? c.fistOff : c.fistOn);
    if (wasFist && !this.fist) this.fistReleased = t;
    let toggle = false;
    if (this.fist) {
      this.pinch = false;                                  // a fist is never a pinch
    } else {
      const wasPinch = this.pinch;
      this.pinch = f.pinch < (this.pinch ? c.pinchOff : c.pinchOn);
      const allowed = t - this.lastToggle >= c.pinchCooldown && t - this.fistReleased >= c.fistLockout;
      if (this.pinch && !wasPinch && allowed) { toggle = true; this.lastToggle = t; }
    }
    const box = boxStatus(f.palm, c);
    const state = box === 'out' ? 'out' : this.fist ? 'fist' : this.pinch ? 'pinch' : 'open';
    return { state, box, toggle };
  }
}

// ---------------------------------------------------------------- clutch mapping
/** Like a mouse: while the hand is open, robot target = anchor + gain x hand motion. Fist / pinch / leaving
 *  the box lets go; opening the hand again grabs a new anchor, so you can reposition without moving the robot. */
export class ClutchMapper {
  constructor(cfg = MAPPING) { this.cfg = cfg; this.anchor = null; this.lastCmd = null; this.tPrev = null; }
  release() { this.anchor = null; }

  /** axes = { forward, right } unit vectors on the table (from the 3D camera). Returns a new target or null. */
  update(engaged, f, current, axes, t) {
    const dt = this.tPrev === null ? 1 / 60 : Math.min(Math.max(t - this.tPrev, 1e-3), 0.1);
    this.tPrev = t;
    // someone else (keyboard, H key, new round) moved the target: start from where it is now
    if (this.lastCmd && current.some((v, i) => Math.abs(v - this.lastCmd[i]) > 1e-6)) this.anchor = null;
    if (!engaged || !f) { this.anchor = null; this.lastCmd = current.slice(); return null; }
    if (!this.anchor) this.anchor = { palm: f.palm.slice(), size: f.size, target: current.slice() };

    const c = this.cfg, a = this.anchor;
    const side = c.gainSide * (f.palm[0] - a.palm[0]);
    const up = -c.gainUp * (f.palm[1] - a.palm[1]);           // image y grows downward
    const depth = c.gainDepth * (f.size / a.size - 1);         // palm looks bigger = hand pushed toward screen
    const want = [0, 1, 2].map((i) => a.target[i] + axes.right[i] * side + axes.forward[i] * depth + (i === 2 ? up : 0));

    const step = want.map((v, i) => v - current[i]);
    const n = Math.hypot(...step), lim = c.maxSpeed * dt;
    const out = n > lim ? current.map((v, i) => v + step[i] * lim / n) : want;
    this.lastCmd = out.slice();
    return out;
  }
}
