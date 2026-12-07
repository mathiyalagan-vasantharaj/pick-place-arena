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
