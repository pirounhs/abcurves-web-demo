// Game loop, intent tracking and the human / ABCurves handoff.

import { ContinuousLink, ContinuousPlayback } from './continuous.js';
import { COMMON_RAD } from './native-engine.js';
import { CountCamera } from './camera.js';
import { RawMouseInput } from './input.js';
import { BreakawayWatch, IntentTracker } from './intent.js';
import { clamp, mulberry32, percentile, vec3, wrapPi } from './math.js';
import { Renderer } from './renderer.js';
import { ReviewLog } from './review.js';
import { SessionRecorder } from './session.js';
import { RunClock } from './run-clock.js';
import { UNIT_RAD, distribution, resolveHorizontalFovDeg, rpcToCs2, unitRadFor } from './sensitivity.js';
import { SHELL_DISTANCE, TargetField, scenarioById, spawnWindow } from './scenarios.js';
import { UI } from './hud.js';

const BUILD = 'continuous-2.1';
const TRAIL_WINDOW_MS = 900;
const TRAIL_CAP = 1024;
const TRAIL_SHADES = 16;
const TRAIL_STEP_RAD = 0.002;
const RESPAWN_DELAY_MS = 220;
const COUNTDOWN_MS = 3000;
// A frame this late is a suspended tab or a sleeping laptop, not a slow
// machine: pause instead of playing through it. Ordinary hitches (shader
// warm-up, garbage collection, a busy core) simply play on.
const STALL_PAUSE_MS = 700;
const MAX_STREAM_LAG_MS = 450;
const FIRST_CHUNK_TIMEOUT_MS = 600;

// The Continuous Planner works in angular counts and never sees a radius: it
// learned where to stop from the targets people were actually given, whose
// radius was ~230 common counts (4.6 deg; 5th-95th percentile 110-330) at
// travels of 435-3400. A trainer ball is a third of that, so at 1:1 the planner
// brakes like it is arriving at a much larger target: it overshoots the small
// one and rests beside it. `modelGain` presents each engagement to the planner
// at the scale it was trained on (and scales its output back), the same way a
// zoomed scope changes angle-per-count without changing the hand.
const MODEL_RADIUS = 250;      // common counts the target radius is presented as
const MODEL_MAX_TRAVEL = 4000; // common counts; do not stretch a long flick past training
const MODEL_MAX_GAIN = 6;
function modelGain(radiusRad, travelRad) {
  const radius = radiusRad / COMMON_RAD;
  const travel = Math.max(travelRad / COMMON_RAD, 1);
  return clamp(Math.min(MODEL_RADIUS / Math.max(radius, 1), MODEL_MAX_TRAVEL / travel), 1, MODEL_MAX_GAIN);
}

let manualOverride = false;

const sceneCanvas = document.querySelector('#scene');
const overlayCanvas = document.querySelector('#overlay');
const overlayCtx = overlayCanvas.getContext('2d');

let renderer;
try {
  renderer = new Renderer(sceneCanvas);
} catch (error) {
  document.body.innerHTML = `<div style="padding:40px;font:15px system-ui;color:#e7ecf3">
    <h1>WebGL2 is required</h1><p>${error.message}</p></div>`;
  throw error;
}

// Trail ink comes from the stylesheet, so app.css stays the one authority on
// what "human" and "model" look like anywhere in the app.
const TRAIL_INK = (() => {
  const css = getComputedStyle(document.documentElement);
  return [
    css.getPropertyValue('--human').trim() || '#3ddc84',
    css.getPropertyValue('--model').trim() || '#ff8f2e',
  ];
})();

const REDUCED_MOTION = matchMedia('(prefers-reduced-motion: reduce)');
const BLOOM_MS = 550;

const camera = new CountCamera({ radiansPerCount: 0.00125 });
const link = new ContinuousLink({ onStatus: onLinkStatus });
const review = new ReviewLog();
const ui = new UI({
  onStart: startOrResume,
  onSave: saveSession,
  onDownload: downloadCsv,
  onPlayLog: downloadPlayLog,
  onClear: () => {
    // The exports serve the last run; once the user disowns the history the
    // buttons must not keep emitting a run they just deleted.
    lastRecorder = null;
    ui.setExportReady(false);
  },
  onDisplayChange: applyDisplaySettings,
});
const input = new RawMouseInput(onBin, { onLockChange: onLockChange });
input.attach(document);
ui.showMenu(true);

const endRunButton = document.querySelector('#endrun');
endRunButton.addEventListener('click', () => finishRun(performance.now(), 'ended'));

let run = null;
let lastRecorder = null;
let hudAt = 0;
let startRequest = null;
let sceneDirty = true;   // the idle scene is only redrawn when something changed
let lastFrameAt = 0;
window.addEventListener('resize', () => { sceneDirty = true; });

// Scratch storage: the per-millisecond and per-frame paths allocate nothing.
const REL = [0, 0];
const POSE = [0, 0, 0];
const SCREEN = [0, 0];
const SCREEN_B = [0, 0];

link.connect();

// ---------------------------------------------------------------- link

function onLinkStatus(status) {
  if (status.state === 'ready') {
    ui.setStatus('planner ready · offline', 'ok');
    ui.setStartEnabled(true);
  } else if (status.state === 'connecting') {
    ui.setStatus('loading model…');
  } else if (status.state === 'error') {
    ui.setStatus(status.error, 'bad');
    ui.setStartEnabled(true); // Human-only mode remains usable on engine failure.
  } else {
    ui.setStatus('offline — human mode still works', 'bad');
  }
}

// ---------------------------------------------------------------- run control

async function startOrResume() {
  if (startRequest || (run && run.phase !== 'paused')) return;
  const request = {};
  startRequest = request;
  ui.setStartEnabled(false);
  try {
    if (run && run.phase === 'paused') {
      const pausedRun = run;
      const result = await input.requestLock(sceneCanvas);
      if (startRequest !== request || run !== pausedRun || run.phase !== 'paused') {
        releaseUnusedLock();
        return;
      }
      if (!result.locked) {
        ui.toast('Pointer lock was refused. Click the arena and try again.');
        return;
      }
      const now = performance.now();
      run.clock.resume(now);
      run.clock.startIfReady(now);
      // The paused engagement was discarded, so resume with a fresh target.
      run.nextSpawnAt = now;
      run.lastFrame = now;
      run.log.event(now - run.startedAt, 'resume');
      input.start(now);
      updateHud(now, true);
      setMenuVisible(false);
      return;
    }
    await startRun(request);
  } finally {
    if (startRequest === request) {
      startRequest = null;
      ui.setStartEnabled(true);
    }
  }
}

function cancelStartRequest() {
  startRequest = null;
  ui.setStartEnabled(true);
}

function releaseUnusedLock() {
  if ((!run || run.phase === 'paused') && document.pointerLockElement) document.exitPointerLock();
}

async function startRun(request) {
  const settings = ui.settings();
  const scenario = scenarioById(ui.scenarioId());
  const mode = ui.mode === 'abcurves' ? 'abcurves' : 'human';

  if (mode === 'abcurves' && !link.ready) {
    ui.toast('The ABCurves model is still loading — try again in a moment.');
    return;
  }

  const lock = await input.requestLock(sceneCanvas);
  if (startRequest !== request || run) {
    releaseUnusedLock();
    return;
  }
  if (!lock.locked) {
    ui.toast(`Pointer lock failed: ${lock.error ?? 'unknown'}`);
    return;
  }
  if (!lock.unadjusted) {
    ui.toast('Unadjusted movement is unavailable — counts are OS-accelerated. Chrome or Edge gives raw counts.', 5200);
  }

  const now = performance.now();
  camera.radiansPerCount = settings.radiansPerCount;
  camera.reset(0, 0);
  renderer.resetScale(settings.adaptiveResolution);

  const rng = mulberry32(settings.seed >>> 0);
  const unitRad = unitRadFor(settings.geometry, settings.radiansPerCount);
  const countsPerUnit = UNIT_RAD / settings.radiansPerCount;

  // The seam tuning for this run: the player's Assist-tuning knobs. One
  // object, recorded verbatim in the session export, so any comparison knows
  // which handoff produced which run.
  const seamTuning = {
    threshold: settings.assistCutShortPct / 100,
    threshold_long: settings.assistCutLongPct / 100,
    threshold_ramp_counts: [
      settings.assistRampLoCounts,
      Math.max(settings.assistRampHiCounts, settings.assistRampLoCounts),
    ],
    max_ab_ms: settings.assistMaxAbMs,
    min_observed_ms: 24,
    remaining_reference: 'target-edge',
    planner: 'ABCurves continuous planner (wasm)',
    interval_ms: settings.plannerInterval,
    prefix_enabled: settings.usePrefix,
    input_history: 'packet-time-w5',
    output: 'native-planner',
    target_input: 'rendered-frame-observations',
    tracking_delay_ms: settings.trackingDelayMs,
    model_scale: settings.modelScale ? { radius: MODEL_RADIUS, max_travel: MODEL_MAX_TRAVEL, max_gain: MODEL_MAX_GAIN } : 'off',
    breakaway: settings.breakaway,
    packet_renderer: false,
  };
  const runId = `${scenario.id}-${mode}-${settings.seed}-${Math.round(now)}`;

  run = {
    scenario,
    mode,
    settings,
    seed: settings.seed,
    rng,
    field: new TargetField(scenario, rng, unitRad, currentSpawnWindow(settings)),
    recorder: new SessionRecorder({
      runId,
      scenarioId: scenario.id,
      mode,
      seed: settings.seed,
      radiansPerCount: settings.radiansPerCount,
      geometry: settings.geometry,
      horizontalFovDeg: currentFovDeg(settings),
      startedAt: now,
      durationMs: settings.durationMs,
      recordTelemetry: settings.recordTelemetry,
      assistSeam: seamTuning,
    }),
    log: review.begin({
      run_id: runId, scenario: scenario.id, mode, seed: settings.seed, build: BUILD,
      radians_per_count: settings.radiansPerCount, geometry: settings.geometry,
      horizontal_fov_deg: currentFovDeg(settings), duration_ms: settings.durationMs,
      unadjusted: lock.unadjusted, assist: seamTuning, started_at: new Date().toISOString(),
    }),
    intent: new IntentTracker({
      // ~8 deg/s of sustained movement, whatever the sensitivity; never less
      // than a couple of counts, so sensor quantisation cannot look like intent.
      speedFloor: Math.max(0.2, 0.11 * countsPerUnit),
      cutShort: seamTuning.threshold,
      cutLong: seamTuning.threshold_long,
      rampCounts: seamTuning.threshold_ramp_counts,
      maxAbMs: seamTuning.max_ab_ms,
    }),
    // 0.6 units/ms is ~43 deg/s: flick territory, well above following a target by hand.
    watch: new BreakawayWatch(0.6 * countsPerUnit, Math.max(0.1, 0.04 * countsPerUnit)),
    assistEnabled: mode === 'abcurves',
    startedAt: now,
    clock: new RunClock(now, settings.durationMs, COUNTDOWN_MS),
    get phase() { return this.clock.phase; },
    engagement: null,
    playback: null,
    assistTarget: null,
    prefix: new Float64Array(320),
    factor: 1,
    gain: 1,
    obsSequence: 0,
    inside: false,
    underrunFrame: false,
    bWall: 0,
    anchor: { yaw: 0, pitch: 0 },
    nextSpawnAt: now + COUNTDOWN_MS,
    trail: {
      yaw: new Float32Array(TRAIL_CAP), pitch: new Float32Array(TRAIL_CAP),
      t: new Float64Array(TRAIL_CAP), source: new Uint8Array(TRAIL_CAP), count: 0,
    },
    blooms: [],
    marker: null,
    lastFrame: now,
    targetStateAtMs: now,
    peakHz: 0,
    seamNote: '',
    hud: { hits: -1, median: '--' },
    unitRad,
    fovDeg: currentFovDeg(settings),
    band: distribution(settings.geometry, settings.radiansPerCount, scenario),
    slow: { frames: 0, total: 0, before: 0, restore: 1, locked: false },
  };

  input.start(now);
  updateHud(now, true);
  setMenuVisible(false);
}

/**
 * The lens, resolved for the aspect actually being rendered.  It is not
 * derived from the sensitivity: matching CS2 means matching both halves --
 * radians per count *and* radians per pixel -- and tying one to the other
 * would make the sensitivity setting cancel itself out on screen.
 */
function currentFovDeg(settings) {
  return resolveHorizontalFovDeg(settings ?? ui.fov(), renderer.aspect);
}

function currentSpawnWindow(settings) {
  return spawnWindow(currentFovDeg(settings), renderer.aspect);
}

function setMenuVisible(visible) {
  ui.showMenu(visible); // un-hide first, so the segmented pills can measure
  sceneDirty = true;
  const paused = Boolean(run && run.phase === 'paused');
  ui.setRunState(paused ? {
    scenarioName: run.scenario.name,
    mode: run.mode,
    seed: run.seed,
    durationMs: run.settings.durationMs,
    remainingMs: run.clock.remainingMs(performance.now()),
  } : null);
}

/**
 * Display settings are live: the Display page owns the lens, the crosshair, the
 * trail and telemetry recording, and none of those change what is being
 * measured, so there is no reason to make you end a run to touch them. The
 * frame loop re-reads run.settings every frame, so writing them here is enough.
 */
function applyDisplaySettings(display) {
  sceneDirty = true;
  if (!run) return;
  Object.assign(run.settings, display);
  if (!display.drawTrail) run.trail.count = 0;
  if (run.recorder) run.recorder.recordTelemetry = display.recordTelemetry;
}

function onLockChange(locked, atMs = performance.now()) {
  if (locked || !run) return;
  if (run.phase !== 'running' && run.phase !== 'countdown') return;
  const now = atMs;
  if (run.clock.expired(now)) { finishRun(now, 'complete'); return; }
  releaseAssist('Paused', 'pause');
  run.clock.pause(now);
  run.log.event(now - run.startedAt, 'pause');
  input.reset();

  // A handoff half-way through a movement cannot survive a gap in the count
  // stream, so discard the active engagement rather than splicing a broken
  // prefix. This mirrors the capture trainer, which discards the active event.
  if (run.engagement) {
    const attempt = run.engagement.attempt;
    attempt.result = 'paused';
    attempt.resolvedMs = now - attempt.spawnMs;
    attempt.resolveRunMs = now - run.startedAt;
  }
  run.engagement = null;
  run.marker = null;
  run.intent.reset();
  run.field.clear();

  setMenuVisible(true);
  ui.toast('Paused — the active target was discarded. Resume for a fresh one, or end the run.');
}

function finishRun(now, reason) {
  cancelStartRequest();
  if (!run) return;
  releaseAssist('Run ended', 'end');
  if (run.engagement && run.engagement.attempt.result === null) {
    run.engagement.attempt.result = 'cancelled';
    run.engagement.attempt.resolvedMs = now - run.engagement.attempt.spawnMs;
    run.engagement.attempt.resolveRunMs = now - run.startedAt;
  }
  const recorder = run.recorder;
  recorder.durationMs = run.clock.finish(now);
  recorder.endReason = reason;
  lastRecorder = recorder;
  const summary = recorder.summarize();
  run.log.event(now - run.startedAt, 'end', reason);
  run.log.summary = summary;
  run.log.attempts = recorder.attempts.map((attempt) => attempt.toJSON());
  run.log.health.lead = link.lead;
  run.log.health.renderScale = renderer.scale;
  ui.setExportReady(true);
  ui.setPlayLogCount(review.count);
  ui.addRun(summary);
  // Every session gets fresh targets; typing a seed back in replays a sequence.
  ui.randomizeSeed();
  run = null;
  input.reset();
  if (document.pointerLockElement) document.exitPointerLock();
  setMenuVisible(true);
  ui.clearMarkers();
  overlayCtx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
  ui.toast(reason === 'ended' ? 'Run ended and recorded.' : 'Run complete — see Sessions.');
  ui.goToPage('play');
}

// ---------------------------------------------------------------- engagements

/** Signed count offset from the crosshair to a target, without leaving count space. */
function relTo(target, out) {
  out[0] = wrapPi(target.yaw - camera.yaw) / camera.radiansPerCount;
  out[1] = -(target.pitch - camera.pitch) / camera.radiansPerCount;
  return out;
}

function radiusCountsOf(target) {
  return target.radiusRad / camera.radiansPerCount;
}

/** One attempt runs from "a target is yours to take" to a hit or a timeout. */
function beginEngagement(now) {
  const single = run.scenario.concurrent === 1 ? run.field.targets[0] : null;
  const target = single ?? run.field.targets[0];
  if (!target) return;
  relTo(target, REL);
  const attempt = run.recorder.openAttempt(
    run.scenario.id,
    target,
    now,
    single ? Math.hypot(REL[0], REL[1]) : 0,
    radiusCountsOf(target),
  );
  attempt.spawnRunMs = now - run.startedAt;
  run.engagement = { attempt, candidate: single };
  // A lone target cannot have been the aim of a movement that began before it
  // appeared: if the hand is already moving, measure from this instant. With
  // several alive, the hand may well be on its way to one of them already.
  if (single) {
    if (run.intent.moving || run.intent.run >= run.intent.config.sustainMs) run.intent.primeMoving();
    else run.intent.reset();
  }
}

function resolveEngagement(result, now, offsetCounts) {
  const engagement = run.engagement;
  if (!engagement) return;
  const attempt = engagement.attempt;
  attempt.result = result;
  attempt.resolvedMs = now - attempt.spawnMs;
  attempt.resolveRunMs = now - run.startedAt;
  attempt.hitOffsetCounts = offsetCounts ?? null;
  if (result === 'hit' && Number.isFinite(attempt.timeToHitMs)) run.recorder.hitTimes.push(attempt.timeToHitMs);
  run.engagement = null;
  run.marker = null;
  run.nextSpawnAt = now + (run.scenario.concurrent === 1 ? RESPAWN_DELAY_MS : 0);
}

// ---------------------------------------------------------------- 1 ms bins

function pushTrail(source, atMs) {
  if (!run.settings.drawTrail) return;
  const trail = run.trail;
  // Only where the crosshair actually went: a point is kept once it is about a
  // pixel and a half from the last one, so resting on a target draws nothing.
  if (trail.count > 0) {
    const last = (trail.count - 1) % TRAIL_CAP;
    if (trail.source[last] === source
        && Math.abs(camera.yaw - trail.yaw[last]) + Math.abs(camera.pitch - trail.pitch[last]) < TRAIL_STEP_RAD) return;
  }
  const i = trail.count % TRAIL_CAP;
  trail.yaw[i] = camera.yaw; trail.pitch[i] = camera.pitch;
  trail.t[i] = atMs; trail.source[i] = source;
  trail.count += 1;
}

/** One closed 1 ms count bin from the mouse. */
function onBin(index, dx, dy, closedAtMs) {
  if (!run) return;
  if (run.phase === 'countdown') {
    camera.applyCounts(dx, dy);
    pushTrail(0, closedAtMs);
    return;
  }
  if (run.phase !== 'running') return;
  const runMs = closedAtMs - run.startedAt;

  const playback = run.playback;
  if (playback && !playback.synced) {
    // The takeover has been requested but the planner's first samples are not
    // here yet (a few ms; tens on a slow machine). The hand keeps driving until
    // they are, so the seam never shows up as a frozen crosshair.
    camera.applyCounts(dx, dy);
    run.humanThrough = closedAtMs;
    const target = run.assistTarget;
    if (target) relTo(target, REL);
    if (run.engagement && target) {
      const attempt = run.engagement.attempt;
      attempt.noteMovement(closedAtMs - attempt.spawnMs, dx, dy, Math.hypot(REL[0], REL[1]), radiusCountsOf(target), 'human');
    }
    if (run.settings.recordTelemetry) {
      run.recorder.logBin(run.engagement ? run.engagement.attempt.id : 0, runMs, dx, dy, 1, 0, 1,
        camera.yaw, camera.pitch, target ? target.id : 0,
        target ? REL[0] : NaN, target ? REL[1] : NaN, target ? radiusCountsOf(target) : NaN);
    }
    pushTrail(0, closedAtMs);
    return;
  }
  if (playback) {
    // The planner assumes its generated motion is what the camera does, so the
    // hand is not mixed in. It is still listened to: a new deliberate movement
    // after the flick has come to rest hands the crosshair straight back.
    const target = run.assistTarget;
    if (dx || dy) run.log.ignored(dx, dy);
    if (run.settings.recordTelemetry) {
      if (target) relTo(target, REL);
      run.recorder.logBin(run.engagement ? run.engagement.attempt.id : 0, runMs, dx, dy, 0, 0, 2,
        camera.yaw, camera.pitch, target ? target.id : 0,
        target ? REL[0] : NaN, target ? REL[1] : NaN, target ? radiusCountsOf(target) : NaN);
    }
    if (run.settings.breakaway && run.watch.push(dx, dy)) breakAway(runMs);
    return;
  }

  camera.applyCounts(dx, dy);
  const targets = run.field.targets;
  const event = run.intent.push(dx, dy, targets, camera);
  const engagement = run.engagement;
  const focus = run.intent.candidate ?? (engagement ? engagement.candidate : null);

  let offset = Number.POSITIVE_INFINITY;
  let radiusCounts = NaN;
  if (focus) {
    relTo(focus, REL);
    radiusCounts = radiusCountsOf(focus);
    offset = Math.hypot(REL[0], REL[1]);
  }
  if (engagement) {
    const attempt = engagement.attempt;
    attempt.noteMovement(closedAtMs - attempt.spawnMs, dx, dy, offset, radiusCounts, 'human');
    if (run.intent.justStarted && attempt.onsetMs === null) {
      const aWall = closedAtMs - run.intent.tMs;
      attempt.onsetMs = Math.max(0, aWall - attempt.spawnMs);
      attempt.aRunMs = aWall - run.startedAt;
    }
  }
  if (run.intent.justStarted) run.log.event(runMs - run.intent.tMs, 'onset');
  if (run.settings.recordTelemetry) {
    run.recorder.logBin(engagement ? engagement.attempt.id : 0, runMs, dx, dy, 1, 0, run.intent.moving ? 1 : 0,
      camera.yaw, camera.pitch, focus ? focus.id : 0,
      focus ? REL[0] : NaN, focus ? REL[1] : NaN, radiusCounts);
  }
  pushTrail(0, closedAtMs);

  if (event) handoff(event, index, closedAtMs);
}

/**
 * The takeover. The planner starts from the camera's current pose with the
 * hand's real incoming movement, and its clock starts at the close of the last
 * bin the hand drove, so not a millisecond of motion is lost even when this
 * runs late inside a slow frame.
 */
function handoff(event, index, closedAtMs) {
  const target = event.target;
  const runMs = closedAtMs - run.startedAt;
  if (!run.engagement) beginEngagement(closedAtMs);
  const engagement = run.engagement;
  if (!engagement) { run.intent.reset(); return; }
  const attempt = engagement.attempt;
  const first = attempt.bMs === null;
  if (first) {
    attempt.bMs = closedAtMs - attempt.spawnMs;
    attempt.bRunMs = runMs;
    attempt.bProgressEdge = event.progressEdge;
    attempt.bProgressCenter = event.progressCenter;
    attempt.targetId = target.id;
    attempt.distanceCounts = event.distanceCounts;
    attempt.radiusCounts = event.radiusCounts;
    if (attempt.onsetMs === null) {
      attempt.onsetMs = Math.max(0, attempt.bMs - event.tMs);
      attempt.aRunMs = runMs - event.tMs;
    }
  }
  run.intent.reset();

  if (!run.assistEnabled || manualOverride) {
    // Human mode still measures where the takeover would have happened.
    run.seamNote = `B at ${(event.progressEdge * 100).toFixed(0)}% (not used)`;
    run.log.event(runMs, 'b-unused', target.id, +event.progressEdge.toFixed(3));
    return;
  }

  const rpc = camera.radiansPerCount;
  const gain = run.settings.modelScale ? modelGain(target.radiusRad, event.distanceCounts * rpc) : 1;
  const factor = (rpc / COMMON_RAD) * gain;
  let prefix = null;
  let diagnostics = { mode: 'off' };
  if (run.settings.usePrefix) {
    // Mouse Y grows downward; the planner's Y grows upward.
    diagnostics = input.plannerPrefix(index, run.prefix, factor, -factor);
    prefix = run.prefix;
  }
  attempt.inputPrefix = diagnostics;
  attempt.modelGain = gain;
  run.log.health.prefix[diagnostics.mode] = (run.log.health.prefix[diagnostics.mode] ?? 0) + 1;

  engagement.candidate = target;
  run.assistTarget = target;
  run.factor = factor;
  run.gain = gain;
  run.bWall = closedAtMs;
  run.humanThrough = closedAtMs;
  run.inside = false;
  run.obsSequence = 0;
  run.watch.reset();
  const playback = new ContinuousPlayback(closedAtMs);
  run.playback = playback;
  attempt.assistDurationMs = 0;
  relTo(target, REL);
  attempt.assistTargetRelCounts = [REL[0], REL[1]];
  run.marker = camera.pointFromCounts(0, 0, SHELL_DISTANCE, vec3());
  run.log.event(runMs, 'b', target.id, +event.progressEdge.toFixed(3), +event.progressCenter.toFixed(3),
    event.tMs, +gain.toFixed(2), diagnostics.mode, diagnostics.observedHz ?? 0, link.lead);

  try {
    link.start({
      interval: run.settings.plannerInterval,
      seed: (run.seed * 7919 + attempt.id * 104729) >>> 0,
      prefix,
      softRecovery: true,
    }, observationOf(target, closedAtMs), { timeOrigin: performance.timeOrigin, startedAtMs: closedAtMs }, (chunk) => {
      if (!run || run.playback !== playback) return;
      try { playback.append(chunk); } catch (e) { releaseAssist(e.message, 'fault'); return; }
      if (!playback.firstChunkAt) {
        playback.firstChunkAt = performance.now();
        attempt.assistLagMs = playback.firstChunkAt - closedAtMs;
      }
      attempt.plannerHead = chunk.head;
    }, (error) => {
      if (!run || run.playback !== playback) return;
      run.log.health.faults += 1;
      releaseAssist(String(error), 'fault');
    });
  } catch (e) { releaseAssist(e.message, 'fault'); ui.toast(e.message); }
}

/**
 * What the planner is shown: the target where it was drawn `tracking delay`
 * ago, relative to where the camera is now, in the planner's own coordinates.
 * A planner that sees every frame the instant it is drawn sits dead-centre on
 * a steadily moving ball; a view that is a few tens of ms old makes it trail
 * and re-acquire the way an eye-hand loop (or any capture pipeline) does. The
 * worker's own lead already adds `link.lead` ms, so only the rest is added here.
 */
function observationOf(target, now) {
  const delay = Math.max(0, run.settings.trackingDelayMs - link.lead);
  target.seenPose(now - delay, POSE);
  const rpc = camera.radiansPerCount;
  const relX = wrapPi(POSE[0] - camera.yaw) / rpc;
  const relY = -(POSE[1] - camera.pitch) / rpc;
  const factor = run.factor;
  const playback = run.playback;
  relTo(target, REL);
  const radiusCounts = radiusCountsOf(target);
  run.obsSequence += 1;
  return {
    x: (playback ? playback.x : 0) + relX * factor,
    y: (playback ? playback.y : 0) - relY * factor,
    radius: radiusCounts * factor,
    inside: Math.hypot(REL[0], REL[1]) <= radiusCounts,
    captureMs: Math.max(0, POSE[2] - run.bWall),
    sequence: run.obsSequence,
  };
}

function releaseAssist(note = 'Your aim · move to engage', reason = 'release') {
  if (!run) { link.stop(); return; }
  const playback = run.playback;
  if (playback) {
    const now = performance.now();
    link.noteHealth(playback.underruns);
    const health = run.log.health;
    health.underruns += playback.underruns;
    health.maxLateMs = Math.max(health.maxLateMs, +playback.maxLateMs.toFixed(1));
    health.maxComputeMs = Math.max(health.maxComputeMs, +playback.maxComputeMs.toFixed(2));
    health.recoveries += playback.stats?.recoveries ?? 0;
    if (run.engagement) {
      const attempt = run.engagement.attempt;
      attempt.assistDurationMs = Math.max(0, now - run.bWall);
      attempt.plannerDiagnostics = {
        intervalMs: run.settings.plannerInterval, decisions: playback.decisions,
        maxComputeMs: +playback.maxComputeMs.toFixed(2), maxLateMs: +playback.maxLateMs.toFixed(1),
        underruns: playback.underruns, leadMs: link.lead, modelGain: +run.gain.toFixed(2),
        output: 'native-planner', observations: playback.stats,
      };
    }
    run.log.event(now - run.startedAt, 'release', reason, playback.underruns, +playback.maxLateMs.toFixed(1));
  }
  link.stop();
  run.playback = null;
  run.assistTarget = null;
  run.marker = null;
  run.intent.reset();
  // With several targets alive the next movement chooses again from scratch.
  if (run.engagement && run.scenario.concurrent > 1) run.engagement.candidate = null;
  run.seamNote = note;
}

/** The player moved decisively while the planner was holding: it is their aim again. */
function breakAway(runMs) {
  const pendX = run.watch.pendX;
  const pendY = run.watch.pendY;
  run.log.health.breakaways += 1;
  releaseAssist('Your aim', 'breakaway');
  // Give the hand back everything it has moved since it rested, so the new
  // flick starts where the hand already is, then measure the approach from here.
  camera.applyCounts(pendX, pendY);
  run.intent.primeMoving();
}

window.addEventListener('keydown', (event) => {
  if (event.key === 'Shift' && !manualOverride) {
    manualOverride = true;
    if (run?.phase === 'running') releaseAssist('Manual control · release Shift to re-arm', 'shift');
  }
});
window.addEventListener('keyup', (event) => {
  if (event.key === 'Shift') { manualOverride = false; if (run) run.intent.reset(); }
});
window.addEventListener('blur', () => {
  cancelStartRequest();
  manualOverride = false;
  if (run?.phase === 'running' || run?.phase === 'countdown') {
    onLockChange(false); if (document.pointerLockElement) document.exitPointerLock();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    cancelStartRequest();
    // A hidden page may miss Shift's keyup without receiving window.blur.
    // Discard that held-key state so resume can arm assist normally.
    manualOverride = false;
  }
  if (document.hidden && run && run.phase !== 'paused') {
    onLockChange(false); if (document.pointerLockElement) document.exitPointerLock();
  }
});

// ---------------------------------------------------------------- shooting

sceneCanvas.addEventListener('mousedown', (event) => {
  if (!run || run.phase !== 'running' || event.button !== 0) return;
  fireShot(performance.now());
});

function fireShot(now) {
  if (!run || run.phase !== 'running') return;
  if (pauseStalledRun(now)) return;
  if (run.clock.expired(now)) { finishRun(now, 'complete'); return; }
  // Evaluate the shot against one current camera/target timestamp.
  run.field.advance(Math.max(0, now - run.targetStateAtMs) / 1000);
  run.targetStateAtMs = now; run.lastFrame = now;
  input.flush(now);
  stepPlayback(now);
  const recorder = run.recorder;
  const runMs = now - run.startedAt;
  recorder.shots += 1;
  const hit = run.field.pick(camera);
  const assisted = Boolean(run.playback);
  const focus = run.assistTarget ?? run.intent.candidate ?? run.engagement?.candidate ?? null;
  let focusOffset = -1;
  if (focus) { relTo(focus, REL); focusOffset = Math.hypot(REL[0], REL[1]) / radiusCountsOf(focus); }
  // [hit, target hit, target in focus, crosshair offset from the focus in radii, assist driving]
  run.log.event(runMs, 'shot', hit ? 1 : 0, hit ? hit.target.id : 0, focus ? focus.id : 0,
    +focusOffset.toFixed(2), assisted ? 1 : 0);
  logTrack(now, true);
  if (!hit) {
    if (run.engagement) run.engagement.attempt.shots += 1;
    releaseAssist('Shot missed · move to re-engage', 'miss');
    return;
  }
  const wasAssisted = assisted && run.assistTarget === hit.target;
  releaseAssist('Hit', 'hit');
  if (run.engagement && run.engagement.attempt.targetId !== hit.target.id
      && (run.scenario.concurrent === 1 || run.engagement.attempt.bMs !== null)) {
    // The hit landed on a different target than the one this attempt measured
    // an approach to. Keep that approach on its own row; never migrate another
    // target's A/B history onto this hit.
    resolveEngagement('superseded', now, null);
  }
  if (!run.engagement) {
    run.engagement = {
      attempt: recorder.openHitOnlyAttempt(run.scenario.id, hit.target, now, radiusCountsOf(hit.target)),
      candidate: hit.target,
    };
  }
  const attempt = run.engagement.attempt;
  attempt.targetId = hit.target.id;
  attempt.shots += 1;
  recorder.hits += 1;
  recorder.score += 1;
  run.anchor = { yaw: hit.target.yaw, pitch: hit.target.pitch };
  pushBloom(now, hit, wasAssisted);
  run.field.remove(hit.target);
  run.log.event(runMs, 'remove', hit.target.id, 'hit');
  resolveEngagement('hit', now, hit.offsetCounts);
}

/**
 * The landing bloom: on a hit, a ring collapses from the target's edge onto
 * where the shot actually landed, in the ink of whoever put the crosshair
 * there. The ring you are left with IS the measurement — the model's ring is
 * bigger on the runs where the model was worse — so it stays honest either way.
 */
function pushBloom(now, hit, assisted) {
  if (REDUCED_MOTION.matches) return;
  const width = renderer.cssWidth || 1;
  const fovDeg = run.fovDeg ?? run.settings.horizontalFovDeg;
  const focal = width / 2 / Math.tan((fovDeg * Math.PI) / 360);
  const perCount = run.settings.radiansPerCount * focal;
  run.blooms.push({
    // World-anchored like the marker and trail: the dead target no longer
    // moves, but the CAMERA does, and the ring must stay on the wall.
    yaw: hit.target.yaw, pitch: hit.target.pitch,
    r0: Math.max(4, radiusCountsOf(hit.target) * perCount),
    r1: Math.max(2, hit.offsetCounts * perCount),
    color: TRAIL_INK[assisted ? 1 : 0],
    t0: now,
  });
}

function drawBlooms(now) {
  for (let i = run.blooms.length - 1; i >= 0; i -= 1) {
    const bloom = run.blooms[i];
    const t = (now - bloom.t0) / BLOOM_MS;
    if (t >= 1) {
      run.blooms.splice(i, 1);
      continue;
    }
    if (!renderer.projectAngles(bloom.yaw, bloom.pitch, SCREEN)) continue;
    const eased = 1 - (1 - t) ** 3;
    overlayCtx.globalAlpha = 0.8 * (1 - t * t);
    overlayCtx.lineWidth = 2;
    overlayCtx.strokeStyle = bloom.color;
    overlayCtx.beginPath();
    overlayCtx.arc(SCREEN[0], SCREEN[1], bloom.r0 + (bloom.r1 - bloom.r0) * eased, 0, Math.PI * 2);
    overlayCtx.stroke();
  }
  overlayCtx.globalAlpha = 1;
}

// ---------------------------------------------------------------- frame loop

/** Apply every planner sample that is due, then the fraction toward the next one. */
function stepPlayback(now) {
  const playback = run.playback;
  if (!playback) return;
  const target = run.assistTarget;
  if (!target || run.field.targets.indexOf(target) < 0) { releaseAssist('Target gone · move to engage', 'target-gone'); return; }
  if (playback.generated === 0) {
    if (now - playback.startedAtMs > FIRST_CHUNK_TIMEOUT_MS) releaseAssist('Planner did not start · move to engage', 'no-stream');
    return;
  }
  if (playback.lagAt(now) > MAX_STREAM_LAG_MS) { releaseAssist('Planner fell behind · move to engage', 'lag'); return; }

  const toCounts = 1 / run.factor; // planner counts back to mouse counts, Y flipped
  const ring = playback.ring;
  if (!playback.synced) {
    // Join the stream at the millisecond the hand has driven up to. Whatever
    // the hand did differently from the planner's own first samples shows up
    // as a slightly different target offset, which the next decision absorbs.
    const k = clamp(Math.round(run.humanThrough - playback.startedAtMs), 0, playback.generated - 1);
    playback.applied = k;
    if (k > 0) {
      const o = playback.offsetOf(k - 1);
      playback.x = playback.closedX = ring[o + 2];
      playback.y = playback.closedY = ring[o + 3];
    }
    playback.synced = true;
    run.watch.reset();
    run.log.event(now - run.startedAt, 'sync', k);
  }
  const due = playback.dueAt(now);
  const attempt = run.engagement ? run.engagement.attempt : null;
  const radius = radiusCountsOf(target);
  const record = run.settings.recordTelemetry;
  const runBase = run.bWall - run.startedAt;
  let offset = 0;
  let stepped = false;
  while (playback.applied < due) {
    const o = playback.offsetOf(playback.applied);
    const px = ring[o + 2];
    const py = ring[o + 3];
    const dx = (px - playback.x) * toCounts;
    const dy = -(py - playback.y) * toCounts;
    if (!camera.applyPlannerCounts(dx, dy)) { releaseAssist('View limit · move to engage', 'view-limit'); return; }
    playback.x = px; playback.y = py; playback.closedX = px; playback.closedY = py;
    playback.applied += 1;
    stepped = true;
    // The orange trail is the planner's own 1 kHz path, not a line between frames.
    pushTrail(1, run.bWall + playback.applied);
    relTo(target, REL);
    offset = Math.hypot(REL[0], REL[1]);
    if (attempt) attempt.noteMovement(run.bWall + playback.applied - attempt.spawnMs, dx, dy, offset, radius, 'abcurves');
    if (record) {
      run.recorder.logBin(attempt ? attempt.id : 0, runBase + playback.applied, dx, dy, 1, 1, 2,
        camera.yaw, camera.pitch, target.id, REL[0], REL[1], radius);
    }
  }
  const wanted = now - playback.startedAtMs;
  if (playback.applied < playback.generated) {
    const fraction = clamp(wanted - playback.applied, 0, 1);
    const o = playback.offsetOf(playback.applied);
    const fx = playback.closedX + ring[o] * fraction;
    const fy = playback.closedY + ring[o + 1] * fraction;
    if (!camera.applyPlannerCounts((fx - playback.x) * toCounts, -(fy - playback.y) * toCounts)) {
      releaseAssist('View limit · move to engage', 'view-limit'); return;
    }
    playback.x = fx; playback.y = fy;
    run.underrunFrame = false;
  } else if (wanted > playback.generated + 1 && !run.underrunFrame) {
    // The display got ahead of the stream. The camera rests on the last sample
    // and catches up when the next chunk lands; one count per dry spell.
    playback.underruns += 1;
    run.underrunFrame = true;
  }
  relTo(target, REL);
  offset = Math.hypot(REL[0], REL[1]);
  if (stepped) pushTrail(1, now);
  const inside = offset <= radius;
  if (inside !== run.inside) {
    run.inside = inside;
    run.log.event(now - run.startedAt, inside ? 'enter' : 'exit', target.id);
  }
  if (attempt) {
    attempt.assistDurationMs = now - run.bWall;
    if (inside) attempt.assistLandingErrorCounts = offset;
  }
  run.seamNote = inside ? 'On target · click to shoot' : 'Following · click to shoot';
}

function stepScenario(now) {
  const scenario = run.scenario;

  while (run.field.targets.length < scenario.concurrent && now >= run.nextSpawnAt) {
    const target = run.field.spawn(run.anchor, now);
    run.anchor = { yaw: target.yaw, pitch: target.pitch };
    run.log.event(now - run.startedAt, 'spawn', target.id, +target.yaw.toFixed(5), +target.pitch.toFixed(5),
      +target.radiusRad.toFixed(5), +(target.velYaw * run.unitRad).toFixed(5), +(target.velPitch * run.unitRad).toFixed(5));
  }
  if (!run.engagement && run.field.targets.length >= scenario.concurrent && now >= run.nextSpawnAt) {
    beginEngagement(now);
  }

  if (scenario.timeoutMs && run.engagement) {
    const attempt = run.engagement.attempt;
    if (now - attempt.spawnMs > scenario.timeoutMs && !run.playback) {
      const candidate = run.engagement.candidate ?? run.field.targets[0];
      if (candidate) {
        run.anchor = { yaw: candidate.yaw, pitch: candidate.pitch };
        run.field.remove(candidate);
        run.log.event(now - run.startedAt, 'remove', candidate.id, 'timeout');
      }
      resolveEngagement('timeout', now, null);
    }
  }
}

function drawOverlay(now) {
  const dpr = renderer.dpr;
  const cssWidth = renderer.cssWidth;
  const cssHeight = renderer.cssHeight;
  const width = Math.round(cssWidth * dpr);
  const height = Math.round(cssHeight * dpr);
  if (overlayCanvas.width !== width || overlayCanvas.height !== height) {
    overlayCanvas.width = width;
    overlayCanvas.height = height;
  }
  overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  overlayCtx.clearRect(0, 0, cssWidth, cssHeight);
  if (!run) return;
  drawBlooms(now);
  if (!run.settings.drawTrail) return;

  // The trail fades with age. Segments are drawn in a handful of shades, each
  // shade one path, instead of one stroke per millisecond of movement.
  const trail = run.trail;
  const total = Math.min(trail.count, TRAIL_CAP);
  if (total < 2) return;
  const cutoff = now - TRAIL_WINDOW_MS;
  overlayCtx.lineWidth = 2;
  overlayCtx.lineCap = 'round';
  overlayCtx.lineJoin = 'round';
  let key = -1;
  let open = false;
  let havePrevious = false;
  const first = trail.count - total;
  for (let n = first; n < trail.count; n += 1) {
    const i = n % TRAIL_CAP;
    const t = trail.t[i];
    if (t < cutoff) { havePrevious = false; continue; }
    const source = trail.source[i];
    if (!renderer.projectAngles(trail.yaw[i], trail.pitch[i], SCREEN)) { havePrevious = false; continue; }
    if (havePrevious) {
      const shade = Math.min(TRAIL_SHADES - 1, Math.max(0, Math.floor(((t - cutoff) / TRAIL_WINDOW_MS) * TRAIL_SHADES)));
      const next = source * TRAIL_SHADES + shade;
      if (next !== key) {
        // One connected polyline per shade: far fewer shapes for the rasteriser
        // than a separate two-point stroke for every step.
        if (open) overlayCtx.stroke();
        overlayCtx.beginPath();
        overlayCtx.globalAlpha = (0.72 * (shade + 0.5)) / TRAIL_SHADES;
        overlayCtx.strokeStyle = TRAIL_INK[source];
        overlayCtx.moveTo(SCREEN_B[0], SCREEN_B[1]);
        key = next;
        open = true;
      }
      overlayCtx.lineTo(SCREEN[0], SCREEN[1]);
    } else if (open) {
      overlayCtx.stroke();
      open = false;
      key = -1;
    }
    SCREEN_B[0] = SCREEN[0]; SCREEN_B[1] = SCREEN[1];
    havePrevious = true;
  }
  if (open) overlayCtx.stroke();
  overlayCtx.globalAlpha = 1;
}

function updateMarker() {
  if (!run || !run.marker || !renderer.projectToScreenInto(run.marker, SCREEN)) {
    ui.setMarker(false, 0, 0);
    return;
  }
  ui.setMarker(true, SCREEN[0], SCREEN[1]);
}

function updateHud(now, force = false) {
  if (!force && now - hudAt < 100) return;
  hudAt = now;
  const diagnostics = input.diagnostics(now);
  const recorder = run.recorder;
  const counting = run.phase === 'countdown';
  const remaining = counting
    ? String(run.clock.countdownSeconds(now))
    : (run.clock.remainingMs(now) / 1000).toFixed(1);

  // The median only changes when a hit lands; do not re-sort it ten times a second.
  if (run.hud.hits !== recorder.hitTimes.length) {
    run.hud.hits = recorder.hitTimes.length;
    run.hud.median = recorder.hitTimes.length ? percentile(recorder.hitTimes, 0.5).toFixed(0) : '--';
  }

  // A decaying peak, so an idle hand does not read as a dead mouse.
  run.peakHz = Math.max(diagnostics.packetHz, run.peakHz * 0.95);

  let inputLabel = diagnostics.unadjusted ? 'raw counts' : 'OS-scaled';
  if (diagnostics.fractionalCounts) inputLabel += ' · fractional';

  const cs2 = rpcToCs2(run.settings.radiansPerCount, run.settings.mYaw);
  const attempt = run.engagement ? run.engagement.attempt : null;

  ui.updateHud({
    packetHz: Math.round(run.peakHz),
    inputLabel,
    inputKind: diagnostics.unadjusted ? 'ok' : 'warn',
    sidecarLabel: link.ready ? `${run.settings.plannerInterval} ms planner` : 'model off',
    sidecarKind: link.ready ? 'ok' : (run.assistEnabled ? 'bad' : ''),
    remaining,
    counting,
    scenarioName: run.scenario.name,
    mode: run.mode,
    modeLabel: run.mode === 'abcurves' ? 'ABCurves assist' : 'Human only',
    score: recorder.score,
    accuracy: recorder.shots ? `${((recorder.hits / recorder.shots) * 100).toFixed(0)}%` : '--',
    medianTtk: run.hud.median,
    seam: run.seamNote,
    a: Boolean(attempt && attempt.onsetMs != null) || run.intent.moving,
    b: Boolean(run.playback && run.playback.synced),
    c: Boolean(run.playback && run.playback.synced && run.inside),
    // cm/360 only when the player actually supplied their DPI (cm/360 source);
    // otherwise counts/360, which is true at any DPI — same rule as the readout.
    build: `CS2 ${cs2.toFixed(2)} · ${run.settings.dpiKnown
      ? `${camera.cmPer360(run.settings.dpi).toFixed(1)} cm/360 `
      : `${Math.round((2 * Math.PI) / run.settings.radiansPerCount).toLocaleString('en-US')} ct/360 `}`
      + `· ${(run.fovDeg ?? run.settings.horizontalFovDeg).toFixed(0)}° FOV`
      + (renderer.scale < 1 ? ` · ${Math.round(renderer.scale * 100)}% render` : ''),
  });
}

/** One 250 Hz row of the play log: camera, error to the focused target, who is driving. */
function logTrack(now, force = false) {
  const focus = run.assistTarget ?? run.intent.candidate ?? run.engagement?.candidate ?? null;
  let relX = NaN;
  let relY = NaN;
  let radius = NaN;
  if (focus && run.field.targets.indexOf(focus) >= 0) {
    relTo(focus, REL); relX = REL[0]; relY = REL[1]; radius = radiusCountsOf(focus);
  }
  const playback = run.playback;
  run.log.track(now - run.startedAt, camera.yaw, camera.pitch, relX, relY, radius,
    playback ? (playback.synced ? 1 : 2) : 0, force);
}

/**
 * Slow machines: if frames keep arriving well under 45 fps, render the 3D
 * scene at a lower internal resolution (the crosshair, trail and HUD stay
 * sharp). It only ever steps down during a run and starts fresh on the next.
 */
function governResolution(dtMs) {
  const slow = run.slow;
  if (!run.settings.adaptiveResolution || slow.locked) return;
  slow.frames += 1;
  slow.total += Math.min(dtMs, 100);
  if (slow.frames < 45) return;
  const mean = slow.total / slow.frames;
  slow.frames = 0; slow.total = 0;
  if (slow.before && mean > slow.before * 0.9) {
    // Fewer pixels did not buy frames: the limit is the display or the CPU,
    // not the fill rate. Put the sharpness back and stop trying.
    renderer.scale = slow.restore;
    slow.locked = true;
    run.log.event(run.lastFrame - run.startedAt, 'render-scale', renderer.scale, 'restored');
    return;
  }
  slow.before = 0;
  if (mean > 22) {
    const previous = renderer.scale;
    if (renderer.stepDown()) {
      slow.before = mean; slow.restore = previous;
      run.log.event(run.lastFrame - run.startedAt, 'render-scale', renderer.scale);
    }
  }
}

function frame() {
  // RAF's callback timestamp can predate a click processed immediately before
  // this callback. Use the same monotonic clock as input and shooting so a
  // frame cannot rewind targets or planner playback behind that click.
  const now = performance.now();
  requestAnimationFrame(frame);
  const frameDt = lastFrameAt ? now - lastFrameAt : 16.7;
  lastFrameAt = now;

  pauseStalledRun(now);
  // The deadline is authoritative even between animation frames. Do not
  // advance targets, apply old samples or spawn an attempt after it expires.
  if (run?.clock.expired(now)) finishRun(now, 'complete');

  const active = Boolean(run) && (run.phase === 'running' || run.phase === 'countdown');
  if (!active) {
    // Behind the menu nothing moves: draw the arena once, then leave the GPU
    // (and the menu's backdrop blur) alone until something actually changes.
    if (sceneDirty) {
      sceneDirty = false;
      renderer.render(camera, run ? run.field.targets : [], { horizontalFovDeg: currentFovDeg(run ? run.settings : null) });
      drawOverlay(now);
      updateMarker();
    }
    return;
  }

  // Moving targets reach the current presentation timestamp before input or
  // model ticks are evaluated, so hit tests and landing error are never a
  // frame stale.
  const fovDeg = currentFovDeg(run.settings);
  const dtMs = Math.min(250, now - run.lastFrame);
  run.lastFrame = now;
  run.fovDeg = fovDeg;
  run.field.setWindow(spawnWindow(fovDeg, renderer.aspect));
  if (run.phase === 'running') {
    run.field.advance(dtMs / 1000);
    run.log.frame(frameDt, now - run.startedAt);
    governResolution(frameDt);
  }
  run.targetStateAtMs = now;

  input.flush(now);
  if (!run) return; // a flush can end the run (pointer lock lost)

  if (run.clock.startIfReady(now)) {
    run.nextSpawnAt = now;
    updateHud(now, true);
  }
  if (run.phase === 'running') {
    stepPlayback(now);
    stepScenario(now);
    logTrack(now);
  }

  const targets = run.field.targets;
  const focused = run.assistTarget ?? run.intent.candidate ?? run.engagement?.candidate ?? null;
  for (let i = 0; i < targets.length; i += 1) {
    const target = targets[i];
    relTo(target, REL);
    const inside = Math.hypot(REL[0], REL[1]) <= radiusCountsOf(target);
    target.glow = (inside ? 0.5 : 0) + (focused === target ? 0.18 : 0);
  }
  renderer.render(camera, targets, { horizontalFovDeg: fovDeg });
  // Remember what was just drawn: the planner is only ever shown these poses,
  // never the field's newer, not-yet-rendered simulation state.
  const presentedAt = performance.now();
  for (let i = 0; i < targets.length; i += 1) targets[i].present(presentedAt);
  if (run.phase === 'running' && run.playback && run.playback.synced && run.assistTarget) {
    link.observe(observationOf(run.assistTarget, presentedAt));
  }
  drawOverlay(now);
  updateMarker();
  updateHud(now);
}

function pauseStalledRun(now) {
  if (!run || run.phase !== 'running' || now - run.lastFrame <= STALL_PAUSE_MS) return false;
  // Freeze at the last presented frame; the unavailable interval is not
  // counted as aim time.
  run.log.event(run.lastFrame - run.startedAt, 'stall-pause', Math.round(now - run.lastFrame));
  onLockChange(false, run.lastFrame);
  if (document.pointerLockElement) document.exitPointerLock();
  return true;
}

requestAnimationFrame(frame);

// Test and tuning hook. Read-only views of live state for automated play.
globalThis.__abcTest = {
  get run() { return run; }, camera, link, input, ui, renderer, review,
  get lastRecorder() { return lastRecorder; },
};

// ---------------------------------------------------------------- export

async function saveSession() {
  if (!lastRecorder) {
    ui.toast('No run recorded yet.');
    return;
  }
  const payload = {
    ...lastRecorder.toJSON(),
    label: `${lastRecorder.scenarioId}-${lastRecorder.mode}-seed${lastRecorder.seed}`,
    telemetry_csv: lastRecorder.toCsv(),
  };
// JSON includes both session metadata and the complete simulated 1 ms log.
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${lastRecorder.runId}.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  ui.toast(`Downloaded ${lastRecorder.runId}.json`);

}

function downloadPlayLog() {
  if (!review.count) {
    ui.toast('Play a run first — the log records every run since this page was opened.');
    return;
  }
  const blob = new Blob([JSON.stringify(review.export(BUILD))], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  anchor.href = url;
  anchor.download = `abcurves-play-log-${stamp}.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  ui.toast(`Play log saved · ${review.count} run${review.count === 1 ? '' : 's'}`);
}

function downloadCsv() {
  if (!lastRecorder) {
    ui.toast('No run recorded yet.');
    return;
  }
  const blob = new Blob([lastRecorder.toCsv()], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `${lastRecorder.runId}.csv`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
