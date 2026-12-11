// Deterministic reflected motion shared by the live target field and the
// ABCurves worker's moving-target intercept planner.

function positiveModulo(value, modulus) {
  const remainder = value % modulus;
  return remainder < 0 ? remainder + modulus : remainder;
}

/**
 * Move one coordinate inside [-limit, limit], reflecting at either edge.
 * Negative time is supported so a B timestamp confirmed a few milliseconds
 * late can still recover the pose that existed at that exact instant.
 *
 * The unfolded path is a straight line with a 4*limit period; folding that
 * line into a triangle wave makes any number of wall bounces constant-time.
 */
export function advanceReflectedAxis(position, velocity, limit, seconds) {
  const bound = Math.max(0, Number(limit));
  if (!Number.isFinite(position) || !Number.isFinite(velocity)
      || !Number.isFinite(bound) || !Number.isFinite(seconds)) {
    throw new Error('Reflected motion requires finite values');
  }
  if (bound <= 0) return { position: 0, velocity: 0 };

  let p = Math.max(-bound, Math.min(bound, position));
  let v = velocity;
  if (Math.abs(v) < 1e-12 || Math.abs(seconds) < 1e-12) {
    return { position: p, velocity: v };
  }

  // A target can begin exactly on a wall after a resize. Normalize an outward
  // state to the physically equivalent post-bounce inward state first.
  const epsilon = Math.max(1e-12, bound * 1e-12);
  if ((p >= bound - epsilon && v > 0) || (p <= -bound + epsilon && v < 0)) v = -v;

  const span = 2 * bound;
  const period = 2 * span;
  const phase = positiveModulo((p + bound) + v * seconds, period);
  const folded = phase <= span ? phase : period - phase;
  p = folded - bound;

  let nextVelocity;
  if (folded <= epsilon) {
    nextVelocity = Math.abs(v); // inward from the left wall
  } else if (span - folded <= epsilon) {
    nextVelocity = -Math.abs(v); // inward from the right wall
  } else {
    nextVelocity = phase < span ? v : -v;
  }

  return {
    position: Math.max(-bound, Math.min(bound, p)),
    velocity: nextVelocity,
  };
}
