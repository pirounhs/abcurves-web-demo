// The page side of the planner worker: one message link and one playback queue.

const DEFAULT_LEAD_MS = 10;
const MAX_LEAD_MS = 28;

export class ContinuousLink {
  constructor({ onStatus }) {
    this.onStatus = onStatus;
    this.ready = false;
    this.id = 0;
    this.seamContract = null;
    // How far ahead of the wall clock the worker generates. It only grows, and
    // only on machines whose timers or frames actually let the stream run dry.
    this.lead = DEFAULT_LEAD_MS;
    this.clock = null;
  }
  connect() {
    this.onStatus({ state: 'connecting' });
    if (globalThis.__ABC_PLANNER_MISSING__) {
      this.onStatus({ state: 'error', error: 'planner files missing: keep planner.*.js next to index.html' });
      return;
    }
    try {
      this.worker = new Worker(globalThis.__ABC_CONTINUOUS_WORKER_URL__);
      this.worker.onmessage = ({ data: m }) => {
        if (m.type === 'ready') { this.ready = true; this.onStatus({ state: 'ready', info: m }); }
        else if (m.type === 'error') { this.fail(m.error); }
        else if (m.id === this.id && m.type === 'chunk') this.onChunk?.(m);
        else if (m.id === this.id && m.type === 'fault') this.onFault?.(m.error);
      };
      this.worker.onerror = (e) => this.fail(e.message || 'The planner worker could not start.');
      this.worker.postMessage({ type: 'init' });
    } catch (e) { this.fail(e.message); }
  }
  fail(error) {
    this.ready = false; this.worker?.terminate();
    this.onFault?.(error); this.onStatus({ state: 'error', error });
  }
  /** `options.prefix` is a flat Float64Array(320) or null; it is copied, not transferred. */
  start(options, observation, clock, onChunk, onFault) {
    if (!this.ready) throw new Error('Planner is not ready');
    this.id++; this.onChunk = onChunk; this.onFault = onFault;
    this.clock = clock;
    this.worker.postMessage({ type: 'start', id: this.id, options: { ...options, lead: this.lead }, observation, clock });
  }
  observe(observation) {
    if (!this.clock) return;
    this.worker?.postMessage({ type: 'observe', id: this.id, observation });
  }
  stop() {
    if (!this.clock && !this.onChunk) return; // nothing running: do not wake the worker
    this.id++; this.onChunk = this.onFault = null; this.clock = null;
    this.worker?.postMessage({ type: 'stop' });
  }
  /**
   * Feed back how one engagement went. The stream running dry more than once
   * buys the next engagement more slack; a long clean spell gives it back, so
   * one unlucky hitch does not cost latency for the rest of the session.
   */
  noteHealth(underruns) {
    if (underruns >= 2) {
      this.lead = Math.min(MAX_LEAD_MS, this.lead + 4);
      this.clean = 0;
    } else if (underruns === 0) {
      this.clean = (this.clean ?? 0) + 1;
      if (this.clean >= 10 && this.lead > DEFAULT_LEAD_MS) { this.lead -= 2; this.clean = 0; }
    }
  }
}

// A bounded ring of absolute 1 ms planner positions. Linear interpolation at
// render time avoids quantising 144/240 Hz frames onto a 1 kHz grid; there is
// no frame-rate-dependent filter and no extra smoothing delay. Nothing here
// allocates while a run is being played.
const RING = 2048; // samples; the display never trails the stream by this much

export class ContinuousPlayback {
  constructor(startedAtMs) {
    this.startedAtMs = startedAtMs;
    this.ring = new Float64Array(RING * 4);
    this.synced = false;  // the camera has joined the stream (see main.js stepPlayback)
    this.applied = 0;     // samples fully applied to the camera
    this.generated = 0;   // samples received from the worker
    this.x = 0; this.y = 0;           // position the camera currently reflects
    this.closedX = 0; this.closedY = 0; // position at the last fully applied sample
    this.head = -1; this.mode = 2; this.decisions = 0;
    this.maxComputeMs = 0; this.maxLateMs = 0; this.underruns = 0;
    this.stats = null;
    this.firstChunkAt = 0;
  }
  append(chunk) {
    if (chunk.start !== this.generated) throw new Error('Discontinuous planner stream');
    const data = chunk.data;
    const count = data.length >> 2;
    if (this.generated + count - this.applied > RING) throw new Error('Planner stream overflow');
    for (let i = 0; i < count; i++) {
      const to = ((this.generated + i) % RING) * 4;
      const from = i * 4;
      this.ring[to] = data[from]; this.ring[to + 1] = data[from + 1];
      this.ring[to + 2] = data[from + 2]; this.ring[to + 3] = data[from + 3];
    }
    this.generated += count;
    this.head = chunk.head; this.mode = chunk.mode; this.decisions = chunk.decisions;
    this.stats = chunk.stats ?? this.stats;
    if (chunk.computeMs > this.maxComputeMs) this.maxComputeMs = chunk.computeMs;
    if (chunk.lateMs > this.maxLateMs) this.maxLateMs = chunk.lateMs;
  }
  /** Offset into `ring` of sample `index` (dx, dy, x, y). Valid for applied <= index < generated. */
  offsetOf(index) { return (index % RING) * 4; }
  /** Samples that may be fully applied at wall time `now`. */
  dueAt(now) { return Math.min(this.generated, Math.floor(Math.max(0, now - this.startedAtMs))); }
  /** How far the stream trails the wall clock (0 when it is ahead). */
  lagAt(now) { return Math.max(0, now - this.startedAtMs - this.generated); }
}
