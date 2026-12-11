// Small self-contained math layer: no dependencies, column-major mat4.

export const TAU = Math.PI * 2;

export function clamp(value, low, high) {
  return value < low ? low : value > high ? high : value;
}

/** Wrap an angle into (-PI, PI]. */
export function wrapPi(angle) {
  let a = (angle + Math.PI) % TAU;
  if (a < 0) a += TAU;
  return a - Math.PI;
}

/** Deterministic 32-bit PRNG so both modes can replay the same target sequence. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randRange(rng, low, high) {
  return low + (high - low) * rng();
}

export function percentile(values, q) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (base + 1 < sorted.length) {
    return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
  }
  return sorted[base];
}

export function mean(values) {
  if (!values.length) return NaN;
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

// ---------------------------------------------------------------- vec3

export function vec3(x = 0, y = 0, z = 0) {
  return new Float32Array([x, y, z]);
}

export function normalize3(out, v) {
  const length = Math.hypot(v[0], v[1], v[2]) || 1;
  out[0] = v[0] / length;
  out[1] = v[1] / length;
  out[2] = v[2] / length;
  return out;
}

export function cross3(out, a, b) {
  const x = a[1] * b[2] - a[2] * b[1];
  const y = a[2] * b[0] - a[0] * b[2];
  const z = a[0] * b[1] - a[1] * b[0];
  out[0] = x;
  out[1] = y;
  out[2] = z;
  return out;
}

export function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

// ---------------------------------------------------------------- mat4

export function mat4() {
  const m = new Float32Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

export function perspective(out, fovyRad, aspect, near, far) {
  const f = 1 / Math.tan(fovyRad / 2);
  out.fill(0);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) / (near - far);
  out[11] = -1;
  out[14] = (2 * far * near) / (near - far);
  return out;
}

/** View matrix for an eye looking along yaw/pitch with world-up +Y. */
export function viewFromYawPitch(out, eye, yaw, pitch) {
  const cp = Math.cos(pitch);
  const fx = Math.sin(yaw) * cp;
  const fy = Math.sin(pitch);
  const fz = -Math.cos(yaw) * cp;
  // right = normalize(cross(forward, up))
  const rx = -fz;
  const rz = fx;
  const rl = Math.hypot(rx, rz) || 1;
  const nrx = rx / rl;
  const nrz = rz / rl;
  // up = cross(right, forward), with right = (nrx, 0, nrz)
  const ux = -nrz * fy;
  const uy = nrz * fx - nrx * fz;
  const uz = nrx * fy;

  out[0] = nrx;
  out[1] = ux;
  out[2] = -fx;
  out[3] = 0;
  out[4] = 0;
  out[5] = uy;
  out[6] = -fy;
  out[7] = 0;
  out[8] = nrz;
  out[9] = uz;
  out[10] = -fz;
  out[11] = 0;
  out[12] = -(nrx * eye[0] + nrz * eye[2]);
  out[13] = -(ux * eye[0] + uy * eye[1] + uz * eye[2]);
  out[14] = fx * eye[0] + fy * eye[1] + fz * eye[2];
  out[15] = 1;
  return out;
}

/** Unit forward vector for a yaw/pitch camera. */
export function forwardFromYawPitch(out, yaw, pitch) {
  const cp = Math.cos(pitch);
  out[0] = Math.sin(yaw) * cp;
  out[1] = Math.sin(pitch);
  out[2] = -Math.cos(yaw) * cp;
  return out;
}

/** Yaw/pitch of a direction vector, matching forwardFromYawPitch. */
export function yawPitchOf(direction) {
  const length = Math.hypot(direction[0], direction[1], direction[2]) || 1;
  const x = direction[0] / length;
  const y = direction[1] / length;
  const z = direction[2] / length;
  return { yaw: Math.atan2(x, -z), pitch: Math.asin(clamp(y, -1, 1)) };
}

/** Nearest positive ray-sphere intersection distance, or -1. */
export function raySphere(origin, dir, center, radius) {
  const ox = origin[0] - center[0];
  const oy = origin[1] - center[1];
  const oz = origin[2] - center[2];
  const b = ox * dir[0] + oy * dir[1] + oz * dir[2];
  const c = ox * ox + oy * oy + oz * oz - radius * radius;
  const disc = b * b - c;
  if (disc < 0) return -1;
  const root = Math.sqrt(disc);
  const near = -b - root;
  if (near >= 0) return near;
  const far = -b + root;
  return far >= 0 ? far : -1;
}
