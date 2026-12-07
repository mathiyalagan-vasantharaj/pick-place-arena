// The assessment flow: register -> practice (not scored) -> scored games -> results saved -> thank you.

import { finishAttempt, startAttempt } from './backend.js';
import { SCORED_ROUNDS } from './config.js';

export class Session {
  constructor(game, onChange) {
    this.game = game;
    this.onChange = onChange;           // called whenever the phase changes, so the page can update
    this.phase = 'register';            // register | practice | scored | submitting | finished | error
    this.attempt = null;
    this.index = 0;                     // which scored game (0-based)
    this.results = [];
    this.logs = [];
    this.error = '';
  }

  get playing() { return this.phase === 'practice' || this.phase === 'scored'; }
  get label() {
    if (this.phase === 'practice') return 'Practice round · not scored';
    if (this.phase === 'scored') return `Game ${this.index + 1} of ${SCORED_ROUNDS} · scored`;
    return '';
  }

  async register(player) {
    this.player = player;
    this.attempt = await startAttempt(player);          // throws with a readable message (e.g. email used)
    this.phase = 'practice';
    this.game.newRound();
    this.onChange();
  }

  /** practice only */
  newPractice(sameLayout = false) { if (this.phase === 'practice') { this.game.newRound(sameLayout ? this.game.seed : undefined); this.onChange(); } }

  startScored() {
    if (this.phase !== 'practice') return;
    this.phase = 'scored';
    this.index = 0;
    this.game.newRound(this.attempt.seeds[0]);
    this.onChange();
  }

  /** Call every frame: records a scored game the moment it ends. */
  update() {
    if (this.phase !== 'scored' || this.game.state !== 'done') return;
    if (this.results.length === this.index) {
      this.results.push({ ...this.game.result, game: this.index + 1 });
      this.logs.push(this.game.log);
      this.onChange();
    }
  }

  get roundRecorded() { return this.phase === 'scored' && this.results.length > this.index; }
  get isLastRound() { return this.index === SCORED_ROUNDS - 1; }

  /** After a scored game: next game, or save everything after the last one. */
  async next() {
    if (!this.roundRecorded) return;
    if (!this.isLastRound) {
      this.index += 1;
      this.game.newRound(this.attempt.seeds[this.index]);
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
      this.phase = 'finished';
    } catch (err) {
      this.error = err.message;
      this.phase = 'error';
      try { localStorage.setItem('arena-unsent-results', JSON.stringify({ attempt: this.attempt, results: this.results })); } catch { /* ignore */ }
    }
    this.onChange();
  }

  get summary() {
    const n = this.results.length || 1;
    const avg = (k) => Math.round(10 * this.results.reduce((s, r) => s + r[k], 0) / n) / 10;
    return { score: avg('score'), accuracy: avg('accuracy_pct'),
             seconds: Math.round(100 * this.results.reduce((s, r) => s + r.seconds, 0)) / 100 };
  }
}
