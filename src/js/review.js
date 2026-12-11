// The play log: a compact, replayable record of every run since the page was
// opened, meant to be handed to whoever is tuning the assist. One file answers
// "what happened on that target?": which target the hand went for, which one
// the assist chose, where the planner took over, when it entered or left the
// ball, every shot, every release, and how the machine was keeping up.
//
// Motion is stored as a 250 Hz track (camera pose, error to the focused target,
// who was driving, and the mouse counts the assist ignored); events carry the
// millisecond detail. Nothing is uploaded anywhere: the file is built in the
// page and saved by the browser.

const TRACK_STEP_MS = 4;
const CHUNK = 4096; // track rows per block (16 s)

function base64(bytes) {
  let text = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) text += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  return btoa(text);
}

export class Column {
  constructor(Type) { this.Type = Type; this.blocks = [new Type(CHUNK)]; this.length = 0; }
  push(value) {
    const at = this.length % CHUNK;
    if (at === 0 && this.length > 0) this.blocks.push(new this.Type(CHUNK));
    this.blocks[this.blocks.length - 1][at] = value;
    this.length += 1;
  }
  get(i) { return this.blocks[(i / CHUNK) | 0][i % CHUNK]; }
  encode() {
    const out = new this.Type(this.length);
    for (let i = 0; i < this.blocks.length; i += 1) {
      const n = Math.min(CHUNK, this.length - i * CHUNK);
      if (n > 0) out.set(this.blocks[i].subarray(0, n), i * CHUNK);
    }
    return base64(new Uint8Array(out.buffer));
  }
}

export class RunLog {
  constructor(meta) {
    this.meta = meta;
    this.events = [];
    this.t = new Column(Float32Array);       // ms since run start
    this.yaw = new Column(Float32Array);
    this.pitch = new Column(Float32Array);
    this.relX = new Column(Float32Array);    // counts to the focused target (NaN: none)
    this.relY = new Column(Float32Array);
    this.radius = new Column(Float32Array);  // its radius in counts
    this.driver = new Column(Uint8Array);    // 0 human, 1 planner, 2 planner pending
    this.ignX = new Column(Int16Array);      // mouse counts ignored while the planner drove
    this.ignY = new Column(Int16Array);
    this._nextTrack = 0;
    this._ignX = 0; this._ignY = 0;
    this.frameHist = new Uint32Array(12);    // frame intervals: <5,7,9,12,17,22,34,50,75,120,250,inf ms
    this.frames = 0; this.frameMax = 0;
    this.stalls = [];
    this.summary = null;
    this.attempts = null;
    this.health = { underruns: 0, maxLateMs: 0, maxComputeMs: 0, faults: 0, lead: 0, prefix: {}, breakaways: 0, recoveries: 0 };
  }

  /** One timestamped event: [ms, kind, ...details]. Keep details small and numeric. */
  event(ms, kind, ...details) {
    this.events.push([Math.round(ms * 10) / 10, kind, ...details]);
  }

  ignored(dx, dy) { this._ignX += dx; this._ignY += dy; }

  frame(dtMs, runMs) {
    this.frames += 1;
    if (dtMs > this.frameMax) this.frameMax = dtMs;
    const edges = [5, 7, 9, 12, 17, 22, 34, 50, 75, 120, 250];
    let bucket = edges.length;
    for (let i = 0; i < edges.length; i += 1) if (dtMs < edges[i]) { bucket = i; break; }
    this.frameHist[bucket] += 1;
    if (dtMs >= 100 && this.stalls.length < 200) this.stalls.push([Math.round(runMs), Math.round(dtMs)]);
  }

  /** Sample the track if 4 ms have passed. Called once per frame and per shot. */
  track(runMs, yaw, pitch, relX, relY, radius, driver, force = false) {
    if (!force && runMs < this._nextTrack) return;
    this._nextTrack = runMs + TRACK_STEP_MS;
    this.t.push(runMs); this.yaw.push(yaw); this.pitch.push(pitch);
    this.relX.push(relX); this.relY.push(relY); this.radius.push(radius);
    this.driver.push(driver);
    this.ignX.push(Math.max(-32768, Math.min(32767, Math.round(this._ignX))));
    this.ignY.push(Math.max(-32768, Math.min(32767, Math.round(this._ignY))));
    this._ignX = 0; this._ignY = 0;
  }

  toJSON() {
    return {
      meta: this.meta,
      summary: this.summary,
      attempts: this.attempts,
      health: this.health,
      frames: { count: this.frames, max_ms: Math.round(this.frameMax), histogram_lt_ms: [5, 7, 9, 12, 17, 22, 34, 50, 75, 120, 250, null], histogram: Array.from(this.frameHist), stalls: this.stalls },
      events: this.events,
      track: {
        step_ms: TRACK_STEP_MS, rows: this.t.length, encoding: 'base64 little-endian',
        t_ms_f32: this.t.encode(), yaw_rad_f32: this.yaw.encode(), pitch_rad_f32: this.pitch.encode(),
        focus_rel_x_counts_f32: this.relX.encode(), focus_rel_y_counts_f32: this.relY.encode(),
        focus_radius_counts_f32: this.radius.encode(), driver_u8: this.driver.encode(),
        ignored_dx_i16: this.ignX.encode(), ignored_dy_i16: this.ignY.encode(),
      },
    };
  }
}

export class ReviewLog {
  constructor() {
    this.runs = [];
    this.openedAt = new Date().toISOString();
  }

  begin(meta) {
    const log = new RunLog(meta);
    this.runs.push(log);
    // A long evening of play must not grow without bound.
    if (this.runs.length > 40) this.runs.shift();
    return log;
  }

  get count() { return this.runs.length; }

  environment() {
    const nav = typeof navigator !== 'undefined' ? navigator : {};
    return {
      user_agent: nav.userAgent ?? null,
      cores: nav.hardwareConcurrency ?? null,
      memory_gb: nav.deviceMemory ?? null,
      device_pixel_ratio: typeof devicePixelRatio !== 'undefined' ? devicePixelRatio : null,
      screen: typeof screen !== 'undefined' ? [screen.width, screen.height] : null,
      viewport: typeof innerWidth !== 'undefined' ? [innerWidth, innerHeight] : null,
      cross_origin_isolated: typeof crossOriginIsolated !== 'undefined' ? crossOriginIsolated : null,
    };
  }

  export(build) {
    return {
      schema: 'abcurves_web_trainer.play_log.v1',
      build,
      opened_at: this.openedAt,
      exported_at: new Date().toISOString(),
      environment: this.environment(),
      runs: this.runs.map((run) => run.toJSON()),
    };
  }
}
