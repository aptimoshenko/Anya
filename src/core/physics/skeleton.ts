import * as THREE from 'three';
import type {Rig} from './rig';

const clamp = (x: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, x));

/** Per-bone spring stiffness (rad/s² per rad) — heavy pelvis, light hands. */
function stiffness(name: string): number {
  if (name.includes('Hips')) return 90;
  if (name.includes('Spine')) return 80;
  if (name.includes('Neck')) return 100;
  if (name.includes('Head')) return 110;
  if (name.includes('Shoulder')) return 120;
  if (name.includes('ForeArm')) return 150;
  if (name.includes('Hand')) return 180;
  if (name.includes('Arm')) return 140;
  if (name.includes('UpLeg')) return 120;
  if (name.includes('Leg')) return 130;
  if (name.includes('Toe')) return 160;
  return 140;
}

/** Muscle torque limit: max joint angular speed (rad/s). */
function maxOmega(name: string): number {
  if (name.includes('Hand')) return 28;
  if (name.includes('ForeArm')) return 26;
  if (name.includes('Arm')) return 24;
  if (name.includes('Head')) return 12;
  if (name.includes('Neck')) return 10;
  if (name.includes('Spine')) return 8;
  if (name.includes('Foot')) return 18;
  if (name.includes('Toe')) return 20;
  return 20;
}

/** Max deviation from rest (rad): hinges fold one way, spine stays subtle. */
function limit(name: string): number {
  if (name.includes('ForeArm')) return 2.5;
  if (name.endsWith(':LeftLeg') || name.endsWith(':RightLeg')) return 2.4;
  if (name.includes('Spine')) return 0.55;
  if (name.includes('Neck')) return 0.6;
  if (name.includes('Head')) return 0.8;
  if (name.includes('UpLeg')) return 1.9;
  if (name.includes('Foot')) return 0.9;
  return 2.8;
}

/**
 * Critically damped spring per joint chasing the choreographer's target pose,
 * with degrees-of-freedom limits. Gives anticipation, follow-through and
 * human-like transients instead of pose teleportation. Also runs forward
 * kinematics so the skin, hair and dress hang off real world transforms.
 */
export class SpringSkeleton {
  readonly local: Float32Array;
  readonly worldPos: THREE.Vector3[] = [];
  readonly worldQuat: THREE.Quaternion[] = [];
  readonly rootPos = new THREE.Vector3(0, 0.98, 0);
  readonly rootQuat = new THREE.Quaternion();
  private readonly omega: Float32Array;
  private readonly restDir: THREE.Vector3[] = [];
  private readonly k: number[] = [];
  private readonly c: number[] = [];
  private readonly lim: number[] = [];
  private readonly wmax: number[] = [];
  private readonly tmpQ = new THREE.Quaternion();
  private readonly tmpQ2 = new THREE.Quaternion();
  private readonly axis = new THREE.Vector3();
  private readonly dir = new THREE.Vector3();

  constructor(readonly rig: Rig) {
    const n = rig.boneCount;
    this.local = new Float32Array(n * 4);
    this.omega = new Float32Array(n * 3);
    for (let b = 0; b < n; b++) {
      this.local[b * 4 + 3] = 1;
      const def = rig.def.bones[b];
      this.restDir.push(new THREE.Vector3(...def.rest).normalize());
      const k = stiffness(def.name);
      this.k.push(k);
      this.c.push(2 * Math.sqrt(k));
      this.lim.push(limit(def.name));
      this.wmax.push(maxOmega(def.name));
      this.worldPos.push(new THREE.Vector3());
      this.worldQuat.push(new THREE.Quaternion());
    }
  }

  bone(name: string): number {
    return this.rig.index.get(name) ?? -1;
  }

  update(dt: number, target: Float32Array): void {
    const step = Math.min(dt, 1 / 30);
    const sub = 2;
    const h = step / sub;
    for (let s = 0; s < sub; s++)
      this.integrate(h, target);
    this.fk();
  }

  private integrate(h: number, target: Float32Array): void {
    // root: heavy spring on position, slerp-spring on facing
    this.rootPos.x += (target[0] - this.rootPos.x) * (1 - Math.exp(-h * 14));
    this.rootPos.y += (target[1] - this.rootPos.y) * (1 - Math.exp(-h * 16));
    this.rootPos.z += (target[2] - this.rootPos.z) * (1 - Math.exp(-h * 14));
    this.tmpQ.set(target[3], target[4], target[5], target[6]);
    this.rootQuat.slerp(this.tmpQ, 1 - Math.exp(-h * 12));

    for (let b = 0; b < this.rig.boneCount; b++) {
      const o = b * 4;
      const t = this.rig.quatOffset(b);
      this.tmpQ.set(target[t], target[t + 1], target[t + 2], target[t + 3]);
      this.tmpQ2.set(this.local[o], this.local[o + 1], this.local[o + 2], this.local[o + 3]);
      // error = target * inv(current), as axis-angle in local space
      this.tmpQ2.invert();
      this.tmpQ.multiply(this.tmpQ2);
      if (this.tmpQ.w < 0) {
        this.tmpQ.x *= -1; this.tmpQ.y *= -1; this.tmpQ.z *= -1; this.tmpQ.w *= -1;
      }
      const angle = 2 * Math.acos(clamp(this.tmpQ.w, -1, 1));
      const s = Math.sqrt(Math.max(1e-12, 1 - this.tmpQ.w * this.tmpQ.w));
      this.axis.set(this.tmpQ.x / s, this.tmpQ.y / s, this.tmpQ.z / s);
      const w = b * 3;
      for (let a = 0; a < 3; a++) {
        const comp = a === 0 ? this.axis.x : a === 1 ? this.axis.y : this.axis.z;
        const accel = this.k[b] * angle * comp - this.c[b] * this.omega[w + a];
        this.omega[w + a] += accel * h;
      }
      let wlen = Math.hypot(this.omega[w], this.omega[w + 1], this.omega[w + 2]);
      if (wlen > this.wmax[b]) {
        const sc = this.wmax[b] / wlen;
        this.omega[w] *= sc; this.omega[w + 1] *= sc; this.omega[w + 2] *= sc;
        wlen = this.wmax[b];
      }
      if (wlen > 1e-6) {
        this.axis.set(this.omega[w] / wlen, this.omega[w + 1] / wlen, this.omega[w + 2] / wlen);
        this.tmpQ2.setFromAxisAngle(this.axis, wlen * h);
        this.tmpQ.set(this.local[o], this.local[o + 1], this.local[o + 2], this.local[o + 3]);
        this.tmpQ.premultiply(this.tmpQ2);
        this.local[o] = this.tmpQ.x; this.local[o + 1] = this.tmpQ.y;
        this.local[o + 2] = this.tmpQ.z; this.local[o + 3] = this.tmpQ.w;
      }
      // DOF limit: clamp deviation from rest (canonical quat first, so the
      // axis direction survives the clamp)
      this.tmpQ.set(this.local[o], this.local[o + 1], this.local[o + 2], this.local[o + 3]);
      if (this.tmpQ.w < 0) {
        this.tmpQ.x *= -1; this.tmpQ.y *= -1; this.tmpQ.z *= -1; this.tmpQ.w *= -1;
      }
      const dev = 2 * Math.acos(clamp(this.tmpQ.w, -1, 1));
      if (dev > this.lim[b]) {
        const sc = Math.sqrt(Math.max(1e-12, 1 - this.tmpQ.w * this.tmpQ.w));
        this.axis.set(this.tmpQ.x / sc, this.tmpQ.y / sc, this.tmpQ.z / sc);
        this.tmpQ.setFromAxisAngle(this.axis, this.lim[b]);
        this.local[o] = this.tmpQ.x; this.local[o + 1] = this.tmpQ.y;
        this.local[o + 2] = this.tmpQ.z; this.local[o + 3] = this.tmpQ.w;
        this.omega[b * 3] *= 0.5; this.omega[b * 3 + 1] *= 0.5; this.omega[b * 3 + 2] *= 0.5;
      }
    }
  }

  /** Forward kinematics: world transforms of every bone end. */
  fk(): void {
    for (let b = 0; b < this.rig.boneCount; b++) {
      const p = this.rig.parents[b];
      const o = b * 4;
      this.tmpQ.set(this.local[o], this.local[o + 1], this.local[o + 2], this.local[o + 3]);
      if (p < 0) {
        this.worldQuat[b].copy(this.rootQuat).multiply(this.tmpQ);
        this.worldPos[b].copy(this.rootPos);
      } else if (p === 0) {
        // spine and thighs start at the hip centre, not the hip bone end
        this.worldQuat[b].copy(this.rootQuat).multiply(this.tmpQ);
        this.worldPos[b].copy(this.rootPos);
      } else {
        this.worldQuat[b].copy(this.worldQuat[p]).multiply(this.tmpQ);
        this.worldPos[b].copy(this.worldPos[p]);
      }
      this.dir.copy(this.restDir[b]).multiplyScalar(this.rig.def.bones[b].len);
      this.dir.applyQuaternion(this.worldQuat[b]);
      this.worldPos[b].add(this.dir);
    }
  }

  /** Overwrite a bone's local quat (used by the foot IK) and refresh FK. */
  setLocal(b: number, q: THREE.Quaternion): void {
    const o = b * 4;
    this.local[o] = q.x; this.local[o + 1] = q.y; this.local[o + 2] = q.z; this.local[o + 3] = q.w;
    this.omega[b * 3] = 0; this.omega[b * 3 + 1] = 0; this.omega[b * 3 + 2] = 0;
  }
}
