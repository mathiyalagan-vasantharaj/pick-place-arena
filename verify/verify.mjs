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
import { compareResults, replayRound } from '../js/replay.js';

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

const all = process.argv.includes('--all');
const filter = all ? 'status=eq.finished' : 'status=eq.finished&verified=is.null';
const rows = await api('GET', `attempts?select=id,full_name,email,rounds,logs&${filter}&order=created_at`);
const epFilter = all ? '' : '&verified=is.null';
const episodes = await api('GET', `episodes?select=id,kind,version,seed,control,task,result,log${epFilter}&order=id`);
console.log(`${rows.length} attempt(s) and ${episodes.length} episode(s) to check`);
if (!rows.length && !episodes.length) process.exit(0);

const mj = await loadMujoco();
const files = JSON.parse(fs.readFileSync(path.join(root, 'models/manifest.json')));
const model = await loadModel(mj, files, (rel) => fs.readFileSync(path.join(root, 'models', rel)));
const arena = new Arena(mj, model);
const game = new Game(arena);

let bad = 0;
for (const row of rows) {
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
console.log(`attempts: ${rows.length - bad} verified, ${bad} mismatch(es)`);

// ---------------------------------------------- episodes: replay, verify, and label for the dataset
const count = { ok: 0, bad: 0, skipped: 0, success: 0 };
for (const ep of episodes) {
  if (ep.version !== DATA_VERSION) { count.skipped++; continue; }      // needs the code version that recorded it
  const replayed = replayRound(arena, game, { ...ep.result, seed: ep.seed, task: ep.task ?? ep.result.task }, ep.log);
  const c = compareResults(ep.result, replayed);
  const placed = replayed.cubes.filter((x) => x.correct).length;
  const labels = {
    success: replayed.finished_by === 'complete',                     // all 3 cubes resting in their zones
    cubes_placed: placed,
    accuracy_pct: replayed.accuracy_pct,
    seconds: replayed.seconds,
    grips: replayed.grips,
    task: replayed.task,
    order_errors: replayed.order_errors,
    placed_order: replayed.placed_order,
    events: replayed.events,                                           // grasp / release / place times
    // simple quality label for training: complete + accurate + not too slow
    quality: replayed.finished_by === 'complete' && replayed.accuracy_pct >= 70 && replayed.seconds <= 90 && !replayed.order_errors ? 'good'
      : placed > 0 ? 'partial' : 'poor',
    note: c.note,
  };
  await api('PATCH', `episodes?id=eq.${ep.id}`, { verified: c.ok, labels });
  c.ok ? count.ok++ : count.bad++;
  if (labels.success) count.success++;
}
console.log(`episodes: ${count.ok} verified, ${count.bad} mismatch(es), ${count.skipped} other version, ${count.success} successful`);
