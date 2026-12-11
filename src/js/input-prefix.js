// The planner's incoming-movement history, rebuilt from the mouse packets
// themselves rather than from the frame-driven bins.
//
// A browser hands over mouse packets whenever the main thread gets to them. On
// a slow machine a whole burst arrives late, but every packet still carries
// the time the hardware produced it. Placing packets by that time gives the
// same history a fast machine would have seen, so a busy frame can no longer
// make the handoff start "fresh" (from rest) while the hand is plainly moving.
//
// The five-tap kernel is the continuous planner's own prepare_history contract,
// not a fitted speed or noise floor.
export const HISTORY_WEIGHTS = [1 / 9, 2 / 9, 3 / 9, 2 / 9, 1 / 9];
export const PREFIX_BINS = 160;
const SUPPORT = PREFIX_BINS + 4;      // four extra bins feed the trailing kernel
const MAX_PACKET_SPAN_MS = 16;        // a packet never paints more than this
const CAP = 4096;                     // packets kept (≈0.5 s even at 8 kHz)

export class InputPrefix {
  constructor() {
    this.time = new Float64Array(CAP);
    this.index = new Int32Array(CAP);
    this.dx = new Float32Array(CAP);
    this.dy = new Float32Array(CAP);
    this.raw = new Float64Array(SUPPORT * 2);
    this.intervals = new Float32Array(64);
    this.reset();
  }

  reset() { this.count = 0; }

  /** One received packet: hardware time, the 1 ms bin it was applied in, displacement. */
  push(time, index, dx, dy) {
    if (this.count > 0) {
      const last = (this.count - 1) % CAP;
      // Equal-time coalesced records carry no independent timing evidence.
      if (this.time[last] === time && this.index[last] === index) {
        this.dx[last] += dx; this.dy[last] += dy;
        return;
      }
    }
    const at = this.count % CAP;
    this.time[at] = time; this.index[at] = index; this.dx[at] = dx; this.dy[at] = dy;
    this.count += 1;
  }

  /**
   * Fill `out` (Float64Array(320): 160 [dx, dy] pairs, oldest first) with the
   * prepared history of every packet applied before bin `endIndex`, ending at
   * wall time `endTime`. Returns diagnostics for the session log.
   */
  prepare(endIndex, endTime, out, scaleX = 1, scaleY = 1) {
    const raw = this.raw;
    raw.fill(0);
    const begin = endTime - SUPPORT;
    const first = Math.max(0, this.count - CAP);

    // Packets applied before the handoff, newest first, back to the window edge.
    let newest = this.count - 1;
    while (newest >= first && this.index[newest % CAP] >= endIndex) newest -= 1;
    let oldest = newest;
    while (oldest > first && this.time[(oldest - 1) % CAP] > begin - MAX_PACKET_SPAN_MS) oldest -= 1;

    // Delivery cadence: the low quantile of the gaps, so pauses and dropped
    // zero-displacement reports do not masquerade as a slow device.
    let gaps = 0;
    for (let i = Math.max(oldest + 1, newest - 63); i <= newest; i += 1) {
      const gap = this.time[i % CAP] - this.time[(i - 1) % CAP];
      if (gap > 0.05 && gaps < 64) { this.intervals[gaps] = gap; gaps += 1; }
    }
    let cadence = 1;
    if (gaps >= 3) {
      const sorted = this.intervals.subarray(0, gaps).slice().sort();
      cadence = sorted[Math.floor((gaps - 1) * 0.2)];
    }
    const sparse = cadence >= 1.5;

    let packets = 0;
    for (let i = oldest; i <= newest && i >= first; i += 1) {
      const k = i % CAP;
      const t = Math.min(this.time[k], endTime);
      if (t <= begin) continue;
      const dx = this.dx[k];
      const dy = this.dy[k];
      packets += 1;
      if (!sparse) {
        // A 1 kHz stream is already one report per bin.
        const bin = Math.min(SUPPORT - 1, Math.max(0, Math.ceil(t - begin) - 1));
        raw[2 * bin] += dx; raw[2 * bin + 1] += dy;
        continue;
      }
      // A packet is a displacement over an interval, not a 1 ms velocity. Spread
      // it over the interval it actually covers, capped at the usual cadence so
      // a real pause is never painted over.
      const previous = i > first ? this.time[(i - 1) % CAP] : t - cadence;
      const width = Math.max(1, Math.min(cadence, MAX_PACKET_SPAN_MS, t - previous));
      const from = Math.max(begin, t - width);
      const span = t - from;
      if (span <= 0) continue;
      for (let bin = Math.floor(from - begin); bin < SUPPORT && bin < t - begin; bin += 1) {
        const lo = Math.max(from, begin + bin);
        const hi = Math.min(t, begin + bin + 1);
        if (hi <= lo) continue;
        const share = (hi - lo) / span;
        raw[2 * bin] += dx * share; raw[2 * bin + 1] += dy * share;
      }
    }

    let energy = 0;
    for (let i = 0; i < PREFIX_BINS; i += 1) {
      let x = 0;
      let y = 0;
      for (let tap = 0; tap < 5; tap += 1) {
        x += raw[2 * (i + tap)] * HISTORY_WEIGHTS[tap];
        y += raw[2 * (i + tap) + 1] * HISTORY_WEIGHTS[tap];
      }
      out[2 * i] = x * scaleX;
      out[2 * i + 1] = y * scaleY;
      energy += Math.abs(x) + Math.abs(y);
    }

    return {
      mode: energy < 1e-6 ? 'rest' : (sparse ? 'packet-w5' : 'native-w5'),
      observedIntervalMs: gaps >= 3 ? Math.round(cadence * 100) / 100 : null,
      observedHz: gaps >= 3 && cadence > 0 ? Math.round(1000 / cadence) : null,
      packets,
    };
  }
}
