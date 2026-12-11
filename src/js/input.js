// Raw mouse capture: pointer lock with unadjusted movement, then closed 1 ms count bins.
//
// The model's 1 ms numerical grid is separate from browser/device packet rate.
// These browser features preserve the best available displacement evidence:
//   * requestPointerLock({unadjustedMovement: true}) removes OS pointer
//     acceleration and the pointer-speed slider, so movementX/Y are counts.
//   * pointerrawupdate fires per input packet instead of once per frame, and
//     getCoalescedEvents() recovers packets that were merged while the main
//     thread was busy.
// The camera and telemetry retain the closed raw bins. Only planner history
// receives packet-aware preparation; no synthetic motion is applied to input.

import { InputPrefix } from './input-prefix.js';

const SUPPORTS_RAW_UPDATE = typeof window !== 'undefined' && 'onpointerrawupdate' in window;

export class RawMouseInput {
  /**
   * @param {(index:number, dx:number, dy:number, closedAtMs:number) => void} onBin
   */
  constructor(onBin, options = {}) {
    this.onBin = onBin;
    this.lagBins = options.lagBins ?? 2;
    this.originMs = 0;
    this.binIndex = 0;
    this.accX = 0;
    this.accY = 0;
    this.running = false;

    this.locked = false;
    this.unadjusted = false;
    this.source = SUPPORTS_RAW_UPDATE ? 'pointerrawupdate' : 'pointermove';
    this.usedCoalesced = false;
    this.lateSamples = 0;
    this.fractionalCounts = false;
    this._packetTimes = new Float64Array(512);
    this._packetCount = 0;
    this.prefix = new InputPrefix();
    this._listeners = [];

    this._onPointerEvent = this._onPointerEvent.bind(this);
    this._onLockChange = options.onLockChange ?? (() => {});
    this._boundLockChange = () => {
      this.locked = document.pointerLockElement !== null;
      if (!this.locked) this.reset();
      this._onLockChange(this.locked);
    };
    document.addEventListener('pointerlockchange', this._boundLockChange);
  }

  /** Begin a fresh 1 ms grid anchored at `nowMs`. */
  start(nowMs) {
    this.originMs = nowMs;
    this.binIndex = 0;
    this.accX = 0;
    this.accY = 0;
    this.lateSamples = 0;
    this._packetCount = 0;
    this.prefix.reset();
    this.running = true;
  }

  reset() {
    this.running = false;
    this.accX = 0;
    this.accY = 0;
  }

  attach(element) {
    const handler = this._onPointerEvent;
    const name = this.source;
    element.addEventListener(name, handler, { passive: true });
    this._listeners.push([element, name, handler]);
  }

  detach() {
    for (const [element, name, handler] of this._listeners) {
      element.removeEventListener(name, handler);
    }
    this._listeners.length = 0;
    document.removeEventListener('pointerlockchange', this._boundLockChange);
  }

  /**
   * Request pointer lock, preferring unadjusted (raw count) movement.
   * @returns {Promise<{locked:boolean, unadjusted:boolean, error?:string}>}
   */
  async requestLock(element) {
    const tryLock = (options) => {
      try {
        const result = element.requestPointerLock(options);
        return result && typeof result.then === 'function' ? result : Promise.resolve();
      } catch (error) {
        return Promise.reject(error);
      }
    };
    try {
      await tryLock({ unadjustedMovement: true });
      this.unadjusted = true;
      // pointerlockchange lands a task later; do not drop the first packets.
      this.locked = document.pointerLockElement !== null;
      return { locked: true, unadjusted: true };
    } catch (error) {
      try {
        await tryLock(undefined);
        this.unadjusted = false;
        this.locked = document.pointerLockElement !== null;
        return { locked: true, unadjusted: false, error: String(error && error.message) };
      } catch (fallbackError) {
        return { locked: false, unadjusted: false, error: String(fallbackError) };
      }
    }
  }

  _onPointerEvent(event) {
    if (!this.running || !this.locked) return;
    const totalX = event.movementX || 0;
    const totalY = event.movementY || 0;
    if (typeof event.getCoalescedEvents === 'function') {
      const coalesced = event.getCoalescedEvents();
      const n = coalesced ? coalesced.length : 0;
      if (n > 1) {
        let sumX = 0;
        let sumY = 0;
        for (let i = 0; i < n; i += 1) {
          sumX += coalesced[i].movementX || 0;
          sumY += coalesced[i].movementY || 0;
        }
        // Some engines report zeroed movement on coalesced events under
        // pointer lock; only trust them when they reconstruct the total.
        if (Math.abs(sumX - totalX) < 1e-6 && Math.abs(sumY - totalY) < 1e-6) {
          this.usedCoalesced = true;
          for (let i = 0; i < n; i += 1) {
            const item = coalesced[i];
            this._ingest(item.timeStamp, item.movementX || 0, item.movementY || 0);
          }
          return;
        }
      }
    }
    this._ingest(event.timeStamp, totalX, totalY);
  }

  _ingest(timeMs, dx, dy) {
    if (!Number.isFinite(timeMs) || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
    if (dx === 0 && dy === 0) return;
    if (!Number.isInteger(dx) || !Number.isInteger(dy)) this.fractionalCounts = true;
    this._packetTimes[this._packetCount % 512] = timeMs;
    this._packetCount += 1;
    const index = Math.floor(timeMs - this.originMs);
    const late = index < this.binIndex;
    if (late) {
      this.lateSamples += 1;
    } else {
      this._advanceTo(index);
    }
    this.accX += dx;
    this.accY += dy;
    this.prefix.push(timeMs, this.binIndex, dx, dy);
  }

  /**
   * The planner's 160-bin incoming history for a handoff made while closing
   * bin `closedIndex` (see InputPrefix.prepare). Written into `out`.
   */
  plannerPrefix(closedIndex, out, scaleX = 1, scaleY = 1) {
    return this.prefix.prepare(closedIndex + 1, this.originMs + closedIndex + 1, out, scaleX, scaleY);
  }

  /** Close every bin strictly below `index`, emitting silence across gaps. */
  _advanceTo(index) {
    while (this.binIndex < index) {
      const dx = this.accX;
      const dy = this.accY;
      this.accX = 0;
      this.accY = 0;
      const closed = this.binIndex;
      this.binIndex += 1;
      this.onBin(closed, dx, dy, this.originMs + closed + 1);
    }
  }

  /** Close every bin that is now safely in the past. */
  flush(nowMs) {
    if (!this.running) return;
    const index = Math.floor(nowMs - this.originMs) - this.lagBins;
    if (index > this.binIndex) this._advanceTo(index);
  }

  /** Observed browser event rate while moving, not a hardware polling claim. */
  packetRateHz(nowMs, windowMs = 250) {
    const cutoff = nowMs - windowMs;
    let count = 0;
    const oldest = Math.max(0, this._packetCount - 512);
    for (let i = this._packetCount - 1; i >= oldest; i -= 1) {
      if (this._packetTimes[i % 512] < cutoff) break;
      count += 1;
    }
    return (count * 1000) / windowMs;
  }

  diagnostics(nowMs) {
    return {
      locked: this.locked,
      unadjusted: this.unadjusted,
      source: this.source,
      coalesced: this.usedCoalesced,
      lateSamples: this.lateSamples,
      fractionalCounts: this.fractionalCounts,
      packetHz: Math.round(this.packetRateHz(nowMs)),
      isolated: typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated,
    };
  }
}

export { SUPPORTS_RAW_UPDATE };
