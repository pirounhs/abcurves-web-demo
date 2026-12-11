// The only numerical bridge: common angular counts, Y positive upward.
const COMMON_RAD = 0.0003509487083280618;
class NativeEngine {
  constructor(runtime) { this.runtime = runtime; }
  check(ok) {
    if (!ok) throw new Error(this.runtime.UTF8ToString(this.runtime._abc_error()));
    return ok;
  }
  load(ms, bytes, manifest) {
    const m = this.runtime;
    const p = m._malloc(bytes.length);
    const n = m.lengthBytesUTF8(manifest) + 1;
    const q = m._malloc(n);
    try {
      m.HEAPU8.set(bytes, p);
      m.stringToUTF8(manifest, q, n);
      this.check(m._abc_load(ms, p, bytes.length, q));
    } finally { m._free(p); m._free(q); }
  }
  /** `prefix` is a flat Float64Array of 160 [dx, dy] pairs (oldest first), or null. */
  start(ms, seed, prefix = null) {
    const m = this.runtime;
    const p = m._malloc(160 * 16);
    try {
      const view = m.HEAPF64.subarray(p / 8, p / 8 + 320);
      view.fill(0);
      const usable = prefix && prefix.length === 320;
      if (usable) view.set(prefix);
      this.check(m._abc_start(ms, seed >>> 0, p, usable ? 160 : 0));
    } finally { m._free(p); }
  }
  target(x, y, available = true) { this.check(this.runtime._abc_target(x, y, available ? 1 : 0)); }
  /** Advance one millisecond. Returns the heap offset (in doubles) of 8 values:
      dx, dy, x, y, head, mode, decisions, time. No view is allocated per sample. */
  sample() { return this.check(this.runtime._abc_sample()) / 8; }
  get heap() { return this.runtime.HEAPF64; }
  stop() { this.runtime._abc_stop(); }
  continueFromHold() {
    const result = this.runtime._abc_continue();
    if (result < 0) this.check(0);
    return result === 1;
  }
}

// Causal transport around the real Continuous Planner. Every emitted delta and
// position comes directly from the native engine: no target servo, artificial
// noise, velocity feed-forward, extrapolation or correction of output.
//
// Scheduling. Samples are generated just in time, `lead` ms ahead of the wall
// clock, because the planner reads each target observation at the millisecond
// it was received: generating further ahead would stamp observations late and
// make tracking trail. `lead` only has to cover timer jitter and the hop to
// the page, and it adapts upward on machines where the stream underruns.
const SOFT_RECOVERY = Object.freeze({ holdMs: 240, cooldownMs: 480, maxRadius: 2.5, freshMs: 120 });
const MAX_CATCH_UP_MS = 600;   // a longer gap is a suspended page, not a slow frame
const MAX_PENDING = 96;
const PUMP_MS = 3;

class ContinuousController {
  constructor(engine, options) {
    this.engine = engine;
    this.time = 0;
    this.x = this.y = this.speed = 0;
    this.head = -1; this.mode = 2; this.decisions = 0;
    this.pending = [];
    this.lastCapture = -Infinity;
    this.lastSequence = -1;
    this.accepted = this.rejected = this.applied = 0;
    this.maxDeliveryDelayMs = 0;
    this.lastObservation = null;
    this.interval = options.interval;
    this.softRecovery = options.softRecovery !== false;
    this.entered = false;
    this.moved = false;
    this.quietMs = 0;
    this.recoveries = 0;
    this.lastRecoveryAt = -Infinity;
    engine.start(options.interval, options.seed, options.prefix);
  }

  /** Queue one target observation; it is applied at the first sample at or after its receipt. */
  observe(o, receiptMs) {
    const capture = Math.max(0, o.captureMs ?? 0);
    const sequence = o.sequence ?? this.lastSequence + 1;
    if (!Number.isFinite(o.x) || !Number.isFinite(o.y) || !Number.isFinite(capture)
        || capture < this.lastCapture || sequence <= this.lastSequence) { this.rejected++; return false; }
    const at = Math.max(this.time, Math.ceil(Math.max(receiptMs, capture)));
    this.maxDeliveryDelayMs = Math.max(this.maxDeliveryDelayMs, at - capture);
    if (this.pending.length >= MAX_PENDING) this.pending.shift();
    this.pending.push({ x: o.x, y: o.y, radius: o.radius > 0 ? o.radius : 0, inside: o.inside === true, at, capture });
    this.lastCapture = capture; this.lastSequence = sequence;
    this.accepted++;
    return true;
  }

  /** Generate every sample in [time, end). */
  generate(end) {
    const start = this.time;
    const count = Math.max(0, end - start);
    const data = new Float64Array(count * 4);
    const engine = this.engine;
    for (let i = 0; i < count; i++) {
      while (this.pending.length && this.pending[0].at <= this.time) {
        const o = this.pending.shift();
        engine.target(o.x, o.y);
        this.lastObservation = o;
        if (o.inside) this.entered = true;
        this.applied++;
      }
      this.maybeContinue();
      const p = engine.sample();
      const heap = engine.heap;
      const dx = heap[p], dy = heap[p + 1];
      this.x = heap[p + 2]; this.y = heap[p + 3];
      this.head = heap[p + 4]; this.mode = heap[p + 5]; this.decisions = heap[p + 6];
      const k = i * 4;
      data[k] = dx; data[k + 1] = dy; data[k + 2] = this.x; data[k + 3] = this.y;
      this.speed = Math.hypot(dx, dy);
      if (this.speed > 1e-9) this.moved = true;
      this.quietMs = this.moved && this.mode === 2 && this.speed <= 1e-9 ? this.quietMs + 1 : 0;
      this.time++;
    }
    return { start, data, head: this.head, mode: this.mode, decisions: this.decisions };
  }

  // A learned hold that settles just outside the ball is asked, once the hold
  // has clearly lasted, to resume from its own history. It never edits the
  // target or synthesises a displacement. With targets presented at the scale
  // the planner was trained on this almost never fires; it is a safety net.
  maybeContinue() {
    if (!this.softRecovery || !this.moved || this.mode !== 2
        || this.quietMs < SOFT_RECOVERY.holdMs || this.time % this.interval !== 0
        || this.time - this.lastRecoveryAt < SOFT_RECOVERY.cooldownMs) return;
    const o = this.lastObservation;
    if (!o || o.radius <= 0 || this.time - o.at > SOFT_RECOVERY.freshMs) return;
    const distance = Math.hypot(this.x - o.x, this.y - o.y);
    if (distance <= o.radius || distance > o.radius * SOFT_RECOVERY.maxRadius) return;
    if (this.engine.continueFromHold()) {
      this.recoveries++;
      this.lastRecoveryAt = this.time;
      this.quietMs = 0;
    }
  }
}

// Bundled with the actual WASM runtime and model bytes into a classic Blob worker.
let engine;
let active = null;
let timer = null;
function sessionClock(clock) {
  if (!clock || ![clock.timeOrigin, clock.startedAtMs].every(Number.isFinite))
    throw new Error('Invalid planner session clock');
  // Subtract origins once, before combining small durations. Adding a
  // millisecond timestamp to an epoch-sized double discards useful precision.
  const offset = performance.timeOrigin - clock.timeOrigin - clock.startedAtMs;
  if (!Number.isFinite(offset)) throw new Error('Invalid planner session clock offset');
  return () => performance.now() + offset;
}
function stop() {
  clearTimeout(timer); timer = null; active = null;
  engine?.stop();
}
function pump() {
  clearTimeout(timer); timer = null;
  if (!active) return;
  const { id, controller, lead } = active;
  const elapsed = active.elapsed();
  // A suspended page must not come back with a burst of stale motion; an
  // ordinary slow frame simply catches up, exactly as it would have played.
  if (elapsed - controller.time > MAX_CATCH_UP_MS) {
    stop(); postMessage({ type: 'fault', id, error: 'Timing interrupted · move again to engage' }); return;
  }
  try {
    const due = Math.floor(elapsed + lead);
    if (controller.time < due) {
      const started = performance.now();
      // How far behind the wall clock the stream had fallen before this pump.
      const late = Math.max(0, elapsed - controller.time);
      const chunk = controller.generate(due);
      active.maxLateMs = Math.max(active.maxLateMs, late);
      chunk.type = 'chunk'; chunk.id = id;
      chunk.computeMs = performance.now() - started;
      chunk.lateMs = late;
      chunk.stats = { accepted: controller.accepted, applied: controller.applied, rejected: controller.rejected,
        maxDeliveryDelayMs: controller.maxDeliveryDelayMs, recoveries: controller.recoveries, maxLateMs: active.maxLateMs };
      postMessage(chunk, [chunk.data.buffer]);
    }
    timer = setTimeout(pump, PUMP_MS);
  } catch (e) { stop(); postMessage({ type: 'fault', id, error: e.message || String(e) }); }
}
function decode(base64) {
  const text = atob(base64);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}
self.onmessage = async ({ data: m }) => {
  try {
    if (m.type === 'init') {
      const runtime = await createABCurves();
      engine = new NativeEngine(runtime);
      for (const ms of [32, 16, 8]) {
        const model = MODEL_PACK[ms];
        engine.load(ms, decode(model.binary), JSON.stringify(model.manifest));
        model.binary = null; // the engine owns its copy now
      }
      // Prewarm every model off the input/rendering thread.
      for (const ms of [32, 16, 8]) { engine.start(ms, 7); engine.target(50, 10); for (let i = 0; i < 2 * ms; i++) engine.sample(); }
      engine.stop();
      postMessage({ type: 'ready', model_seed: 7, prefix_len: 160, intervals: [32, 16, 8] });
    } else if (m.type === 'start') {
      stop();
      const elapsed = sessionClock(m.clock);
      const controller = new ContinuousController(engine, m.options);
      // The target in the start request was already known at handoff.
      controller.observe({ ...m.observation, captureMs: 0 }, 0);
      const lead = Math.min(48, Math.max(4, Number(m.options.lead) || 10));
      active = { id: m.id, controller, elapsed, lead, maxLateMs: 0 };
      pump();
    } else if (m.type === 'observe' && active?.id === m.id) {
      active.controller.observe(m.observation, active.elapsed());
      // Every frame's observation also drives the stream forward, so it keeps
      // up with the display even when this worker's timers are being throttled.
      pump();
    } else if (m.type === 'stop') { stop(); }
  } catch (e) {
    stop(); postMessage({ type: m.type === 'init' ? 'error' : 'fault', id: m.id, error: e.message || String(e) });
  }
};
