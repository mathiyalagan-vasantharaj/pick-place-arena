// Gestures -> robot (no browser APIs, so Node tests can use it).
import { ClutchMapper, GESTURE, GestureEngine, OneEuro, features } from './gestures.js';

// ---------------------------------------------------------------- gestures -> robot
export class HandControl {
  constructor() {
    this.engine = new GestureEngine();
    this.mapper = new ClutchMapper();
    this.fPalm = new OneEuro(1.2, 4.0);
    this.fSize = new OneEuro(0.8, 2.0);
    this.last = { state: 'none', box: 'out', toggle: false };
    this.feats = null;
  }

  /** Use thresholds learned by the calibration (see calibration.js). */
  setConfig(cfg) { this.engine = new GestureEngine(cfg); }

  /** One control tick. sample may be null (no hand). Moves the arena target, toggles the gripper on pinch. */
  update(sample, t, arena, axes, game, aspect = 4 / 3) {
    let f = null;
    if (sample && t - sample.t <= GESTURE.staleAfter) {
      f = features(sample.img, sample.world, aspect);
      f.palm = this.fPalm.filter(f.palm, t);
      f.size = this.fSize.filter([f.size], t)[0];
    } else {
      this.fPalm.reset(); this.fSize.reset();
    }
    this.feats = f;
    const g = this.engine.update(f, t);
    this.last = g;
    const playing = game.state !== 'done';

    if (g.toggle && playing) { arena.setGripper(!arena.closed); game.onGrip(); }

    const out = this.mapper.update(g.state === 'open' && playing, f, arena.target, axes, t);
    const movedEnough = out && Math.hypot(...out.map((v, i) => v - arena.target[i])) > 1e-3;
    if (out && (movedEnough || game.state === 'running')) {   // tiny jitter must not move the robot before the clock starts
      const moved = movedEnough;
      arena.setTarget(out, arena.yaw);
      this.mapper.lastCmd = arena.target.slice();        // remember what was really applied (after limits)
      if (moved) game.onInput();
    }
    return g;
  }
}
