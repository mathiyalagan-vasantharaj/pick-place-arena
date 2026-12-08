// Talks to the database (Supabase) through its REST API: start, finish, add_episode, submit_feedback.

import { SCORED_ROUNDS, SUPABASE_KEY, SUPABASE_URL } from './config.js';
import { DATA_VERSION } from './game.js';

export const backendEnabled = () => Boolean(SUPABASE_URL && SUPABASE_KEY);

async function rpc(name, body) {
  const headers = { 'Content-Type': 'application/json', apikey: SUPABASE_KEY };
  if (SUPABASE_KEY.startsWith('eyJ')) headers.Authorization = 'Bearer ' + SUPABASE_KEY;   // legacy anon (JWT) keys
  let res;
  try {
    res = await fetch(`${SUPABASE_URL.replace(/\/$/, '')}/rest/v1/rpc/${name}`,
      { method: 'POST', headers, body: JSON.stringify(body) });
  } catch {
    throw new Error('No connection to the results server. Check your internet connection.');
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) throw new Error(data?.message || `Results server error (${res.status}).`);
  return data;
}

const randomSeeds = () => Array.from({ length: SCORED_ROUNDS }, () => Math.floor(Math.random() * 2 ** 31));

/** Registers the player (once per email) and returns { attempt_id, token, seeds, local }. */
export async function startAttempt({ name, email, consent, control, datasetConsent }) {
  if (!backendEnabled()) return { attempt_id: null, token: null, seeds: randomSeeds(), local: true };
  const rows = await rpc('start_attempt', {
    p_name: name, p_email: email, p_consent: consent, p_control: control,
    p_rounds: SCORED_ROUNDS, p_user_agent: navigator.userAgent,
    p_dataset_consent: Boolean(datasetConsent), p_app_version: DATA_VERSION,
  });
  return { ...rows[0], local: false };
}

/** Stores all scored rounds and their action logs. Retries a few times on network trouble. */
export async function finishAttempt(attempt, rounds, logs) {
  if (attempt.local) return;
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      await rpc('finish_attempt', { p_id: attempt.attempt_id, p_token: attempt.token, p_rounds: rounds, p_logs: logs });
      return;
    } catch (err) {
      lastErr = err;
      if (!/connection|server error \(5/i.test(err.message)) break;     // only retry network / 5xx problems
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

/** Stores one episode (practice, scored or extra round) for the training dataset. Never throws:
 *  a lost practice episode must not disturb the player. */
export async function addEpisode(attempt, episode) {
  if (!attempt || attempt.local) return false;
  for (let i = 0; i < 3; i++) {
    try {
      await rpc('add_episode', { p_id: attempt.attempt_id, p_token: attempt.token, ...episode });
      return true;
    } catch (err) {
      // database not upgraded yet (older add_episode without p_states): still save the episode without snapshots
      if (episode.p_states && /p_states|could not find the function/i.test(err.message)) {
        const { p_states, ...rest } = episode;
        episode = rest; i--; continue;
      }
      if (!/connection|server error \(5/i.test(err.message)) { console.warn('episode not saved:', err.message); return false; }
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
  return false;
}

/** Stores the optional review (once). Throws a readable message on failure. */
export async function submitFeedback(attempt, feedback) {
  if (!attempt || attempt.local) return;
  await rpc('submit_feedback', { p_id: attempt.attempt_id, p_token: attempt.token, p_feedback: feedback });
}
