import * as THREE from 'three';
import type {SpringSkeleton} from './skeleton';

const clamp = (x: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, x));

interface FootState {
  pinned: boolean;
  pin: THREE.Vector3;
  prevY: number;
}

/**
 * Foot contact lock: while an ankle is low and slow it is pinned to the
 * floor and a two-bone IK keeps it there, killing the foot-slide that
 * retargeted mocap usually suffers from.
 */
export class FootLock {
  private readonly feet: FootState[] = [
    {pinned: false, pin: new THREE.Vector3(), prevY: 0},
    {pinned: false, pin: new THREE.Vector3(), prevY: 0},
  ];
  private readonly hip = new THREE.Vector3();
  private want = new THREE.Vector3();
  private readonly dir = new THREE.Vector3();
  private readonly pole = new THREE.Vector3();
  private readonly perp = new THREE.Vector3();
  private readonly knee = new THREE.Vector3();
  private readonly thighDir = new THREE.Vector3();
  private readonly shinDir = new THREE.Vector3();
  private readonly q = new THREE.Quaternion();
  private readonly q2 = new THREE.Quaternion();
  private readonly q3 = new THREE.Quaternion();
  private readonly q4 = new THREE.Quaternion();
  private readonly restA = new THREE.Vector3();
  private readonly restB = new THREE.Vector3();

  constructor(private readonly sk: SpringSkeleton) {}

  /** Ease into the IK solution so engaging a pin never snaps the leg. */
  private blendSet(bone: number, target: THREE.Quaternion, alpha: number): void {
    const o = bone * 4;
    this.q4.set(this.sk.local[o], this.sk.local[o + 1], this.sk.local[o + 2], this.sk.local[o + 3]);
    this.q4.slerp(target, alpha);
    this.sk.setLocal(bone, this.q4);
  }

  update(dt: number): void {
    const alpha = 1 - Math.exp(-dt * 18);
    const sides = ['Left', 'Right'] as const;
    for (let i = 0; i < 2; i++) {
      const upLeg = this.sk.bone(`mixamorig:${sides[i]}UpLeg`);
      const leg = this.sk.bone(`mixamorig:${sides[i]}Leg`);
      const foot = this.sk.bone(`mixamorig:${sides[i]}Foot`);
      if (upLeg < 0 || leg < 0 || foot < 0)
        continue;
      const ankle = this.sk.worldPos[leg];
      const st = this.feet[i];
      const vy = (ankle.y - st.prevY) / Math.max(dt, 1e-4);
      st.prevY = ankle.y;

      if (!st.pinned && ankle.y < 0.1 && Math.abs(vy) < 0.5) {
        st.pinned = true;
        st.pin.set(ankle.x, 0.02, ankle.z);
      } else if (st.pinned && (ankle.y > 0.17 || Math.abs(vy) > 1.4)) {
        st.pinned = false;
      }
      if (!st.pinned)
        continue;

      const L1 = this.sk.rig.def.bones[upLeg].len;
      const L2 = this.sk.rig.def.bones[leg].len;
      this.hip.copy(this.sk.rootPos);
      this.want.copy(st.pin);
      this.dir.subVectors(this.want, this.hip);
      let d = this.dir.length();
      d = clamp(d, 1e-4, L1 + L2 - 1e-3);
      this.dir.normalize();
      const cosA = clamp((L1 * L1 + d * d - L2 * L2) / (2 * L1 * d), -1, 1);
      const a1 = Math.acos(cosA);
      // knee pole: forward of the body, orthogonalised against the leg axis
      this.pole.set(0, 0, 1).applyQuaternion(this.sk.rootQuat);
      this.perp.copy(this.pole).addScaledVector(this.dir, -this.pole.dot(this.dir));
      if (this.perp.lengthSq() < 1e-8)
        this.perp.set(1, 0, 0);
      this.perp.normalize();
      this.knee.copy(this.hip)
        .addScaledVector(this.dir, Math.cos(a1) * L1)
        .addScaledVector(this.perp, Math.sin(a1) * L1);
      this.thighDir.subVectors(this.knee, this.hip).normalize();
      this.shinDir.subVectors(this.want, this.knee).normalize();

      const parentQ = this.sk.worldQuat[this.sk.rig.parents[upLeg]] ?? this.sk.rootQuat;
      this.restA.set(...this.sk.rig.def.bones[upLeg].rest).normalize();
      this.q.setFromUnitVectors(this.restA, this.thighDir);
      this.q2.copy(parentQ).invert().multiply(this.q);
      this.blendSet(upLeg, this.q2, alpha);
      this.restB.set(...this.sk.rig.def.bones[leg].rest).normalize();
      this.q3.setFromUnitVectors(this.restB, this.shinDir);
      this.q2.copy(this.q).invert().multiply(this.q3);
      this.blendSet(leg, this.q2, alpha);
    }
    this.sk.fk();
  }
}
