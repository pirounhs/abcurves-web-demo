// Scenario definitions and the target field.
//
// Distances, radii and speeds are in UNITS, where one unit is one mouse count
// at the PHALM-R capture sensitivity (0.00125 rad/count) -- the ranges below
// are exactly the ones the ABCurves dataset was captured with.
//
// How a unit turns into an angle is the caller's choice (see `unitRadFor`):
//
//   angular      one unit is a fixed 0.0716 deg.  The arena looks identical at
//                every sensitivity and only your hand travel changes, which is
//                how a real game behaves.  Away from the capture sensitivity
//                the count-space geometry leaves what ABCurves has seen.
//   count-locked one unit is one of *your* counts.  Hand travel stays exactly
//                in-distribution at any sensitivity, and the arena shrinks or
//                grows to pay for it.

import { forwardFromYawPitch, randRange, vec3, wrapPi } from './math.js';
import { UNIT_RAD } from './sensitivity.js';
import { advanceReflectedAxis } from './trajectory.js';

export { advanceReflectedAxis } from './trajectory.js';

export const SHELL_DISTANCE = 26;
export const YAW_WINDOW = (62 * Math.PI) / 180;
export const PITCH_WINDOW = (27 * Math.PI) / 180;

/**
 * Keep spawns inside the lens.  Targets are placed by angle, so a wide travel
 * range on a narrow lens would otherwise put them off screen entirely.
 */
export function spawnWindow(horizontalFovDeg, aspect) {
  const half = (horizontalFovDeg * Math.PI) / 360;
  const halfVertical = Math.atan(Math.tan(half) / aspect);
  return {
    yaw: Math.min(YAW_WINDOW, Math.max(0.05, half - 0.06)),
    pitch: Math.min(PITCH_WINDOW, Math.max(0.04, halfVertical - 0.06)),
  };
}

const HOT = [1.0, 0.42, 0.16];
const COOL = [0.24, 0.78, 0.98];

// Sizes sit at the large end of what an aim trainer shows on purpose: the
// Continuous Planner learned to stop on targets a few degrees across, and the
// assist additionally presents each target to the planner at that trained
// scale (see `modelGain` in main.js), so small balls land as surely as big ones.
export const SCENARIOS = [
  {
    id: 'gridshot',
    name: 'Gridshot',
    blurb: 'Three targets alive at once. Flick to any of them: the assist takes the one you go for.',
    feature: 'multi',
    featureLabel: 'Multi-lock',
    concurrent: 3,
    distUnits: [90, 420],
    radiusUnits: [28, 38],
    timeoutMs: 0,
    color: HOT,
  },
  {
    id: 'flick',
    name: 'Flick',
    blurb: 'One still target at a time, near or far. The cleanest look at the handoff.',
    concurrent: 1,
    distUnits: [60, 480],
    radiusUnits: [16, 30],
    timeoutMs: 1800,
    color: HOT,
  },
  {
    id: 'strafe',
    name: 'Strafe',
    blurb: 'One target drifting across the wall. The planner lands on it, then follows until you click.',
    feature: 'motion',
    featureLabel: 'Tracking',
    concurrent: 1,
    distUnits: [100, 420],
    radiusUnits: [20, 32],
    timeoutMs: 2600,
    color: COOL,
    speedUnits: [90, 240],
  },
  {
    id: 'swarm',
    name: 'Swarm',
    blurb: 'Three drifting targets. Choosing, landing and following, all at once.',
    feature: 'motion',
    featureLabel: 'Everything',
    concurrent: 3,
    distUnits: [90, 420],
    radiusUnits: [26, 36],
    timeoutMs: 0,
    color: COOL,
    speedUnits: [50, 150],
  },
];

// Scenario ids from earlier builds, so a stored choice still opens something sensible.
const LEGACY_SCENARIOS = { micro: 'flick' };

export function scenarioById(id) {
  const known = LEGACY_SCENARIOS[id] ?? id;
  return SCENARIOS.find((scenario) => scenario.id === known) ?? SCENARIOS[0];
}

let nextTargetId = 1;
const SEEN = 32; // presented frames remembered per target

export class Target {
  constructor(yaw, pitch, radiusUnits, scenario, rng, unitRad) {
    this.id = nextTargetId++;
    this.yaw = yaw;
    this.pitch = pitch;
    this.radiusUnits = radiusUnits;
    this.position = vec3();
    this.radius = 0;
    this.color = scenario.color;
    this.glow = 0;
    this.spawnedAt = 0;
    this.velYaw = 0;
    this.velPitch = 0;
    this.radiusRad = 0;
    // The last few presented poses, so the planner can be shown the target as
    // it was a moment ago (see "Tracking delay") instead of as it is.
    this.seenAt = new Float64Array(SEEN);
    this.seenYaw = new Float32Array(SEEN);
    this.seenPitch = new Float32Array(SEEN);
    this.seen = 0;
    if (scenario.speedUnits) {
      const speed = randRange(rng, scenario.speedUnits[0], scenario.speedUnits[1]);
      const heading = rng() * Math.PI * 2;
      this.velYaw = speed * Math.cos(heading);
      this.velPitch = speed * Math.sin(heading) * 0.45;
    }
    this.refresh(unitRad ?? UNIT_RAD);
  }

  /** Recompute world position/radius from the angular pose. */
  refresh(unitRad) {
    forwardFromYawPitch(this.position, this.yaw, this.pitch);
    this.position[0] *= SHELL_DISTANCE;
    this.position[1] *= SHELL_DISTANCE;
    this.position[2] *= SHELL_DISTANCE;
    this.radiusRad = this.radiusUnits * unitRad;
    this.radius = SHELL_DISTANCE * Math.sin(this.radiusRad);
  }

  /** Remember the pose that was just drawn. */
  present(atMs) {
    const i = this.seen % SEEN;
    this.seenAt[i] = atMs; this.seenYaw[i] = this.yaw; this.seenPitch[i] = this.pitch;
    this.seen += 1;
  }

  /**
   * The drawn pose at wall time `atMs`, linearly interpolated between frames.
   * Writes [yaw, pitch, capturedAtMs] into `out`. Never extrapolates.
   */
  seenPose(atMs, out) {
    const n = Math.min(this.seen, SEEN);
    if (n === 0) { out[0] = this.yaw; out[1] = this.pitch; out[2] = atMs; return out; }
    let newer = (this.seen - 1) % SEEN;
    if (atMs >= this.seenAt[newer]) {
      out[0] = this.seenYaw[newer]; out[1] = this.seenPitch[newer]; out[2] = this.seenAt[newer];
      return out;
    }
    for (let k = 1; k < n; k += 1) {
      const older = (this.seen - 1 - k) % SEEN;
      if (atMs >= this.seenAt[older]) {
        const span = this.seenAt[newer] - this.seenAt[older];
        const f = span > 0 ? (atMs - this.seenAt[older]) / span : 0;
        out[0] = this.seenYaw[older] + wrapPi(this.seenYaw[newer] - this.seenYaw[older]) * f;
        out[1] = this.seenPitch[older] + (this.seenPitch[newer] - this.seenPitch[older]) * f;
        out[2] = atMs;
        return out;
      }
      newer = older;
    }
    out[0] = this.seenYaw[newer]; out[1] = this.seenPitch[newer]; out[2] = this.seenAt[newer];
    return out;
  }

  /** Pose and physical angular velocity after `dtSeconds`, including bounces. */
  predictPose(dtSeconds, unitRad, window) {
    const yawState = advanceReflectedAxis(
      wrapPi(this.yaw), this.velYaw * unitRad, window.yaw, dtSeconds,
    );
    const pitchState = advanceReflectedAxis(
      this.pitch, this.velPitch * unitRad, window.pitch, dtSeconds,
    );
    return {
      yaw: yawState.position,
      pitch: pitchState.position,
      velYawRad: yawState.velocity,
      velPitchRad: pitchState.velocity,
    };
  }

  advance(dtSeconds, unitRad, window) {
    if (!this.velYaw && !this.velPitch) return;
    const pose = this.predictPose(dtSeconds, unitRad, window);
    this.yaw = pose.yaw;
    this.pitch = pose.pitch;
    this.velYaw = pose.velYawRad / unitRad;
    this.velPitch = pose.velPitchRad / unitRad;
    this.refresh(unitRad);
  }
}

export class TargetField {
  constructor(scenario, rng, unitRad, window = null) {
    this.scenario = scenario;
    this.rng = rng;
    this.unitRad = unitRad;
    this.window = window ?? { yaw: YAW_WINDOW, pitch: PITCH_WINDOW };
    this.targets = [];
  }

  /** The lens can change mid-run; keep spawns and bounces inside it. */
  setWindow(window) {
    this.window = window;
  }

  clear() {
    this.targets.length = 0;
  }

  /**
   * Sample one target `distUnits` away from `anchor` (the previous target's
   * pose, not the live camera) so that a seed fully determines the target
   * sequence and the two modes can be compared on identical spawns.
   */
  spawn(anchor, nowMs) {
    const scenario = this.scenario;
    const rng = this.rng;
    const window = this.window;
    const radiusUnits = randRange(rng, scenario.radiusUnits[0], scenario.radiusUnits[1]);
    let chosen = null;
    for (let attempt = 0; attempt < 128; attempt += 1) {
      const distance = randRange(rng, scenario.distUnits[0], scenario.distUnits[1]);
      const heading = rng() * Math.PI * 2;
      const yaw = wrapPi(anchor.yaw + distance * Math.cos(heading) * this.unitRad);
      const pitch = anchor.pitch + distance * Math.sin(heading) * this.unitRad;
      if (Math.abs(yaw) > window.yaw || Math.abs(pitch) > window.pitch) continue;
      if (!this._clearOf(yaw, pitch, radiusUnits)) continue;
      chosen = { yaw, pitch };
      break;
    }
    if (!chosen) {
      // Fall back to anywhere legal rather than starving the scenario.
      chosen = {
        yaw: randRange(rng, -window.yaw, window.yaw),
        pitch: randRange(rng, -window.pitch, window.pitch),
      };
    }
    const target = new Target(chosen.yaw, chosen.pitch, radiusUnits, scenario, rng, this.unitRad);
    target.spawnedAt = nowMs;
    this.targets.push(target);
    return target;
  }

  _clearOf(yaw, pitch, radiusUnits) {
    for (const other of this.targets) {
      const dYaw = wrapPi(yaw - other.yaw) / this.unitRad;
      const dPitch = (pitch - other.pitch) / this.unitRad;
      const separation = Math.hypot(dYaw, dPitch);
      if (separation < 1.8 * (radiusUnits + other.radiusUnits)) return false;
    }
    return true;
  }

  remove(target) {
    const index = this.targets.indexOf(target);
    if (index >= 0) this.targets.splice(index, 1);
  }

  advance(dtSeconds) {
    for (const target of this.targets) target.advance(dtSeconds, this.unitRad, this.window);
  }

  /** Nearest target hit by the aim ray, using count-space containment. */
  pick(camera) {
    let best = null;
    let bestDistance = Infinity;
    const rel = [0, 0];
    for (let i = 0; i < this.targets.length; i += 1) {
      const target = this.targets[i];
      camera.targetRelCounts(target.position, rel);
      const distance = Math.hypot(rel[0], rel[1]);
      const radius = camera.angularRadiusCounts(target.position, target.radius);
      if (distance <= radius && distance < bestDistance) {
        bestDistance = distance;
        best = target;
      }
    }
    return best ? { target: best, offsetCounts: bestDistance } : null;
  }
}
