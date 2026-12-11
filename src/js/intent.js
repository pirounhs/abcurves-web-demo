// Which target is the hand going for, and when does the planner take over?
//
// This replaces the one-shot onset/B pair of the static trainer with a tracker
// that never dead-ends. The takeover rule itself is unchanged: the planner
// takes over once the hand has covered `cut` of the way from where the
// movement began (A) to the target's edge. What is new is everything around it:
//
//   * it runs continuously, so a movement that began before the target
//     appeared, or right after the previous click, is still measured from its
//     real start;
//   * with several targets alive it keeps choosing until the takeover, from
//     the whole movement since A rather than from its first few milliseconds;
//   * a rejected or stalled approach re-arms instead of leaving the target
//     without assist until it times out.
//
// Nothing in here allocates per millisecond.

const WINDOW = 12;          // ms of displacement behind one speed reading
const HISTORY = 64;         // ms of bins kept for back-dating A
const BACKDATE = 26;        // onset is confirmed this many ms after the hand started
const BRAKE_SPAN = 24;      // ms per speed reading when judging deceleration (3 packets at 125 Hz)
const DEG = Math.PI / 180;

export const DEFAULT_INTENT = {
  speedFloor: 0.35,           // counts/ms, sustained, that count as a deliberate movement
  sustainMs: 12,
  minObservedMs: 24,          // of A -> B the planner must be able to continue
  cutShort: 0.90,
  cutLong: 0.92,
  rampCounts: [150, 400],     // A -> edge distance over which the cut ramps short -> long
  maxAbMs: 1500,
  restMs: 110,                // the hand stopped: the next movement gets a new A
  regression: 0.18,           // the hand turned back by this share of the distance
  minAlignSingle: 0.15,       // cosine; with one target, almost any approach counts
  minAlignMulti: 0.5,         // cosine; with several, the movement must point at one
  hysteresis: 3 * DEG,
  stopRadii: 2,               // several targets: the hand must be braking to within this many radii
};

export class IntentTracker {
  constructor(config = {}) {
    this.config = { ...DEFAULT_INTENT, ...config };
    this.hx = new Float32Array(HISTORY);
    this.hy = new Float32Array(HISTORY);
    this.rel = [0, 0];
    this.event = { target: null, progressEdge: 0, progressCenter: 0, tMs: 0, cut: 0, distanceCounts: 0, radiusCounts: 0 };
    this.reset();
  }

  /** Forget the movement in progress. `keepHand` keeps the speed window, so a
      hand that is already moving is recognised again without a 12 ms gap. */
  reset(keepHand = false) {
    if (!keepHand) {
      this.hx.fill(0); this.hy.fill(0);
      this.cursor = 0; this.sumX = 0; this.sumY = 0; this.run = 0;
    }
    this.moving = false;
    this.netX = 0; this.netY = 0; this.tMs = 0;
    this.peak = 0; this.quiet = 0;
    this.candidate = null;
    this.maxProgress = 0;
    this.speed = keepHand ? this.speed : 0;
    this.justStarted = false;
  }

  /** The hand is known to be mid-movement (a break-away): measure a new approach from here. */
  primeMoving() {
    this.reset();
    this.moving = true;
    this.run = this.config.sustainMs;
  }

  /** Restart the measurement from the present position (the hand reversed). */
  rebase() {
    this.netX = 0; this.netY = 0; this.tMs = 0; this.peak = this.speed; this.maxProgress = 0;
  }

  /**
   * Feed one applied 1 ms human bin. Returns a takeover event (owned by the
   * tracker, valid until the next call) or null.
   */
  push(dx, dy, targets, camera) {
    const cfg = this.config;
    // Rolling displacement window: robust to 125-500 Hz mice, whose 1 ms bins
    // are mostly silent between packets.
    const at = this.cursor % HISTORY;
    const old = (this.cursor + HISTORY - WINDOW) % HISTORY;
    this.sumX += dx - this.hx[old];
    this.sumY += dy - this.hy[old];
    this.hx[at] = dx; this.hy[at] = dy;
    this.cursor += 1;
    const speed = Math.hypot(this.sumX, this.sumY) / WINDOW;
    this.speed = speed;
    this.justStarted = false;

    if (!this.moving) {
      this.run = speed > cfg.speedFloor ? this.run + 1 : 0;
      if (this.run < cfg.sustainMs) return null;
      // A: back-date to where the hand actually started.
      this.moving = true;
      this.justStarted = true;
      const back = Math.min(BACKDATE, this.cursor);
      let nx = 0;
      let ny = 0;
      for (let k = 1; k <= back; k += 1) {
        const i = (this.cursor - k + HISTORY * 2) % HISTORY;
        nx += this.hx[i]; ny += this.hy[i];
      }
      this.netX = nx; this.netY = ny; this.tMs = back;
      this.peak = speed; this.quiet = 0; this.maxProgress = 0; this.candidate = null;
    } else {
      this.netX += dx; this.netY += dy; this.tMs += 1;
      if (speed > this.peak) this.peak = speed;
      this.quiet = speed < cfg.speedFloor * 0.5 ? this.quiet + 1 : 0;
      if (this.quiet >= cfg.restMs || this.tMs > cfg.maxAbMs) { this.reset(); return null; }
    }

    const netLength = Math.hypot(this.netX, this.netY);
    if (netLength < 1e-6 || targets.length === 0) { this.candidate = null; return null; }

    // Score every live target by how well the whole movement since A points at it.
    const multi = targets.length > 1;
    const minAlign = multi ? cfg.minAlignMulti : cfg.minAlignSingle;
    const rel = this.rel;
    let best = null;
    let bestCos = -2;
    let bestDist = Infinity;
    let currentCos = -2;
    for (let i = 0; i < targets.length; i += 1) {
      const target = targets[i];
      camera.targetRelCounts(target.position, rel);
      const ax = rel[0] + this.netX;        // A -> target, for where the target is now
      const ay = rel[1] + this.netY;
      const dist = Math.hypot(ax, ay);
      if (dist < 1e-6) continue;
      const along = (this.netX * ax + this.netY * ay) / dist;
      const radius = camera.angularRadiusCounts(target.position, target.radius);
      if (along > dist + radius) continue;  // already flown past its far edge
      const cos = along / netLength;
      if (cos < minAlign) continue;
      if (target === this.candidate) currentCos = cos;
      if (cos > bestCos + 1e-7 || (Math.abs(cos - bestCos) <= 1e-7 && dist < bestDist)) {
        best = target; bestCos = cos; bestDist = dist;
      }
    }
    if (!best) { this.candidate = null; this.maxProgress = 0; return null; }
    if (this.candidate && this.candidate !== best && currentCos > -2
        && Math.acos(Math.min(1, currentCos)) <= Math.acos(Math.min(1, bestCos)) + cfg.hysteresis) {
      best = this.candidate; bestCos = currentCos;
    }
    if (best !== this.candidate) { this.candidate = best; this.maxProgress = 0; }

    // Progress toward the candidate, measured exactly as the released seam does.
    camera.targetRelCounts(best.position, rel);
    const ax = rel[0] + this.netX;
    const ay = rel[1] + this.netY;
    const dist = Math.hypot(ax, ay);
    const radius = camera.angularRadiusCounts(best.position, best.radius);
    const along = (this.netX * ax + this.netY * ay) / dist;
    const edge = Math.max(dist - radius, 1e-9);
    const progressCenter = along / dist;
    const progressEdge = along / edge;
    if (progressCenter > this.maxProgress) this.maxProgress = progressCenter;
    else if (this.maxProgress - progressCenter > cfg.regression) { this.rebase(); return null; }

    const [rampLo, rampHi] = cfg.rampCounts;
    const span = rampHi - rampLo;
    const ramp = span > 0 ? Math.min(Math.max((edge - rampLo) / span, 0), 1) : (edge >= rampHi ? 1 : 0);
    const cut = cfg.cutShort + (Math.max(cfg.cutShort, cfg.cutLong) - cfg.cutShort) * ramp;
    if (progressEdge < cut || this.tMs < cfg.minObservedMs) return null;

    // With several targets alive, crossing a target's cut is not yet a choice:
    // a long flick passes nearer targets on its way, and a flick that starts
    // beside one moves "toward" it for a few milliseconds. What separates them
    // is braking. Take over only when the hand, at its present deceleration,
    // would come to rest at this target rather than well beyond it.
    if (multi) {
      let recent = 0;
      let earlier = 0;
      for (let k = 1; k <= BRAKE_SPAN; k += 1) {
        const i = (this.cursor - k + HISTORY * 2) % HISTORY;
        const j = (this.cursor - k - BRAKE_SPAN + HISTORY * 2) % HISTORY;
        recent += Math.hypot(this.hx[i], this.hy[i]);
        earlier += Math.hypot(this.hx[j], this.hy[j]);
      }
      const vNow = recent / BRAKE_SPAN;
      const decel = (earlier - recent) / (BRAKE_SPAN * BRAKE_SPAN);
      if (decel <= 0) return null;
      const stopping = (vNow * vNow) / (2 * decel);
      if (stopping > Math.max(0, dist - along) + cfg.stopRadii * radius) return null;
    }

    const event = this.event;
    event.target = best;
    event.progressEdge = progressEdge;
    event.progressCenter = progressCenter;
    event.tMs = this.tMs;
    event.cut = cut;
    event.distanceCounts = dist;
    event.radiusCounts = radius;
    return event;
  }
}

/**
 * Watches the mouse while the planner is driving. The hand is expected to
 * finish its own flick; once it has rested, a new deliberate movement means
 * the player wants the crosshair back.
 */
export class BreakawayWatch {
  constructor(flickSpeed = 2, restSpeed = 0.12, sustainMs = 20, restMs = 60) {
    this.flickSpeed = flickSpeed;   // counts/ms that only a deliberate flick reaches
    this.restSpeed = restSpeed;     // counts/ms below which the hand counts as settled
    this.sustainMs = sustainMs;
    this.restMs = restMs;
    this.hx = new Float32Array(WINDOW);
    this.hy = new Float32Array(WINDOW);
    this.reset();
  }

  reset() {
    this.hx.fill(0); this.hy.fill(0);
    this.cursor = 0; this.sumX = 0; this.sumY = 0;
    this.rested = false; this.still = 0; this.fast = 0;
    // Counts the hand has moved since it last rested. They are handed back to
    // the camera on a take-over, so none of the new flick is swallowed.
    this.pendX = 0; this.pendY = 0;
  }

  /** Feed one ignored 1 ms human bin; true when the player has taken over. */
  push(dx, dy) {
    const at = this.cursor % WINDOW;
    this.sumX += dx - this.hx[at];
    this.sumY += dy - this.hy[at];
    this.hx[at] = dx; this.hy[at] = dy;
    this.cursor += 1;
    const speed = Math.hypot(this.sumX, this.sumY) / WINDOW;
    this.still = speed < this.restSpeed ? this.still + 1 : 0;
    if (!this.rested) {
      if (this.still >= this.restMs) this.rested = true;
      return false;
    }
    if (this.still >= 40) { this.pendX = 0; this.pendY = 0; }
    else { this.pendX += dx; this.pendY += dy; }
    this.fast = speed >= this.flickSpeed ? this.fast + 1 : 0;
    return this.fast >= this.sustainMs;
  }
}
