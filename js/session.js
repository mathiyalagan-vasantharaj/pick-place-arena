// The assessment flow: register -> practice (not scored) -> scored games -> results saved -> optional
// bonus rounds for the dataset. EVERY round (practice, scored, bonus) is also stored as an "episode":
// seed + command log, which replays exactly and becomes training data later.

import { addEpisode, finishAttempt, startAttempt, submitFeedback } from './backend.js';
import { SCORED_ROUNDS } from './config.js';
import { DATA_VERSION, TASK_NAMES } from './game.js';

// Game 1 = sort (each cube into its zone), game 2 = stack (a tower in the order shown on screen).
export const SCORED_TASKS = ['sort', 'stack'];
const other = (task) => (task === 'sort' ? 'stack' : 'sort');

const MIN_EPISODE_TICKS = 190;         // about 3 s of real play; shorter practice tries are not worth storing

export class Session {
  constructor(game, onChange) {
    this.game = game;
    this.onChange = onChange;           // called whenever the phase changes, so the page can update
    this.phase = 'register';            // register | practice | scored | submitting | feedback | finished | extra | error
    this.attempt = null;
    this.index = 0;                     // which scored game (0-based)
    this.results = [];
    this.logs = [];
    this.error = '';
    this.kind = null;                   // 'practice' | 'scored' | 'extra' for the round on screen
    this.savedRound = 0;                // game.round of the last round sent as an episode
    this.episodesSaved = 0;
    this.extraDone = 0;
    this.stats = { fps: [], cameraFps: [] };
  }

  get playing() { return ['practice', 'scored', 'extra'].includes(this.phase); }
  get label() {
    const task = TASK_NAMES[this.game.task] ?? this.game.task;
    if (this.phase === 'practice') return `Practice (${task}) · not scored`;
    if (this.phase === 'scored') return `Game ${this.index + 1} of ${SCORED_ROUNDS} (${task}) · scored`;
    if (this.phase === 'extra') return `Bonus round ${this.extraDone + 1} · helps train robots 🤖`;
    return '';
  }

  async register(player) {
    this.player = player;
    this.attempt = await startAttempt(player);          // throws with a readable message (e.g. email used)
    this._newRound('practice');
    this.onChange();
  }

  /** practice and bonus rounds: new layout (or the same one again). New layouts take turns between the two tasks,
   *  so players practise both and the dataset gets both. */
  newPractice(sameLayout = false) {
    if (this.phase !== 'practice' && this.phase !== 'extra') return;
    const task = sameLayout ? this.game.task : other(this.game.task);
    this._newRound(this.phase, sameLayout ? this.game.seed : undefined, task);
    this.onChange();
  }

  startScored() {
    if (this.phase !== 'practice') return;
    this.index = 0;
    this._newRound('scored', this.attempt.seeds[0], SCORED_TASKS[0]);
    this.onChange();
  }

  /** After saving: optional bonus rounds that only feed the dataset. */
  startExtra() {
    if (this.phase !== 'finished') return;
    this._newRound('extra', undefined, SCORED_TASKS[this.extraDone % 2]);
    this.onChange();
  }

  stopExtra() {
    if (this.phase !== 'extra') return;
    if (this.game.state === 'running') { this.game.finish('abandoned'); this._saveEpisode(); }
    this.phase = 'finished';
    this.onChange();
  }

  /** Call every frame: records a scored game the moment it ends, and stores finished rounds as episodes. */
  update(fps, cameraFps) {
    if (this.playing && this.game.state === 'running') {
      if (fps) this.stats.fps.push(fps);
      if (cameraFps) this.stats.cameraFps.push(cameraFps);
    }
    if (!this.playing || this.game.state !== 'done') return;
    if (this.phase === 'scored' && this.results.length === this.index) {
      this.results.push({ ...this.game.result, game: this.index + 1, control: this.controlUsed ?? 'keyboard',
                          calibration: this.calibration ?? null });
      this.logs.push(this.game.log);
      this.onChange();
    }
    const fresh = this.savedRound !== this.game.round;
    this._saveEpisode();
    if (this.phase === 'extra' && fresh) { this.extraDone += 1; this.onChange(); }
  }

  get roundRecorded() { return this.phase === 'scored' && this.results.length > this.index; }
  get isLastRound() { return this.index === SCORED_ROUNDS - 1; }

  /** After a scored game: next game, or save everything after the last one. Bonus mode: next bonus round. */
  async next() {
    if (this.phase === 'extra') { if (this.game.state === 'done') this.newPractice(); return; }
    if (!this.roundRecorded) return;
    if (!this.isLastRound) {
      this.index += 1;
      this._newRound('scored', this.attempt.seeds[this.index], SCORED_TASKS[this.index % SCORED_TASKS.length]);
      this.onChange();
      return;
    }
    await this.submit();
  }

  async submit() {
    this.phase = 'submitting';
    this.onChange();
    try {
      await finishAttempt(this.attempt, this.results, this.logs);
      this.phase = 'feedback';                         // optional review before the thank-you screen
    } catch (err) {
      this.error = err.message;
      this.phase = 'error';
      try { localStorage.setItem('arena-unsent-results', JSON.stringify({ attempt: this.attempt, results: this.results })); } catch { /* ignore */ }
    }
    this.onChange();
  }

  /** Optional review: { difficulty 1-5, fun 1-5, comment }. skip = no review. */
  async feedback(review) {
    if (this.phase !== 'feedback') return;
    if (review) {
      try { await submitFeedback(this.attempt, { ...review, control: this.controlUsed ?? 'keyboard' }); this.reviewSaved = true; }
      catch (err) { console.warn('feedback not saved:', err.message); }
    }
    this.phase = 'finished';
    this.onChange();
  }

  get summary() {
    const n = this.results.length || 1;
    const avg = (k) => Math.round(10 * this.results.reduce((s, r) => s + r[k], 0) / n) / 10;
    return { score: avg('score'), accuracy: avg('accuracy_pct'),
             seconds: Math.round(100 * this.results.reduce((s, r) => s + r.seconds, 0)) / 100 };
  }

  // ---------------------------------------------- episodes (training data)
  _newRound(kind, seed, task = 'sort') {
    // a practice / bonus round that was left half-way still teaches something: keep it (if long enough)
    if (this.game.state === 'running') { this.game.finish('abandoned'); this._saveEpisode(); }
    this.phase = kind;
    this.kind = kind;
    this.stats = { fps: [], cameraFps: [] };
    this.game.newRound(seed, task);
  }

  _saveEpisode() {
    const g = this.game;
    if (!this.attempt || !g.result || this.savedRound === g.round || !this.kind) return;
    this.savedRound = g.round;
    if (g.log.length < MIN_EPISODE_TICKS && g.result.finished_by !== 'complete') return;
    const mean = (a) => (a.length ? Math.round(a.reduce((s, v) => s + v, 0) / a.length) : null);
    const episode = {
      p_kind: this.kind, p_version: DATA_VERSION, p_seed: g.seed, p_control: this.controlUsed ?? 'keyboard', p_task: g.task,
      p_result: { ...g.result }, p_log: g.log, p_states: g.states,
      p_meta: { calibration: this.calibration ?? null, fps: mean(this.stats.fps), camera_fps: mean(this.stats.cameraFps),
                screen: typeof screen !== 'undefined' ? `${screen.width}x${screen.height}` : null,
                browser: browserName(), state_layout: 'tick, qpos[30], qvel[27], qdes[7]' },
    };
    addEpisode(this.attempt, episode).then((ok) => { if (ok) { this.episodesSaved += 1; this.onChange(); } });
  }
}

/** Browser engine + version (exact replay is guaranteed on the same JavaScript engine). */
function browserName() {
  if (typeof navigator === 'undefined') return null;
  const b = navigator.userAgentData?.brands?.find((x) => !/Not.A.Brand|Chromium/.test(x.brand));
  if (b) return `${b.brand} ${b.version}`;
  const m = navigator.userAgent.match(/(Firefox|Edg|Chrome|Version)\/(\d+)/);
  return m ? `${m[1] === 'Version' ? 'Safari' : m[1]} ${m[2]}` : navigator.userAgent.slice(0, 60);
}
