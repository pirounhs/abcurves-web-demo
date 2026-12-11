// Countdown and playable time have separate clocks. A paused countdown never
// becomes bonus play time, and a late first frame does not consume play time.
export class RunClock {
  constructor(now, durationMs, countdownMs = 3000) {
    this.durationMs = durationMs;
    this.phase = 'countdown';
    this.countdownEndsAt = now + countdownMs;
    this.countdownRemainingMs = countdownMs;
    this.accumulatedMs = 0;
    this.runningSince = null;
    this.pausedAt = null;
    this.resumePhase = null;
  }

  startIfReady(now) {
    if (this.phase !== 'countdown' || now < this.countdownEndsAt) return false;
    this.phase = 'running';
    this.runningSince = now;
    return true;
  }

  elapsedMs(now) {
    const current = this.phase === 'running' ? Math.max(0, now - this.runningSince) : 0;
    return Math.min(this.durationMs, this.accumulatedMs + current);
  }

  remainingMs(now) { return Math.max(0, this.durationMs - this.elapsedMs(now)); }
  expired(now) { return this.phase === 'running' && this.remainingMs(now) === 0; }
  countdownSeconds(now) { return Math.max(1, Math.ceil((this.countdownEndsAt - now) / 1000)); }

  pause(now) {
    if (this.phase !== 'running' && this.phase !== 'countdown') return false;
    this.resumePhase = this.phase;
    if (this.phase === 'countdown') this.countdownRemainingMs = Math.max(0, this.countdownEndsAt - now);
    this.accumulatedMs = this.elapsedMs(now);
    this.runningSince = null;
    this.pausedAt = now;
    this.phase = 'paused';
    return true;
  }

  resume(now) {
    if (this.phase !== 'paused') return false;
    this.phase = this.resumePhase;
    if (this.phase === 'countdown') this.countdownEndsAt = now + this.countdownRemainingMs;
    else this.runningSince = now;
    this.pausedAt = null;
    return true;
  }

  finish(now) {
    this.accumulatedMs = this.elapsedMs(now);
    this.runningSince = null;
    this.phase = 'ended';
    return this.accumulatedMs;
  }
}
