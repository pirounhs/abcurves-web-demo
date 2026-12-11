// Per-attempt metrics and the 1 kHz telemetry log.
//
// One "attempt" runs from a target spawning to it being hit, timing out, or
// being cancelled.  The metrics are chosen so a Human run and an ABCurves run
// over the identical seeded target sequence can be compared directly.

import { mean, percentile } from './math.js';
import { Column } from './review.js';

export const TELEMETRY_HEADER = [
  'run_id', 'event_id', 'bin_ms', 'dx', 'dy', 'applied',
  'source', 'phase', 'yaw_rad', 'pitch_rad',
  'target_id', 'target_rel_x', 'target_rel_y', 'target_radius_counts',
].join(',');

export class Attempt {
  constructor(id, scenario, mode, target, spawnMs, distanceCounts, radiusCounts) {
    this.id = id;
    this.scenario = scenario;
    this.mode = mode;
    this.targetId = target.id;
    this.spawnMs = spawnMs;
    this.distanceCounts = distanceCounts;
    this.radiusCounts = radiusCounts;
    this.measurementScope = 'engagement';

    // Run-relative marks (ms since the run clock started) so a telemetry CSV
    // can be sliced back into A->B prefixes and B->C futures offline.
    this.spawnRunMs = null;
    this.aRunMs = null;
    this.bRunMs = null;
    this.resolveRunMs = null;

    this.onsetMs = null;
    this.bMs = null;
    this.bProgressEdge = null;
    this.bProgressCenter = null;
    this.rejectReason = null;
    this.assistDurationMs = null;
    this.assistLagMs = null;
    this.assistLandingErrorCounts = null;
    this.assistPredictionHorizonMs = null;
    this.assistTargetRelCounts = null;
    this.plannerHead = null;

    this.pathCounts = 0;
    this.humanCounts = 0;
    this.modelCounts = 0;
    this.firstEntryMs = null;
    this.overshoots = 0;
    this.wasInside = false;
    this.resolvedMs = null;
    this.result = null;
    this.hitOffsetCounts = null;
    this.shots = 0;
  }

  /** Fold one closed 1 ms bin that actually moved the camera. */
  noteMovement(elapsedMs, dx, dy, offsetCounts, radiusCounts, source) {
    const length = Math.hypot(dx, dy);
    this.pathCounts += length;
    if (source === 'abcurves') this.modelCounts += length;
    else this.humanCounts += length;
    const inside = offsetCounts <= radiusCounts;
    if (inside && this.firstEntryMs === null) this.firstEntryMs = elapsedMs;
    if (this.wasInside && !inside) this.overshoots += 1;
    this.wasInside = inside;
  }

  get reactionMs() {
    return this.onsetMs === null ? null : this.onsetMs;
  }

  get timeToHitMs() {
    return this.result === 'hit' && this.measurementScope === 'engagement'
      ? this.resolvedMs : null;
  }

  get travelMs() {
    if (this.onsetMs === null || this.resolvedMs === null) return null;
    return this.resolvedMs - this.onsetMs;
  }

  get correctionMs() {
    if (this.firstEntryMs === null || this.resolvedMs === null) return null;
    return Math.max(0, this.resolvedMs - this.firstEntryMs);
  }

  get efficiency() {
    if (!this.distanceCounts) return null;
    return this.pathCounts / this.distanceCounts;
  }

  toJSON() {
    return {
      id: this.id,
      scenario: this.scenario,
      mode: this.mode,
      target_id: this.targetId,
      measurement_scope: this.measurementScope,
      result: this.result,
      spawn_run_ms: round(this.spawnRunMs, 1),
      a_run_ms: round(this.aRunMs, 1),
      b_run_ms: round(this.bRunMs, 1),
      resolve_run_ms: round(this.resolveRunMs, 1),
      distance_counts: round(this.distanceCounts, 2),
      radius_counts: round(this.radiusCounts, 2),
      reaction_ms: this.reactionMs,
      time_to_hit_ms: this.timeToHitMs,
      travel_ms: this.travelMs,
      first_entry_ms: this.firstEntryMs,
      correction_ms: this.correctionMs,
      overshoots: this.overshoots,
      shots: this.shots,
      path_counts: round(this.pathCounts, 2),
      human_counts: round(this.humanCounts, 2),
      model_counts: round(this.modelCounts, 2),
      efficiency: round(this.efficiency, 4),
      hit_offset_counts: round(this.hitOffsetCounts, 2),
      b_fired: this.bMs !== null,
      b_ms: this.bMs,
      b_progress_edge: round(this.bProgressEdge, 4),
      b_progress_center: round(this.bProgressCenter, 4),
      b_reject_reason: this.rejectReason,
      assist_duration_ms: this.assistDurationMs,
      assist_lag_ms: round(this.assistLagMs, 2),
      initial_observation_age_ms: round(this.initialObservationAgeMs, 2),
      assist_landing_error_counts: round(this.assistLandingErrorCounts, 2),
      assist_prediction_horizon_ms: round(this.assistPredictionHorizonMs, 1),
      assist_target_rel_counts: Array.isArray(this.assistTargetRelCounts)
        ? this.assistTargetRelCounts.map((value) => round(value, 2)) : null,
      planner_head: this.plannerHead,
      model_gain: round(this.modelGain, 2),
      planner_diagnostics: this.plannerDiagnostics ?? null,
      input_prefix: this.inputPrefix ?? null,
    };
  }
}

function round(value, digits) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

export class SessionRecorder {
  constructor(options) {
    this.runId = options.runId;
    this.scenarioId = options.scenarioId;
    this.mode = options.mode;
    this.seed = options.seed;
    this.radiansPerCount = options.radiansPerCount;
    this.geometry = options.geometry ?? 'angular';
    this.horizontalFovDeg = options.horizontalFovDeg ?? null;
    this.startedAt = options.startedAt;
    this.durationMs = options.durationMs;
    this.plannedDurationMs = options.durationMs;
    this.endReason = null;
    this.recordTelemetry = options.recordTelemetry ?? true;
    // The seam tuning the run was played under. A DIY comparison is only honest
    // if every exported summary names the handoff parameters that produced it.
    this.assistSeam = options.assistSeam ?? null;
    this.attempts = [];
    // 1 kHz telemetry lives in typed columns: recording it costs a few array
    // writes per millisecond, and text is only produced when a file is exported.
    this.tele = {
      event: new Column(Int32Array), bin: new Column(Float32Array),
      dx: new Column(Float32Array), dy: new Column(Float32Array),
      flags: new Column(Uint8Array), // bit0 applied, bit1 source=abcurves, bits2-3 phase
      yaw: new Column(Float32Array), pitch: new Column(Float32Array),
      target: new Column(Int32Array),
      relX: new Column(Float32Array), relY: new Column(Float32Array), radius: new Column(Float32Array),
    };
    this.hitTimes = [];
    this.score = 0;
    this.shots = 0;
    this.hits = 0;
  }

  openAttempt(scenario, target, spawnMs, distanceCounts, radiusCounts) {
    const attempt = new Attempt(
      this.attempts.length + 1,
      scenario,
      this.mode,
      target,
      spawnMs,
      distanceCounts,
      radiusCounts,
    );
    this.attempts.push(attempt);
    return attempt;
  }

  // A click can hit a different Gridshot target, or arrive before the next
  // frame opens an engagement. Record the known hit without inventing an
  // approach, a zero-ms time to hit, or another target's onset/B history.
  openHitOnlyAttempt(scenario, target, now, radiusCounts) {
    const attempt = this.openAttempt(scenario, target, now, null, radiusCounts);
    attempt.measurementScope = 'hit-only';
    attempt.pathCounts = null;
    attempt.humanCounts = null;
    attempt.modelCounts = null;
    attempt.overshoots = null;
    return attempt;
  }

  /**
   * One closed 1 ms bin. `phase`: 0 prearm, 1 armed, 2 tracking. `relX`/`relY`/
   * `radius` are NaN and `targetId` 0 when no target is in focus.
   */
  logBin(eventId, binMs, dx, dy, applied, abcurves, phase, yaw, pitch, targetId, relX, relY, radius) {
    if (!this.recordTelemetry) return;
    const t = this.tele;
    t.event.push(eventId); t.bin.push(binMs); t.dx.push(dx); t.dy.push(dy);
    t.flags.push((applied ? 1 : 0) | (abcurves ? 2 : 0) | (phase << 2));
    t.yaw.push(yaw); t.pitch.push(pitch); t.target.push(targetId);
    t.relX.push(relX); t.relY.push(relY); t.radius.push(radius);
  }

  get telemetryRows() { return this.tele.bin.length; }

  toCsv() {
    const t = this.tele;
    const phases = ['prearm', 'armed', 'tracking'];
    const num = (value, digits) => (Number.isFinite(value) ? value.toFixed(digits) : '');
    const parts = [TELEMETRY_HEADER, '\n'];
    for (let i = 0; i < t.bin.length; i += 1) {
      const flags = t.flags.get(i);
      const dx = t.dx.get(i);
      const dy = t.dy.get(i);
      parts.push(
        this.runId, ',', t.event.get(i), ',', Math.round(t.bin.get(i)), ',',
        Number.isInteger(dx) ? dx : dx.toFixed(4), ',', Number.isInteger(dy) ? dy : dy.toFixed(4), ',',
        flags & 1, ',', flags & 2 ? 'abcurves' : 'human', ',', phases[(flags >> 2) & 3] ?? '', ',',
        t.yaw.get(i).toFixed(6), ',', t.pitch.get(i).toFixed(6), ',', t.target.get(i), ',',
        num(t.relX.get(i), 2), ',', num(t.relY.get(i), 2), ',', num(t.radius.get(i), 2), '\n',
      );
    }
    return parts.join('');
  }

  summarize() {
    // Only outcomes count. 'paused' (Escape) and 'cancelled' (timer expired
    // mid-engagement) are interruptions, not misses — letting them into the
    // denominator fabricates a 5+ pp hit-rate error on nearly every run.
    const resolved = this.attempts.filter(
      (attempt) => attempt.result === 'hit' || attempt.result === 'timeout',
    );
    const hits = resolved.filter((attempt) => attempt.result === 'hit');
    const pick = (list, selector) => list
      .map(selector)
      .filter((value) => value !== null && Number.isFinite(value));

    const bAttempts = resolved.filter((attempt) => attempt.mode === 'abcurves'
      && attempt.measurementScope === 'engagement');
    const bFired = bAttempts.filter((attempt) => attempt.bMs !== null);

    return {
      run_id: this.runId,
      scenario: this.scenarioId,
      mode: this.mode,
      seed: this.seed,
      radians_per_count: this.radiansPerCount,
      target_geometry: this.geometry,
      horizontal_fov_deg: round(this.horizontalFovDeg, 2),
      duration_ms: this.durationMs,
      planned_duration_ms: this.plannedDurationMs,
      end_reason: this.endReason,
      assist_seam: this.assistSeam,
      score: this.score,
      shots: this.shots,
      attempts: resolved.length,
      hits: hits.length,
      hit_rate: resolved.length ? hits.length / resolved.length : null,
      accuracy: this.shots ? this.hits / this.shots : null,
      median_time_to_hit_ms: round(percentile(pick(hits, (a) => a.timeToHitMs), 0.5), 1),
      median_reaction_ms: round(percentile(pick(resolved, (a) => a.reactionMs), 0.5), 1),
      median_travel_ms: round(percentile(pick(hits, (a) => a.travelMs), 0.5), 1),
      median_correction_ms: round(percentile(pick(hits, (a) => a.correctionMs), 0.5), 1),
      median_efficiency: round(percentile(pick(hits, (a) => a.efficiency), 0.5), 3),
      mean_overshoots: round(mean(pick(resolved, (a) => a.overshoots)), 2),
      median_hit_offset_counts: round(percentile(pick(hits, (a) => a.hitOffsetCounts), 0.5), 2),
      // The rate alone cannot be turned back into "48 of 51" without knowing
      // which attempts were eligible, so both counts ship with it.
      b_attempts: bAttempts.length,
      b_fired: bFired.length,
      b_fire_rate: bAttempts.length ? bFired.length / bAttempts.length : null,
      median_assist_duration_ms: round(
        percentile(pick(bFired, (a) => a.assistDurationMs), 0.5), 1,
      ),
      median_assist_lag_ms: round(percentile(pick(bFired, (a) => a.assistLagMs), 0.5), 2),
      median_assist_landing_error_counts: round(
        percentile(pick(bFired, (a) => a.assistLandingErrorCounts), 0.5), 2,
      ),
      reject_reasons: countBy(resolved.map((a) => a.rejectReason).filter(Boolean)),
    };
  }

  toJSON() {
    return {
      // v2: tracked_ms dropped with the tracking scenarios. The shape changed,
      // so the version string must too — readers key off it.
      schema: 'abcurves_web_trainer.session.v2',
      summary: this.summarize(),
      attempts: this.attempts.map((attempt) => attempt.toJSON()),
    };
  }
}

function countBy(values) {
  const table = {};
  for (const value of values) table[value] = (table[value] ?? 0) + 1;
  return table;
}

export { round };
