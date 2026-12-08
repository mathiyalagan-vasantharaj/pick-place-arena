// Replays a saved round from its seed and command log, in the same physics, and returns the result.
// Used by the score checker (verify/verify.mjs). Identical inputs give identical physics, so an honest
// result is reproduced exactly; an edited score is not.

export function replayRound(arena, game, saved, log) {
  game.newRound(saved.seed, saved.task ?? 'sort');
  for (let i = 0; i < (saved.idle_ticks ?? 0); i++) { arena.step(); game.update(); }
  for (const [x, y, z, yaw, grip] of log) {
    arena.setTarget([x, y, z], yaw);
    if (Boolean(grip) !== arena.closed) arena.setGripper(Boolean(grip));
    game.onInput();
    arena.step();
    game.update();
    if (game.state === 'done') break;
  }
  if (game.state !== 'done') game.finish(['player', 'abandoned'].includes(saved.finished_by) ? saved.finished_by : 'replay-ended');
  return game.result;
}

/** How far a replay drifted from the snapshots stored while playing: largest cube position error (mm) and
 *  joint angle error (degrees) over all stored ticks. Snapshot layout: [tick, qpos (30), qvel (27), qDes (7)];
 *  qpos = 7 arm joints, 2 fingers, then 3 cubes x (x, y, z, qw, qx, qy, qz). */
export function stateDrift(saved, replayed) {
  if (!Array.isArray(saved) || !saved.length) return null;
  const byTick = new Map(replayed.map((s) => [s[0], s]));
  let cubeMm = 0, jointDeg = 0, compared = 0;
  for (const s of saved) {
    const r = byTick.get(s[0]);
    if (!r) continue;
    compared++;
    for (let j = 1; j <= 7; j++) jointDeg = Math.max(jointDeg, Math.abs(s[j] - r[j]) * 180 / Math.PI);
    for (let c = 0; c < 3; c++) {
      const o = 1 + 9 + 7 * c;
      cubeMm = Math.max(cubeMm, 1000 * Math.hypot(s[o] - r[o], s[o + 1] - r[o + 1], s[o + 2] - r[o + 2]));
    }
  }
  return { cube_mm: Math.round(cubeMm * 100) / 100, joint_deg: Math.round(jointDeg * 1000) / 1000,
           compared, missing: saved.length - compared };
}

/** Compare a saved result with its replay. Returns { ok, note }. */
export function compareResults(saved, replayed, tol = { score: 0.5, seconds: 0.05, accuracy: 0.5 }) {
  const d = {
    score: Math.abs(saved.score - replayed.score),
    seconds: Math.abs(saved.seconds - replayed.seconds),
    accuracy: Math.abs(saved.accuracy_pct - replayed.accuracy_pct),
  };
  // every cube must also end up in the same place (within 2 mm), even ones that were not placed
  const cubesMatch = (saved.cubes || []).every((c, i) => Math.abs(c.distance_cm - replayed.cubes[i].distance_cm) <= 0.2);
  const orderMatch = JSON.stringify(saved.placed_order ?? null) === JSON.stringify(replayed.placed_order ?? null)
    || saved.placed_order === undefined;                                     // older results have no order field
  const ok = d.score <= tol.score && d.seconds <= tol.seconds && d.accuracy <= tol.accuracy
    && saved.finished_by === replayed.finished_by && cubesMatch && orderMatch;
  const note = `game ${saved.game ?? '?'}: saved ${saved.score} pts / ${saved.accuracy_pct} % / ${saved.seconds} s` +
    ` (${saved.finished_by}), replay ${replayed.score} pts / ${replayed.accuracy_pct} % / ${replayed.seconds} s` +
    ` (${replayed.finished_by}) -> ${ok ? 'OK' : 'MISMATCH'}`;
  return { ok, note };
}

/** Second-level check for episodes that do not replay bit-exactly (e.g. recorded in another browser engine):
 *  restore every stored snapshot, replay the commands up to the next snapshot and measure how far the physics
 *  ends from it. A real recording stays within a few millimetres in every 1 s segment; made-up numbers do not.
 *  Then the saved accuracy must follow from the final stored state. Returns { ok, worst_mm, accuracy, note }. */
export function checkSegments(arena, game, saved, log, states, tolMm = 2) {
  if (!Array.isArray(states) || states.length < 1) return { ok: false, note: 'no snapshots' };
  let worst = 0, from = null;
  for (const s of states) {
    game.newRound(saved.seed, saved.task ?? 'sort');
    let tick = 0;
    if (from) { arena.restore(from.slice(1)); tick = from[0]; }
    else for (let i = 0; i < (saved.idle_ticks ?? 0); i++) arena.step();
    for (; tick < s[0] && tick < log.length; tick++) {
      const [x, y, z, yaw, grip] = log[tick];
      arena.setTarget([x, y, z], yaw);
      if (Boolean(grip) !== arena.closed) arena.setGripper(Boolean(grip));
      arena.step();
    }
    worst = Math.max(worst, stateDrift([s], [[s[0], ...arena.snapshot()]]).cube_mm);
    from = s;
  }
  // score the final stored state the same way the game does
  const last = states[states.length - 1];
  game.newRound(saved.seed, saved.task ?? 'sort');
  arena.restore(last.slice(1));
  game.state = 'running'; game.tStart = arena.time - saved.seconds;
  const accuracy = game.finish(saved.finished_by).accuracy_pct;
  const ok = worst <= tolMm && Math.abs(accuracy - saved.accuracy_pct) <= 0.5 && last[0] === log.length;
  return { ok, worst_mm: Math.round(worst * 100) / 100, accuracy,
           note: `segments: worst ${worst.toFixed(2)} mm per second, final-state accuracy ${accuracy} % -> ${ok ? 'OK' : 'MISMATCH'}` };
}
