/**
 * Fallback tilt from accel + mag when the fused quaternion is absent.
 * Returns radians: { roll, pitch, yaw }
 */
export function attitudeFromSensors(ax, ay, az, mx, my, mz) {
  const roll = Math.atan2(ay, az);
  const pitch = Math.atan2(-ax, Math.sqrt(ay * ay + az * az) || 1e-6);

  const cr = Math.cos(roll);
  const sr = Math.sin(roll);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);

  const mxh = mx * cp + mz * sp;
  const myh = mx * sr * sp + my * cr - mz * sr * cp;
  const yaw = Math.atan2(-myh, mxh);

  return { roll, pitch, yaw };
}

/** Aerospace ZYX Euler (roll, pitch, yaw) radians → unit quaternion (body to world). */
export function quatFromEulerZYX(roll, pitch, yaw) {
  const hr = roll * 0.5;
  const hp = pitch * 0.5;
  const hy = yaw * 0.5;
  const cr = Math.cos(hr);
  const sr = Math.sin(hr);
  const cp = Math.cos(hp);
  const sp = Math.sin(hp);
  const cy = Math.cos(hy);
  const sy = Math.sin(hy);
  return normalizeQuat({
    qw: cr * cp * cy + sr * sp * sy,
    qx: sr * cp * cy - cr * sp * sy,
    qy: cr * sp * cy + sr * cp * sy,
    qz: cr * cp * sy - sr * sp * cy,
  });
}

/** Unit quaternion → aerospace ZYX Euler radians (roll, pitch, yaw) for display. */
export function eulerZYXFromQuat(q) {
  const { qw, qx, qy, qz } = normalizeQuat(q);
  const sinp = 2 * (qw * qy - qz * qx);
  return {
    roll: Math.atan2(2 * (qw * qx + qy * qz), 1 - 2 * (qx * qx + qy * qy)),
    pitch: Math.abs(sinp) >= 1 ? Math.sign(sinp) * (Math.PI / 2) : Math.asin(sinp),
    yaw: Math.atan2(2 * (qw * qz + qx * qy), 1 - 2 * (qy * qy + qz * qz)),
  };
}

/**
 * Shortest-arc unit quaternion aligning body gravity measurement (ax, ay, az)
 * with world +Z up (i.e. R(q)^T * [0, 0, 1] = a_unit).
 */
export function shortestArcQuatToZ(ax, ay, az) {
  const norm = Math.hypot(ax, ay, az);
  if (!(norm > 1e-6)) return { qw: 1, qx: 0, qy: 0, qz: 0 };
  const ux = ax / norm;
  const uy = ay / norm;
  const uz = az / norm;
  if (uz < -0.9999) {
    return { qw: 0, qx: 1, qy: 0, qz: 0 };
  }
  /* a_unit × [0, 0, 1] = (uy, -ux, 0) */
  return normalizeQuat({
    qw: 1 + uz,
    qx: uy,
    qy: -ux,
    qz: 0,
  });
}

export function rotateVecByQuat(q, x, y, z) {
  const { qw, qx, qy, qz } = q;
  const xx = qx * qx;
  const yy = qy * qy;
  const zz = qz * qz;
  const xy = qx * qy;
  const xz = qx * qz;
  const yz = qy * qz;
  const wx = qw * qx;
  const wy = qw * qy;
  const wz = qw * qz;
  return {
    x: (1 - 2 * (yy + zz)) * x + 2 * (xy - wz) * y + 2 * (xz + wy) * z,
    y: 2 * (xy + wz) * x + (1 - 2 * (xx + zz)) * y + 2 * (yz - wx) * z,
    z: 2 * (xz - wy) * x + 2 * (yz + wx) * y + (1 - 2 * (xx + yy)) * z,
  };
}

function normalizeQuat(q) {
  const n = Math.hypot(q.qw, q.qx, q.qy, q.qz);
  if (!(n > 1e-9)) return { qw: 1, qx: 0, qy: 0, qz: 0 };
  return { qw: q.qw / n, qx: q.qx / n, qy: q.qy / n, qz: q.qz / n };
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * 6-DoF IMU Lab attitude tracker (quaternion Mahony + 3-axis still gyro bias).
 * Avoids Euler pitch = +-90 deg gimbal lock when pods omit a fused quaternion.
 */
export class LabAttitudeTracker {
  constructor() {
    this.reset();
  }

  reset() {
    this.q = { qw: 1, qx: 0, qy: 0, qz: 0 };
    this._init = false;
    this._prevT = null;
    this._gyroBias = { x: 0, y: 0, z: 0 };
    this._stillSec = 0;
    this._stillSumX = 0;
    this._stillSumY = 0;
    this._stillSumZ = 0;
    this._stillN = 0;
  }

  update(eng, tMs) {
    const t = Number(tMs);
    const ax = Number.isFinite(eng?.ax) ? eng.ax : 0;
    const ay = Number.isFinite(eng?.ay) ? eng.ay : 0;
    const az = Number.isFinite(eng?.az) ? eng.az : 1;
    const rawGx = Number.isFinite(eng?.gx) ? eng.gx : 0;
    const rawGy = Number.isFinite(eng?.gy) ? eng.gy : 0;
    const rawGz = Number.isFinite(eng?.gz) ? eng.gz : 0;
    const an = Math.hypot(ax, ay, az);

    if (!this._init && an > 0.5 && an < 1.8) {
      this.q = shortestArcQuatToZ(ax, ay, az);
      this._init = true;
    }

    const dtSec = this._prevT != null && Number.isFinite(t) ? (t - this._prevT) / 1000 : 0;
    if (Number.isFinite(t)) this._prevT = t;
    if (!(dtSec > 1e-4 && dtSec < 0.1)) {
      return { ...this.q };
    }

    const accelStill = Math.abs(an - 1) < 0.12;
    const mx = this._stillN > 0 ? this._stillSumX / this._stillN : rawGx;
    const my = this._stillN > 0 ? this._stillSumY / this._stillN : rawGy;
    const mz = this._stillN > 0 ? this._stillSumZ / this._stillN : rawGz;
    const steady =
      Math.abs(rawGx) < 50 &&
      Math.abs(rawGy) < 50 &&
      Math.abs(rawGz) < 50 &&
      (this._stillN === 0 ||
        (Math.abs(rawGx - mx) < 6 &&
          Math.abs(rawGy - my) < 6 &&
          Math.abs(rawGz - mz) < 6));
    if (accelStill && steady) {
      this._stillSec += dtSec;
      this._stillSumX += rawGx;
      this._stillSumY += rawGy;
      this._stillSumZ += rawGz;
      this._stillN += 1;
      if (this._stillSec >= 0.5 && this._stillN > 0) {
        this._gyroBias = {
          x: clamp(this._stillSumX / this._stillN, -40, 40),
          y: clamp(this._stillSumY / this._stillN, -40, 40),
          z: clamp(this._stillSumZ / this._stillN, -40, 40),
        };
      }
    } else {
      this._stillSec = 0;
      this._stillSumX = 0;
      this._stillSumY = 0;
      this._stillSumZ = 0;
      this._stillN = 0;
    }

    const deg2rad = Math.PI / 180;
    let gx = (rawGx - this._gyroBias.x) * deg2rad;
    let gy = (rawGy - this._gyroBias.y) * deg2rad;
    let gz = (rawGz - this._gyroBias.z) * deg2rad;

    const { qw, qx, qy, qz } = this.q;
    if (an > 0.1) {
      const axu = ax / an;
      const ayu = ay / an;
      const azu = az / an;
      const vx = 2 * (qx * qz - qw * qy);
      const vy = 2 * (qw * qx + qy * qz);
      const vz = qw * qw - qx * qx - qy * qy + qz * qz;
      const ex = ayu * vz - azu * vy;
      const ey = azu * vx - axu * vz;
      const ez = axu * vy - ayu * vx;
      const kp = 1.5 * clamp(1 - Math.abs(an - 1) / 0.25, 0, 1);
      gx += kp * ex;
      gy += kp * ey;
      gz += kp * ez;
    }

    const hx = gx * 0.5 * dtSec;
    const hy = gy * 0.5 * dtSec;
    const hz = gz * 0.5 * dtSec;
    this.q = normalizeQuat({
      qw: qw + (-qx * hx - qy * hy - qz * hz),
      qx: qx + (qw * hx + qy * hz - qz * hy),
      qy: qy + (qw * hy - qx * hz + qz * hx),
      qz: qz + (qw * hz + qx * hy - qy * hx),
    });
    return { ...this.q };
  }
}

export class OrientationCube {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{ smooth?: number }} [opts] smooth in (0,1]; lower = stickier
   */
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.smooth = opts.smooth ?? 0.12;
    this.reset();
  }

  reset() {
    this.q = { qw: 1, qx: 0, qy: 0, qz: 0 };
    this.roll = 0;
    this.pitch = 0;
    this.yaw = 0;
    this._hasSample = false;
  }

  setQuaternion(qw, qx, qy, qz) {
    let target = normalizeQuat({ qw, qx, qy, qz });
    if (!this._hasSample) {
      this.q = target;
      this._hasSample = true;
    } else {
      const dot =
        this.q.qw * target.qw +
        this.q.qx * target.qx +
        this.q.qy * target.qy +
        this.q.qz * target.qz;
      if (dot < 0) {
        target = {
          qw: -target.qw,
          qx: -target.qx,
          qy: -target.qy,
          qz: -target.qz,
        };
      }
      const a = this.smooth;
      this.q = normalizeQuat({
        qw: this.q.qw + a * (target.qw - this.q.qw),
        qx: this.q.qx + a * (target.qx - this.q.qx),
        qy: this.q.qy + a * (target.qy - this.q.qy),
        qz: this.q.qz + a * (target.qz - this.q.qz),
      });
    }
    const e = eulerZYXFromQuat(this.q);
    this.roll = e.roll;
    this.pitch = e.pitch;
    this.yaw = e.yaw;
  }

  setAttitude(roll, pitch, yaw) {
    const q = quatFromEulerZYX(roll, pitch, yaw);
    this.setQuaternion(q.qw, q.qx, q.qy, q.qz);
  }

  draw() {
    const { ctx, canvas } = this;
    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const cx = w / 2;
    const cy = h / 2 + 8;
    const size = Math.min(w, h) * 0.32;

    const verts = [
      [-1, -1, -1],
      [1, -1, -1],
      [1, 1, -1],
      [-1, 1, -1],
      [-1, -1, 1],
      [1, -1, 1],
      [1, 1, 1],
      [-1, 1, 1],
    ];

    /* Orthographic (parallel) projection via quaternion rotation matrix (gimbal-lock free). */
    const projected = verts.map(([x, y, z]) => {
      const r = rotateVecByQuat(this.q, x, y, z);
      return {
        x: cx + r.x * size,
        y: cy - r.y * size,
        z: r.z,
      };
    });

    /* High-contrast faces: +X red, +Y green, +Z blue (RGB body axes). */
    const faces = [
      { idx: [1, 2, 6, 5], color: "#e74c3ccc", edge: "#ff6b6b", label: "+X" },
      { idx: [0, 3, 7, 4], color: "#c0392bcc", edge: "#e74c3c", label: "-X" },
      { idx: [2, 3, 7, 6], color: "#27ae60cc", edge: "#2ecc71", label: "+Y" },
      { idx: [0, 1, 5, 4], color: "#1e8449cc", edge: "#27ae60", label: "-Y" },
      { idx: [4, 5, 6, 7], color: "#2980b9cc", edge: "#3498db", label: "+Z" },
      { idx: [0, 1, 2, 3], color: "#1a5276cc", edge: "#2980b9", label: "-Z" },
    ];

    faces.sort((a, b) => {
      const za = a.idx.reduce((s, i) => s + projected[i].z, 0);
      const zb = b.idx.reduce((s, i) => s + projected[i].z, 0);
      return za - zb;
    });

    for (const face of faces) {
      ctx.beginPath();
      face.idx.forEach((i, n) => {
        const p = projected[i];
        if (n === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.closePath();
      ctx.fillStyle = face.color;
      ctx.fill();
      ctx.strokeStyle = face.edge;
      ctx.lineWidth = 2;
      ctx.stroke();

      /* Face label at centroid of nearest faces */
      const cxF = face.idx.reduce((s, i) => s + projected[i].x, 0) / 4;
      const cyF = face.idx.reduce((s, i) => s + projected[i].y, 0) / 4;
      const czF = face.idx.reduce((s, i) => s + projected[i].z, 0) / 4;
      if (czF > -0.2) {
        ctx.fillStyle = "#edf1e2";
        ctx.font = "bold 13px Segoe UI, system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(face.label, cxF, cyF);
      }
    }

    ctx.fillStyle = "#e0e4d5";
    ctx.font = "13px Segoe UI, system-ui, sans-serif";
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText(
      `roll ${rad2deg(this.roll).toFixed(0)}°   pitch ${rad2deg(this.pitch).toFixed(0)}°   yaw ${rad2deg(this.yaw).toFixed(0)}°`,
      12,
      12
    );
  }
}

function rad2deg(r) {
  return (r * 180) / Math.PI;
}
