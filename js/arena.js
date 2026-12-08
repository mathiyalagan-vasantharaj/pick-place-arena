// Franka Panda arena: load the scene and steer the gripper with Cartesian targets.
// JavaScript port of arena/robot.py. Runs the same in the browser and in Node (used for tests and,
// later, for checking scores on the server).
//
// Frame: x = forward (away from the robot base), y = left, z = up. Table top is z = 0.

export const COLORS = ['red', 'green', 'blue'];
export const WS_LO = [0.25, -0.45, 0.012];
export const WS_HI = [0.75, 0.45, 0.40];
export const GRIP_OPEN = 255, GRIP_CLOSED = 0;
export const SUBSTEPS = 8;                      // physics steps per control tick: 8 x 2 ms = 16 ms

// ---------------------------------------------------------------- loading
/** Copy every model file into MuJoCo's in-memory file system and compile arena.xml.
 *  getFile(relPath) must return a Uint8Array (fetch in the browser, fs in Node). */
export async function loadModel(mj, fileList, getFile) {
  try { mj.FS.mkdir('/arena'); } catch { /* already there */ }
  const files = await Promise.all(fileList.map(async (rel) => [rel, await getFile(rel)]));
  for (const [rel, bytes] of files) {
    let dir = '/arena';
    for (const part of rel.split('/').slice(0, -1)) {
      dir += '/' + part;
      try { mj.FS.mkdir(dir); } catch { /* exists */ }
    }
    mj.FS.writeFile('/arena/' + rel, bytes);
  }
  return mj.MjModel.from_xml_path('/arena/arena.xml');
}

// ---------------------------------------------------------------- small linear algebra helpers
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const quantize = (v) => Math.round(v * 1e5) / 1e5;
const rotz = (a) => [Math.cos(a), -Math.sin(a), 0, Math.sin(a), Math.cos(a), 0, 0, 0, 1];   // row-major 3x3
function matmul3(A, B) {
  const C = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[3 * i + j] += A[3 * i + k] * B[3 * k + j];
  return C;
}
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const col = (R, i) => [R[i], R[3 + i], R[6 + i]];

/** Solve A X = B for X (A: n x n, B: n x m, both arrays of rows) with Gaussian elimination. */
function solve(A, B) {
  const n = A.length, m = B[0].length;
  const M = A.map((row, i) => [...row, ...B[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let k = c; k < n + m; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row.slice(n).map((v) => v / M[i][i]));
}

// ---------------------------------------------------------------- the arena
export class Arena {
  constructor(mj, model) {
    this.mj = mj;
    this.model = model;
    this.data = new mj.MjData(model);
    this.ikData = new mj.MjData(model);                 // scratch copy for IK math
    const id = (type, name) => mj.mj_name2id(model, mj.mjtObj[type].value, name);
    this.tcp = id('mjOBJ_SITE', 'tcp');
    this.keyHome = id('mjOBJ_KEY', 'home');
    const jr = model.jnt_range;
    this.lo = [...Array(7).keys()].map((i) => jr[2 * i]);
    this.hi = [...Array(7).keys()].map((i) => jr[2 * i + 1]);
    this.mocap = {};
    for (const n of ['target', 'target_shadow', 'stack_pad', ...COLORS.map((c) => 'zone_' + c)]) {
      this.mocap[n] = model.body_mocapid[id('mjOBJ_BODY', n)];
    }
    this.cubeBody = {}; this.cubeQpos = {}; this.cubeDof = {};
    for (const c of COLORS) {
      this.cubeBody[c] = id('mjOBJ_BODY', 'cube_' + c);
      const j = id('mjOBJ_JOINT', 'cube_' + c);
      this.cubeQpos[c] = model.jnt_qposadr[j];
      this.cubeDof[c] = model.jnt_dofadr[j];
    }
    this.jacp = new mj.DoubleBuffer(3 * model.nv);
    this.jacr = new mj.DoubleBuffer(3 * model.nv);
    this.controlDt = SUBSTEPS * model.opt.timestep;
    this.reset();
  }

  // ---------------------------------------------- episode
  reset() {
    const { mj, model, data } = this;
    mj.mj_resetDataKeyframe(model, data, this.keyHome);
    mj.mj_forward(model, data);
    this.qHome = Array.from(data.qpos.slice(0, 7));
    this.qDes = this.qHome.slice();
    this.Rdown = Array.from(data.site_xmat.slice(9 * this.tcp, 9 * this.tcp + 9));
    this.homePos = Array.from(data.site_xpos.slice(3 * this.tcp, 3 * this.tcp + 3));
    // quantized like every command (setTarget): the live game re-sends the target every tick, even while the
    // player has not moved yet, and a replay must see exactly the same numbers from the very first tick
    this.target = this.homePos.map(quantize);
    this.yaw = 0;
    this.closed = false;
    this._showTarget();
  }

  // ---------------------------------------------- commands
  setTarget(pos, yaw) {
    // rounded to 0.01 mm / 0.00001 rad, so the logged commands replay the round exactly (score check, Step 7)
    this.target = pos.map((v, i) => quantize(clamp(v, WS_LO[i], WS_HI[i])));
    this.yaw = quantize(clamp(yaw, -Math.PI / 2, Math.PI / 2));
    this._showTarget();
  }

  setGripper(closed) {
    this.closed = !!closed;
    this.data.ctrl[7] = this.closed ? GRIP_CLOSED : GRIP_OPEN;
  }

  /** One control tick: IK toward the target, then SUBSTEPS physics steps. */
  step(ikIters = 2) {
    for (let i = 0; i < ikIters; i++) this._ikIteration();
    const ctrl = this.data.ctrl;
    for (let i = 0; i < 7; i++) ctrl[i] = this.qDes[i];
    for (let i = 0; i < SUBSTEPS; i++) this.mj.mj_step(this.model, this.data);
  }

  // ---------------------------------------------- state
  get time() { return this.data.time; }
  get tcpPos() { return Array.from(this.data.site_xpos.slice(3 * this.tcp, 3 * this.tcp + 3)); }
  cubePos(c) { const b = this.cubeBody[c]; return Array.from(this.data.xpos.slice(3 * b, 3 * b + 3)); }
  cubeSpeed(c) { const d = this.cubeDof[c]; const v = this.data.qvel; return Math.hypot(v[d], v[d + 1], v[d + 2]); }
  zonePos(c) { const m = this.mocap['zone_' + c]; return Array.from(this.data.mocap_pos.slice(3 * m, 3 * m + 3)); }
  padPos() { const m = this.mocap.stack_pad; return Array.from(this.data.mocap_pos.slice(3 * m, 3 * m + 3)); }

  /** Zones and the stacking pad are paint on the table (no collision). z = HIDDEN puts one under the table top. */
  setZone(c, x, y, z = 0.0005) { this._setMocap('zone_' + c, x, y, z); }
  setPad(x, y, z = 0.0005) { this._setMocap('stack_pad', x, y, z); }
  _setMocap(name, x, y, z) {
    const m = this.mocap[name], mp = this.data.mocap_pos;
    mp[3 * m] = x; mp[3 * m + 1] = y; mp[3 * m + 2] = z;
  }

  // ---------------------------------------------- state snapshots (stored with every episode)
  /** Full simulation state, rounded: [qpos (30), qvel (27), qDes (7)]. Stored every STATE_EVERY ticks, so an
   *  episode stays usable even if a replay ever drifts (restore() re-syncs the simulation at each snapshot). */
  snapshot() {
    const r = (v, k) => Math.round(v * k) / k;
    return [...Array.from(this.data.qpos, (v) => r(v, 1e6)), ...Array.from(this.data.qvel, (v) => r(v, 1e5)),
            ...this.qDes.map((v) => r(v, 1e6))];
  }
  restore(s) {
    const { model, data } = this, nq = model.nq, nv = model.nv;
    data.qpos.set(s.slice(0, nq));
    data.qvel.set(s.slice(nq, nq + nv));
    this.qDes = s.slice(nq + nv, nq + nv + 7);
    this.mj.mj_forward(model, data);
  }

  setCube(c, x, y, yaw) {
    const q = this.cubeQpos[c], qp = this.data.qpos;
    qp[q] = x; qp[q + 1] = y; qp[q + 2] = 0.02;
    qp[q + 3] = Math.cos(yaw / 2); qp[q + 4] = 0; qp[q + 5] = 0; qp[q + 6] = Math.sin(yaw / 2);
  }

  forward() { this.mj.mj_forward(this.model, this.data); }

  // ---------------------------------------------- internals
  /** Damped-least-squares IK on the *desired* joint angles (keeps the command smooth). */
  _ikIteration(damping = 0.05, maxStep = 0.01, postureGain = 0.05) {
    const { mj, model, ikData: d2 } = this;
    const nv = model.nv;
    d2.qpos.set(this.data.qpos);
    d2.qpos.set(this.qDes, 0);
    mj.mj_kinematics(model, d2);
    mj.mj_comPos(model, d2);

    const pos = d2.site_xpos.slice(3 * this.tcp, 3 * this.tcp + 3);
    const R = Array.from(d2.site_xmat.slice(9 * this.tcp, 9 * this.tcp + 9));
    const Rg = matmul3(rotz(this.yaw), this.Rdown);
    const ePos = [0, 1, 2].map((i) => clamp(this.target[i] - pos[i], -maxStep, maxStep));
    const eRot = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      const c = cross(col(R, i), col(Rg, i));
      for (let k = 0; k < 3; k++) eRot[k] += 0.5 * c[k];
    }
    const e = [...ePos, ...eRot];

    mj.mj_jacSite(model, d2, this.jacp, this.jacr, this.tcp);
    const jp = this.jacp.GetView(), jr = this.jacr.GetView();
    const J = [0, 1, 2].map((r) => Array.from(jp.slice(r * nv, r * nv + 7)))
      .concat([0, 1, 2].map((r) => Array.from(jr.slice(r * nv, r * nv + 7))));       // 6 x 7

    // dq = J^T (J J^T + lambda^2 I)^-1 e
    const JJt = J.map((a, i) => J.map((b, j) => a.reduce((s, v, k) => s + v * b[k], 0) + (i === j ? damping ** 2 : 0)));
    const y = solve(JJt, e.map((v) => [v])).map((r) => r[0]);
    const dq = [...Array(7).keys()].map((k) => J.reduce((s, row, i) => s + row[k] * y[i], 0));

    // null space: use the 7th joint's freedom to drift toward the home posture
    //   N z = z - J^T (J J^T)^-1 J z
    const JJt0 = J.map((a, i) => J.map((b, j) => a.reduce((s, v, k) => s + v * b[k], 0) + (i === j ? 1e-9 : 0)));
    const z = this.qHome.map((h, k) => postureGain * (h - this.qDes[k]));
    const Jz = J.map((row) => row.reduce((s, v, k) => s + v * z[k], 0));
    const w = solve(JJt0, Jz.map((v) => [v])).map((r) => r[0]);
    for (let k = 0; k < 7; k++) dq[k] += z[k] - J.reduce((s, row, i) => s + row[k] * w[i], 0);
    for (let k = 0; k < 7; k++) this.qDes[k] = clamp(this.qDes[k] + dq[k], this.lo[k], this.hi[k]);
  }

  _showTarget() {
    const mp = this.data.mocap_pos, t = this.mocap.target, s = this.mocap.target_shadow;
    mp[3 * t] = this.target[0]; mp[3 * t + 1] = this.target[1]; mp[3 * t + 2] = this.target[2];
    mp[3 * s] = this.target[0]; mp[3 * s + 1] = this.target[1]; mp[3 * s + 2] = 0.0008;
  }
}

