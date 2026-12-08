// Score checker: replays every finished, not-yet-checked attempt and writes verified = true / false.
//
// Runs on YOUR computer (never in the website), because it uses the SECRET key:
//   export SUPABASE_URL='https://xxxx.supabase.co'
//   export SUPABASE_SECRET_KEY='sb_secret_...'
//   node verify/verify.mjs            # check new attempts
//   node verify/verify.mjs --all      # check everything again

import loadMujoco from '@mujoco/mujoco';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Arena, loadModel } from '../js/arena.js';
import { DATA_VERSION, Game } from '../js/game.js';
import { checkSegments, compareResults, replayRound, stateDrift } from '../js/replay.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const URL_ = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const KEY = process.env.SUPABASE_SECRET_KEY || '';
if (!URL_ || !KEY) {
  console.error('Set SUPABASE_URL and SUPABASE_SECRET_KEY first (see the comment at the top of this file).');
  process.exit(1);
}
const headers = { apikey: KEY, 'Content-Type': 'application/json' };
if (KEY.startsWith('eyJ')) headers.Authorization = 'Bearer ' + KEY;     // legacy service_role key

async function api(method, route, body) {
  const res = await fetch(`${URL_}/rest/v1/${route}`, { method, headers: { ...headers, Prefer: 'return=minimal' },
    body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${route}: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

/** GET in pages (the API returns at most 1000 rows, and logs are big): yields rows ordered by `key`. */
async function* pages(table, select, filter, key, size = 25) {
  let after = null;
  for (;;) {
    const cond = after === null ? '' : `&${key}=gt.${encodeURIComponent(after)}`;
    const rows = await api('GET', `${table}?select=${select}${filter}${cond}&order=${key}&limit=${size}`);
    for (const r of rows) yield r;
    if (rows.length < size) return;
    after = rows[rows.length - 1][key];
  }
}

const all = process.argv.includes('--all');
// only rows recorded by THIS code version can be replayed (older ones need `git checkout <their tag>`)
const attemptFilter = `&status=eq.finished&app_version=eq.${DATA_VERSION}${all ? '' : '&verified=is.null'}`;
const episodeFilter = `&version=eq.${DATA_VERSION}${all ? '' : '&verified=is.null'}`;
console.log(`checking data version ${DATA_VERSION}${all ? ' (everything again)' : ' (new rows only)'}`);

const mj = await loadMujoco();
const files = JSON.parse(fs.readFileSync(path.join(root, 'models/manifest.json')));
const model = await loadModel(mj, files, (rel) => fs.readFileSync(path.join(root, 'models', rel)));
const arena = new Arena(mj, model);
const game = new Game(arena);

let bad = 0, nAttempts = 0;
for await (const row of pages('attempts', 'id,created_at,full_name,email,rounds,logs', attemptFilter, 'created_at')) {
  nAttempts++;
  const notes = [];
  let ok = Array.isArray(row.rounds) && Array.isArray(row.logs) && row.rounds.length === row.logs.length;
  if (!ok) notes.push('rounds and logs do not match');
  else {
    row.rounds.forEach((saved, i) => {
      const c = compareResults(saved, replayRound(arena, game, saved, row.logs[i]));
      ok &&= c.ok;
      notes.push(c.note);
    });
  }
  if (!ok) bad++;
  await api('PATCH', `attempts?id=eq.${row.id}`, { verified: ok, verify_note: notes.join(' | ') });
  console.log(`${ok ? 'OK      ' : 'MISMATCH'} ${row.full_name} <${row.email}>\n         ${notes.join('\n         ')}`);
}
console.log(`attempts: ${nAttempts - bad} verified, ${bad} mismatch(es)`);

// ---------------------------------------------- episodes: replay, verify, and label for the dataset
/** Training labels from a round result (the replayed one, or the saved one once it is proven consistent). */
function labelsFrom(r) {
  const placed = r.cubes.filter((x) => x.correct).length;
  return {
    success: r.finished_by === 'complete',                     // all cubes in their zones / tower complete
    cubes_placed: placed,                                      // sort: cubes in zones · stack: tower height
    accuracy_pct: r.accuracy_pct, seconds: r.seconds, grips: r.grips, task: r.task,
    order_errors: r.order_errors, placed_order: r.placed_order,
    events: r.events,                                          // grasp / release / place times
    instruction: r.instruction,                                // language label for the policy
    // simple quality label for training: complete + accurate + not too slow + right order
    quality: r.finished_by === 'complete' && r.accuracy_pct >= 70 && r.seconds <= (r.task === 'stack' ? 120 : 90) && !r.order_errors ? 'good'
      : placed > 0 ? 'partial' : 'poor',
  };
}
const count = { ok: 0, bad: 0, success: 0, good: 0 };
for await (const ep of pages('episodes', 'id,kind,version,seed,control,task,result,log,states', episodeFilter, 'id')) {
  const replayed = replayRound(arena, game, { ...ep.result, seed: ep.seed, task: ep.task ?? ep.result.task }, ep.log);
  const c = compareResults(ep.result, replayed);
  const drift = stateDrift(ep.states, game.states);                   // replay vs. snapshots stored while playing
  const labels = { ...labelsFrom(replayed), drift, note: c.note };    // drift { cube_mm, joint_deg }: 0 = exact
  let ok = c.ok && (!drift || drift.cube_mm < 1), replay = 'exact';
  if (!ok && ep.states) {                            // not bit-exact: check it second by second against the snapshots
    const seg = checkSegments(arena, game, { ...ep.result, seed: ep.seed, task: ep.task }, ep.log, ep.states);
    labels.note += ` | ${seg.note}`;
    if (seg.ok) { ok = true; replay = 'resynced'; Object.assign(labels, labelsFrom(ep.result)); }   // the saved result holds
  }
  labels.replay = ok ? replay : 'failed';            // exporter: 'exact' = replay as is, 'resynced' = re-sync every snapshot
  await api('PATCH', `episodes?id=eq.${ep.id}`, { verified: ok, labels });
  ok ? count.ok++ : count.bad++;
  if (labels.success) count.success++;
  if (labels.quality === 'good') count.good++;
  console.log(`${ok ? 'OK      ' : 'MISMATCH'} episode ${ep.id} ${ep.kind} ${replayed.task}: ${labels.quality}` +
              `${drift ? `, drift ${drift.cube_mm} mm` : ''}`);
}
console.log(`episodes: ${count.ok} verified, ${count.bad} mismatch(es), ${count.success} successful, ${count.good} good for training`);
