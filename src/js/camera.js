// The count-space camera.
//
// Mouse counts drive yaw and pitch linearly: yaw += dx * radiansPerCount and
// pitch -= dy * radiansPerCount.  That makes the (yaw, pitch) plane *exactly*
// the 2D count plane ABCurves was trained on, so a 3D target reduces to a
// count-space offset and a count-space radius with no approximation beyond
// the usual FPS yaw/pitch convention itself.

import { clamp, forwardFromYawPitch, vec3, wrapPi, yawPitchOf } from './math.js';

export const PITCH_LIMIT = Math.PI / 2 - 0.05;

export class CountCamera {
  constructor(options = {}) {
    this.radiansPerCount = options.radiansPerCount ?? 0.00125;
    this.eye = vec3(0, 0, 0);
    this.yaw = 0;
    this.pitch = 0;
    this._forward = vec3(0, 0, -1);
    this._scratch = vec3();
  }

  reset(yaw = 0, pitch = 0) {
    this.yaw = yaw;
    this.pitch = pitch;
  }

  applyCounts(dx, dy) {
    this.yaw = wrapPi(this.yaw + dx * this.radiansPerCount);
    this.pitch = clamp(this.pitch - dy * this.radiansPerCount, -PITCH_LIMIT, PITCH_LIMIT);
  }

  /** Stop an assisted stream instead of silently clipping its native motion. */
  applyPlannerCounts(dx, dy) {
    const pitch = this.pitch - dy * this.radiansPerCount;
    if (!Number.isFinite(dx) || !Number.isFinite(pitch) || Math.abs(pitch) > PITCH_LIMIT) return false;
    this.applyCounts(dx, dy);
    return true;
  }

  /** Undo an already-applied count sum (used when B is confirmed a few ms late). */
  rewindCounts(dx, dy) {
    this.applyCounts(-dx, -dy);
  }

  forward() {
    return forwardFromYawPitch(this._forward, this.yaw, this.pitch);
  }

  /** Signed count offset that would put the crosshair on `position`. */
  targetRelCounts(position, out = [0, 0]) {
    const dx = position[0] - this.eye[0];
    const dy = position[1] - this.eye[1];
    const dz = position[2] - this.eye[2];
    this._scratch[0] = dx;
    this._scratch[1] = dy;
    this._scratch[2] = dz;
    const { yaw, pitch } = yawPitchOf(this._scratch);
    out[0] = wrapPi(yaw - this.yaw) / this.radiansPerCount;
    out[1] = -(pitch - this.pitch) / this.radiansPerCount;
    return out;
  }

  /** Angular radius of a sphere, expressed in mouse counts. */
  angularRadiusCounts(position, worldRadius) {
    const distance = Math.hypot(
      position[0] - this.eye[0],
      position[1] - this.eye[1],
      position[2] - this.eye[2],
    );
    if (distance <= worldRadius) return Number.POSITIVE_INFINITY;
    return Math.asin(clamp(worldRadius / distance, -1, 1)) / this.radiansPerCount;
  }

  /** World point reached by moving `dx, dy` counts from an explicit pose. */
  pointFromCountsAt(yaw, pitch, dx, dy, distance, out = vec3()) {
    const y = yaw + dx * this.radiansPerCount;
    const p = clamp(pitch - dy * this.radiansPerCount, -PITCH_LIMIT, PITCH_LIMIT);
    forwardFromYawPitch(out, y, p);
    out[0] = this.eye[0] + out[0] * distance;
    out[1] = this.eye[1] + out[1] * distance;
    out[2] = this.eye[2] + out[2] * distance;
    return out;
  }

  /** World point reached by moving `dx, dy` counts from the current aim. */
  pointFromCounts(dx, dy, distance, out = vec3()) {
    return this.pointFromCountsAt(this.yaw, this.pitch, dx, dy, distance, out);
  }

  /** cm/360 for a given mouse DPI, the way players actually compare sensitivity. */
  cmPer360(dpi) {
    const countsPer360 = (Math.PI * 2) / this.radiansPerCount;
    return (countsPer360 / dpi) * 2.54;
  }
}
