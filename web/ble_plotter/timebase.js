/**
 * Per-pod mapping from IMU sample_index to host time (performance.now).
 *
 * Each software-sync exchange latches (sample_index, device_us) on the pod and
 * is timed at the browser as clientMid = t0 + rtt/2. Fitting
 *   hostMs = a * sampleIndex + b
 * gives the actual IMU period (a) and the intercept. Frame timestamps then
 * come from sample_index, not from BLE notify arrival (which is batched).
 *
 * Weight each sync point by 1/rtt^2 and reject asymmetric BLE queueing
 * spikes with min-RTT + MAD outlier filtering. When deviceMs is present,
 * compose (sample_index -> device_ms) with (device_ms -> host_ms) clamped to
 * physical crystal bounds [0.998, 1.002].
 */

const DEFAULT_MAX_POINTS = 16;
const DEFAULT_MAX_RTT_MS = 80;
const SLOPE_TOLERANCE = 2;

/**
 * Recover a 32-bit sample index when the sync characteristic still carries
 * a 16-bit seq (old firmware writes zeros in the pad at offset 18).
 * @param {number} wireSeq
 * @param {number} latestIndex
 */
export function extendSampleIndex(wireSeq, latestIndex) {
  const wire = wireSeq >>> 0;
  const latest = latestIndex >>> 0;
  if (wire > 0xffff) return wire;
  if (latest <= 0xffff) return wire;
  let full = ((latest & 0xffff0000) | (wire & 0xffff)) >>> 0;
  const delta = (full - latest) | 0;
  if (delta > 0x8000) full = (full - 0x10000) >>> 0;
  else if (delta < -0x8000) full = (full + 0x10000) >>> 0;
  return full;
}

/**
 * Weighted least-squares line y = a x + b. x is centered for stability
 * when sampleIndex is in the millions.
 * @param {{x:number,y:number,w:number}[]} points
 * @returns {{a:number,b:number}|null}
 */
export function weightedLinearFit(points) {
  if (!points.length) return null;
  let sw = 0;
  let sx = 0;
  let sy = 0;
  for (const p of points) {
    sw += p.w;
    sx += p.w * p.x;
    sy += p.w * p.y;
  }
  if (!(sw > 0)) return null;
  const mx = sx / sw;
  const my = sy / sw;
  if (points.length < 2) {
    return { a: 0, b: my - 0 * mx };
  }
  let sxx = 0;
  let sxy = 0;
  for (const p of points) {
    const dx = p.x - mx;
    sxx += p.w * dx * dx;
    sxy += p.w * dx * (p.y - my);
  }
  if (!(sxx > 1e-9)) return { a: 0, b: my };
  const a = sxy / sxx;
  return { a, b: my - a * mx };
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid];
  return 0.5 * (sorted[mid - 1] + sorted[mid]);
}

export class PodTimeBase {
  /**
   * @param {{nominalHz?:number,maxPoints?:number,maxRttMs?:number}} [opts]
   */
  constructor(opts = {}) {
    this.nominalHz = opts.nominalHz || 56;
    this.maxPoints = opts.maxPoints || DEFAULT_MAX_POINTS;
    this.maxRttMs = opts.maxRttMs || DEFAULT_MAX_RTT_MS;
    /** @type {{sampleIndex:number,hostMs:number,rttMs:number,w:number,deviceMs:number|null}[]} */
    this.points = [];
    this.a = 1000 / this.nominalHz;
    this.b = 0;
    this.ok = false;
    this.rmsMs = Infinity;
    this.lastRttMs = 0;
    this.fitCount = 0;
  }

  /** @param {number} hz */
  setNominalHz(hz) {
    if (hz > 0) this.nominalHz = hz;
    if (!this.ok) this.a = 1000 / this.nominalHz;
  }

  /**
   * @param {{sampleIndex:number,hostMs:number,rttMs:number,deviceMs?:number}} sample
   */
  observe(sample) {
    const rttMs = Math.max(0, Number(sample.rttMs) || 0);
    this.lastRttMs = rttMs;
    if (rttMs > this.maxRttMs) return this.snapshot();
    const sampleIndex = sample.sampleIndex >>> 0;
    const hostMs = Number(sample.hostMs);
    if (!Number.isFinite(hostMs)) return this.snapshot();
    const devRaw = Number(sample.deviceMs);
    const deviceMs = Number.isFinite(devRaw) && devRaw > 0 ? devRaw : null;
    /* Deep sleep reboots the pod, so sample_index restarts at 0. A backwards
     * jump bigger than two nominal periods is a new boot, not jitter. */
    const last = this.points[this.points.length - 1];
    if (
      last &&
      (sampleIndex + Math.round(this.nominalHz * 2) < last.sampleIndex ||
        (deviceMs != null &&
          last.deviceMs != null &&
          deviceMs + 2000 < last.deviceMs))
    ) {
      this.points.length = 0;
      this.ok = false;
    }
    const clampedRtt = Math.max(rttMs, 1);
    const w = 1 / (clampedRtt * clampedRtt);
    this.points.push({ sampleIndex, hostMs, rttMs, w, deviceMs });
    if (this.points.length > this.maxPoints) this.points.shift();
    this._fit();
    return this.snapshot();
  }

  _selectInliers(all) {
    if (all.length < 4) return all;
    let minRtt = Infinity;
    for (const p of all) {
      if (p.rttMs < minRtt) minRtt = p.rttMs;
    }
    const initial = weightedLinearFit(
      all.map((p) => ({ x: p.sampleIndex, y: p.hostMs, w: p.w }))
    );
    if (!initial || !Number.isFinite(initial.a) || initial.a <= 0) {
      return all;
    }
    const residuals = all.map(
      (p) => p.hostMs - (initial.a * p.sampleIndex + initial.b)
    );
    const med = median(residuals);
    const madSigma =
      1.4826 * median(residuals.map((e) => Math.abs(e - med)));
    const errTol = Math.max(2.5 * madSigma, 4.0);
    const rttTol = Math.max(2.2 * minRtt, minRtt + 18.0);
    const inliers = all.filter(
      (p, i) => Math.abs(residuals[i] - med) <= errTol && p.rttMs <= rttTol
    );
    const minKeep = Math.max(2, Math.floor((all.length + 1) / 2));
    if (inliers.length >= minKeep) return inliers;
    return [...all].sort((x, y) => x.rttMs - y.rttMs).slice(0, minKeep);
  }

  _fit() {
    const n = this.points.length;
    if (n < 1) {
      this.ok = false;
      return;
    }
    const nominalA = 1000 / this.nominalHz;
    if (n === 1) {
      this.a = nominalA;
      this.b = this.points[0].hostMs - this.a * this.points[0].sampleIndex;
      this.ok = true;
      this.rmsMs = this.points[0].rttMs / 2;
      this.fitCount += 1;
      return;
    }
    const active = this._selectInliers(this.points);
    const lo = nominalA / SLOPE_TOLERANCE;
    const hi = nominalA * SLOPE_TOLERANCE;
    const allHaveDeviceMs = active.every(
      (p) => p.deviceMs != null && p.deviceMs > 0 && Number.isFinite(p.deviceMs)
    );
    if (allHaveDeviceMs) {
      const fit1 = weightedLinearFit(
        active.map((p) => ({ x: p.sampleIndex, y: p.deviceMs, w: 1 }))
      );
      const last = active[active.length - 1];
      const bad1 =
        !fit1 || !Number.isFinite(fit1.a) || fit1.a < lo || fit1.a > hi;
      const a1 = bad1 ? nominalA : fit1.a;
      const b1 = bad1 ? last.deviceMs - a1 * last.sampleIndex : fit1.b;
      const fit2 = weightedLinearFit(
        active.map((p) => ({ x: p.deviceMs, y: p.hostMs, w: p.w }))
      );
      let a2;
      let b2;
      if (
        !fit2 ||
        !Number.isFinite(fit2.a) ||
        fit2.a < 0.998 ||
        fit2.a > 1.002
      ) {
        a2 = 1;
        let sw = 0;
        let sd = 0;
        for (const p of active) {
          sw += p.w;
          sd += p.w * (p.hostMs - p.deviceMs);
        }
        b2 = sw > 0 ? sd / sw : 0;
      } else {
        a2 = fit2.a;
        b2 = fit2.b;
      }
      this.a = a2 * a1;
      this.b = a2 * b1 + b2;
    } else {
      const fit = weightedLinearFit(
        active.map((p) => ({ x: p.sampleIndex, y: p.hostMs, w: p.w }))
      );
      if (!fit || !Number.isFinite(fit.a) || fit.a <= 0) {
        this.ok = n >= 1;
        return;
      }
      if (fit.a < lo || fit.a > hi) {
        /* Keep intercept from the newest point with nominal slope. */
        const last = active[active.length - 1];
        this.a = nominalA;
        this.b = last.hostMs - this.a * last.sampleIndex;
      } else {
        this.a = fit.a;
        this.b = fit.b;
      }
    }
    let acc = 0;
    let sw = 0;
    for (const p of active) {
      const err = p.hostMs - (this.a * p.sampleIndex + this.b);
      acc += p.w * err * err;
      sw += p.w;
    }
    this.rmsMs = Math.sqrt(acc / Math.max(sw, 1e-9));
    this.ok = true;
    this.fitCount += 1;
  }

  /**
   * Host time for a motion sample. null until the first accepted sync.
   * @param {number} sampleIndex
   * @returns {number|null}
   */
  hostMsFromSample(sampleIndex) {
    if (!this.ok) return null;
    return this.a * (sampleIndex >>> 0) + this.b;
  }

  /** Fitted IMU rate in Hz, or the nominal when unfitted. */
  get fittedHz() {
    return this.a > 0 ? 1000 / this.a : this.nominalHz;
  }

  snapshot() {
    return {
      ok: this.ok,
      a: this.a,
      b: this.b,
      rmsMs: this.rmsMs,
      lastRttMs: this.lastRttMs,
      points: this.points.length,
      fittedHz: this.fittedHz,
    };
  }
}
