// Sensitivity and projection.
//
// Everything downstream speaks one number: radians turned per mouse count.
// Source-engine games (CS2, CS:GO) define that as `sensitivity * m_yaw`
// degrees per count, where m_yaw defaults to 0.022.  It does NOT depend on
// DPI -- DPI only decides how far your hand travels for those counts, which is
// why cm/360 needs it and the 1:1 match does not.
//
//     rad/count = sens * m_yaw * pi/180
//
// A true 1:1 match needs BOTH halves: the same radians per count *and* the
// same radians per pixel.  Sensitivity alone is only half of feel -- what your
// hand actually reads is pixels per count, which is `rad/count * focal`, and
// focal comes from the lens.  So the FOV here is matched to CS2's projection
// and is never derived from the sensitivity.

export const CAPTURE_RPC = 0.00125; // PHALM-R capture default, rad/count
export const CS2_M_YAW = 0.022; // degrees per count at sensitivity 1
export const CS2_DEFAULT_FOV = 90; // fov_cs_debug, horizontal at 4:3

// The union of every rpc the source boxes can legitimately express (cm/360 at
// 100 DPI reaches 0.16; the raw box floor is 2e-5, cm/360 at 32k DPI 2.5e-6).
// A stored value outside this band is corrupt, not a preference.
export const RPC_LIMITS = [2.4e-6, 0.16];

const BASE_ASPECT = 4 / 3;

/**
 * Games, by the only thing that distinguishes them: degrees turned per count
 * at sensitivity 1.  Valorant's 0.07 is why its sensitivity reads 3.18x lower
 * than CS2's for the same hand movement.
 */
export const GAMES = [
  {
    id: 'cs2',
    name: 'Counter-Strike 2',
    short: 'CS2',
    degPerCount: CS2_M_YAW,
    step: 0.05,
    max: 20,
    accent: '#f0a02a',
    note: 'sensitivity × m_yaw 0.022',
  },
  {
    id: 'valorant',
    name: 'VALORANT',
    short: 'Valorant',
    degPerCount: 0.07,
    step: 0.01,
    max: 6,
    accent: '#ff4655',
    note: 'sensitivity × 0.07',
  },
];

export function gameById(id) {
  return GAMES.find((game) => game.id === id) ?? GAMES[0];
}

export function gameToRpc(sensitivity, gameId = 'cs2') {
  return (sensitivity * gameById(gameId).degPerCount * Math.PI) / 180;
}

export function rpcToGame(rpc, gameId = 'cs2') {
  return (rpc * 180) / Math.PI / gameById(gameId).degPerCount;
}

export function rpcToCs2(rpc, mYaw = CS2_M_YAW) {
  return (rpc * 180) / Math.PI / mYaw;
}

export function cmPer360(rpc, dpi) {
  return ((Math.PI * 2) / rpc / dpi) * 2.54;
}

export function cmPer360ToRpc(cm, dpi) {
  return (Math.PI * 2) / ((cm / 2.54) * dpi);
}

/**
 * Source's Hor+ projection: `fov` is the horizontal angle at 4:3 and widens
 * for wider displays, keeping the vertical angle fixed.  fov 90 at 16:9 is
 * 106.26 deg horizontal / 73.74 deg vertical -- what CS2 actually renders.
 */
export function sourceHorizontalFovDeg(fovCsDebug = CS2_DEFAULT_FOV, aspect = 16 / 9) {
  const halfBase = Math.tan((fovCsDebug * Math.PI) / 360);
  return (2 * Math.atan((halfBase * aspect) / BASE_ASPECT) * 180) / Math.PI;
}

/** Resolve the display settings into one horizontal FOV for this aspect. */
export function resolveHorizontalFovDeg(settings, aspect) {
  if (settings.fovMode === 'custom') return settings.customFovDeg;
  return sourceHorizontalFovDeg(settings.fovCsDebug, aspect);
}

/** Screen pixels a single mouse count moves the crosshair at screen centre. */
export function pixelsPerCount(rpc, horizontalFovDeg, widthPx) {
  const focal = widthPx / 2 / Math.tan((horizontalFovDeg * Math.PI) / 360);
  return focal * rpc;
}

// Scenario geometry is authored in *units*, and one unit is one mouse count at
// the capture sensitivity.  In angular mode a unit is therefore a fixed angle
// (0.0716 deg) no matter what sensitivity you play at -- the arena looks the
// same and only the hand travel changes, exactly like a real game.  In
// count-locked mode a unit is one of *your* counts, which pins the hand travel
// to what ABCurves was trained on and shrinks the arena instead.
export const UNIT_RAD = CAPTURE_RPC;
export const TRAINED_TRAVEL_COUNTS = [40, 500];
export const TRAINED_RADIUS_COUNTS = [8, 40];

/** Radians one scenario unit is worth under the chosen target geometry. */
export function unitRadFor(geometry, rpc) {
  return geometry === 'counts' ? rpc : UNIT_RAD;
}

/**
 * How far the live geometry sits from the distribution ABCurves was trained
 * on.  In count-locked mode this is always 1.  In angular mode it is the ratio
 * of your counts to capture counts -- play at half the capture sensitivity and
 * every flick is twice as many counts as anything the model has seen.
 */
export function distribution(geometry, rpc, scenario) {
  const scale = geometry === 'counts' ? 1 : UNIT_RAD / rpc;
  const travel = [scenario.distUnits[0] * scale, scenario.distUnits[1] * scale];
  const radius = [scenario.radiusUnits[0] * scale, scenario.radiusUnits[1] * scale];
  const inBand = travel[0] >= TRAINED_TRAVEL_COUNTS[0] * 0.75
    && travel[1] <= TRAINED_TRAVEL_COUNTS[1] * 1.25
    && radius[1] <= TRAINED_RADIUS_COUNTS[1] * 1.25;
  // Leaving the band by a third is a footnote; leaving it by 4x is the reason
  // the assist stops landing.
  const severe = scale < 0.7 || scale > 1.45;
  return { scale, travel, radius, inBand, severe };
}

/** Everything the settings panel needs to describe one sensitivity. */
export function describe(rpc, dpi, scenario, options = {}) {
  const geometry = options.geometry ?? 'angular';
  const fovDeg = options.horizontalFovDeg ?? sourceHorizontalFovDeg();
  const widthPx = options.widthPx ?? 1920;
  const description = {
    rpc,
    degPerCount: (rpc * 180) / Math.PI,
    cs2: rpcToCs2(rpc),
    cm360: cmPer360(rpc, dpi),
    countsPer360: (Math.PI * 2) / rpc,
    ratioToCapture: rpc / CAPTURE_RPC,
    horizontalFovDeg: fovDeg,
    pixelsPerCount: pixelsPerCount(rpc, fovDeg, widthPx),
  };
  if (scenario) {
    const unitRad = unitRadFor(geometry, rpc);
    description.minTargetDeg = (scenario.distUnits[0] * unitRad * 180) / Math.PI;
    description.maxTargetDeg = (scenario.distUnits[1] * unitRad * 180) / Math.PI;
    description.minRadiusDeg = (scenario.radiusUnits[0] * unitRad * 180) / Math.PI;
    description.distribution = distribution(geometry, rpc, scenario);
  }
  return description;
}

