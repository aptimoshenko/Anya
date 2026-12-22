import * as THREE from 'three';
import type {DisplayState} from '../state';
import type {Rig} from '../physics/rig';
import type {ClipMeta, MotionLibrary} from './library';
import {selectNext} from './selector';

const clamp = (x: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, x));
const smooth = (t: number): number => t * t * (3 - 2 * t);

interface LoadedClip {
  meta: ClipMeta;
  data: Float32Array;
}

/**
 * Choreographer playback: one clip at a time, time-warped to the live tempo,
 * switched on bar boundaries through the transition graph with a short
 * pose crossfade and root alignment. Never averages unrelated poses.
 * When the music dies she keeps breathing instead of freezing.
 */
export class MotionPlayer {
  readonly pose: Float32Array;
  private current: LoadedClip | null = null;
  private playhead = 0;
  private warp = 1;
  private offsetX = 0;
  private offsetZ = 0;
  private offsetYaw = 0;
  private transitionFrom: Float32Array | null = null;
  private transitionT = 1;
  private readonly transitionDur = 0.24;
  private recent: string[] = [];
  private barsSinceSwitch = 99;
  private prevDownbeat = 0;
  private idleBlend = 1;
  private idleClock = 0;
  private readonly idlePose: Float32Array;
  private readonly prevPose: Float32Array;
  private readonly qa = new THREE.Quaternion();
  private readonly qb = new THREE.Quaternion();
  private readonly qo = new THREE.Quaternion();

  constructor(private readonly lib: MotionLibrary, private readonly rig: Rig) {
    this.pose = new Float32Array(rig.def.floatsPerFrame);
    this.idlePose = new Float32Array(rig.def.floatsPerFrame);
    this.buildIdlePose();
    this.pose.set(this.idlePose);
    this.prevPose = new Float32Array(this.idlePose);
  }

  get currentId(): string | null {
    return this.current?.meta.id ?? null;
  }

  get genre(): string {
    return this.current?.meta.genre ?? '—';
  }

  private buildIdlePose(): void {
    const p = this.idlePose;
    p[0] = 0; p[1] = 0.98; p[2] = 0;
    p[3] = 0; p[4] = 0; p[5] = 0; p[6] = 1;
    for (let b = 0; b < this.rig.boneCount; b++) {
      const o = this.rig.quatOffset(b);
      p[o] = 0; p[o + 1] = 0; p[o + 2] = 0; p[o + 3] = 1;
    }
    // arms hang down instead of the T-pose rest direction
    const down = new THREE.Vector3(0, -1, 0);
    for (const name of ['mixamorig:LeftArm', 'mixamorig:RightArm', 'mixamorig:LeftForeArm', 'mixamorig:RightForeArm', 'mixamorig:LeftHand', 'mixamorig:RightHand']) {
      const b = this.rig.index.get(name);
      if (b === undefined)
        continue;
      const rest = new THREE.Vector3(...this.rig.def.bones[b].rest).normalize();
      this.qa.setFromUnitVectors(rest, down);
      const o = this.rig.quatOffset(b);
      p[o] = this.qa.x; p[o + 1] = this.qa.y; p[o + 2] = this.qa.z; p[o + 3] = this.qa.w;
    }
  }

  private sample(clip: LoadedClip, t: number, out: Float32Array): void {
    const fps = this.rig.def.fps;
    const f = clamp(t, 0, clip.meta.duration - 1 / fps) * fps;
    const i0 = Math.floor(f);
    const i1 = Math.min(i0 + 1, clip.meta.frames - 1);
    const a = f - i0;
    const s0 = i0 * this.rig.def.floatsPerFrame;
    const s1 = i1 * this.rig.def.floatsPerFrame;
    const d = clip.data;
    for (let k = 0; k < 3; k++)
      out[k] = d[s0 + k] + (d[s1 + k] - d[s0 + k]) * a;
    for (let k = 3; k < this.rig.def.floatsPerFrame; k += 4) {
      this.qa.set(d[s0 + k], d[s0 + k + 1], d[s0 + k + 2], d[s0 + k + 3]);
      this.qb.set(d[s1 + k], d[s1 + k + 1], d[s1 + k + 2], d[s1 + k + 3]);
      this.qa.slerp(this.qb, a);
      out[k] = this.qa.x; out[k + 1] = this.qa.y; out[k + 2] = this.qa.z; out[k + 3] = this.qa.w;
    }
    // root alignment offset accumulated at the last transition
    const cy = Math.cos(this.offsetYaw);
    const sy = Math.sin(this.offsetYaw);
    const x = out[0], z = out[2];
    out[0] = x * cy + z * sy + this.offsetX;
    out[2] = -x * sy + z * cy + this.offsetZ;
    this.qo.setFromAxisAngle(new THREE.Vector3(0, 1, 0), this.offsetYaw);
    this.qa.set(out[3], out[4], out[5], out[6]);
    this.qo.multiply(this.qa);
    out[3] = this.qo.x; out[4] = this.qo.y; out[5] = this.qo.z; out[6] = this.qo.w;
  }

  private async startTransition(next: ClipMeta): Promise<void> {
    const data = await this.lib.data(next.id);
    const from = new Float32Array(this.pose);
    // align the new clip's entry root to where she stands now
    const e = new Float32Array(this.rig.def.floatsPerFrame);
    const saved = {x: this.offsetX, z: this.offsetZ, yaw: this.offsetYaw};
    this.offsetX = 0; this.offsetZ = 0; this.offsetYaw = 0;
    this.sample({meta: next, data}, 0, e);
    this.offsetX = saved.x; this.offsetZ = saved.z; this.offsetYaw = saved.yaw;
    this.qa.set(from[3], from[4], from[5], from[6]);
    this.qb.set(e[3], e[4], e[5], e[6]);
    const yawFrom = 2 * Math.atan2(this.qa.y, this.qa.w);
    const yawEntry = 2 * Math.atan2(this.qb.y, this.qb.w);
    this.offsetYaw = yawFrom - yawEntry;
    const cy = Math.cos(this.offsetYaw);
    const sy = Math.sin(this.offsetYaw);
    this.offsetX = from[0] - (e[0] * cy + e[2] * sy);
    this.offsetZ = from[2] - (-e[0] * sy + e[2] * cy);
    if (this.current)
      this.recent = [this.current.meta.id, ...this.recent].slice(0, 6);
    this.current = {meta: next, data};
    this.playhead = 0;
    this.warp = clamp(this.lastBpm / Math.max(40, next.bpm), 0.92, 1.08);
    this.transitionFrom = from;
    this.transitionT = 0;
    this.barsSinceSwitch = 0;
    this.lib.prefetch(next.id);
  }

  private lastBpm = 120;
  private pickPending = false;

  update(dt: number, state: DisplayState): void {
    this.idleClock += dt;
    const live = state.beatGridLive;
    this.idleBlend += ((live ? 0 : 1) - this.idleBlend) * (1 - Math.exp(-dt * 2.5));

    if (live) {
      this.lastBpm = state.bpm;
      const downbeat = state.downbeatPulse;
      const barEdge = downbeat > 0.9 && this.prevDownbeat <= 0.5;
      this.prevDownbeat = downbeat;
      if (barEdge)
        this.barsSinceSwitch++;

      if (!this.current && !this.pickPending) {
        this.pickPending = true;
        const sel = selectNext(this.lib, state, null, this.recent);
        if (sel)
          void this.startTransition(sel.clip).finally(() => { this.pickPending = false; });
        else
          this.pickPending = false;
      }

      if (this.current) {
        const targetWarp = clamp(state.bpm / Math.max(40, this.current.meta.bpm), 0.92, 1.08);
        this.warp += (targetWarp - this.warp) * (1 - Math.exp(-dt * 1.5));
        this.playhead += dt * this.warp;
        const nearEnd = this.playhead >= this.current.meta.duration - 0.1;
        const wantSwitch = barEdge && this.barsSinceSwitch >= 2 && !this.pickPending;
        if ((nearEnd || wantSwitch) && !this.pickPending) {
          const sel = selectNext(this.lib, state, this.current.meta.id, this.recent);
          if (sel && (nearEnd || sel.score > 0.9)) {
            this.pickPending = true;
            void this.startTransition(sel.clip).finally(() => { this.pickPending = false; });
          }
        }
        if (this.playhead >= this.current.meta.duration)
          this.playhead = this.current.meta.duration - 1 / this.rig.def.fps;
        this.sample(this.current, this.playhead, this.pose);
      }
    }

    // idle life: breathing, weight shift, a slow curious head turn
    const p = this.idlePose;
    const t = this.idleClock;
    const breath = Math.sin(2 * Math.PI * 0.24 * t);
    const sway = Math.sin(2 * Math.PI * 0.09 * t);
    const spine = this.rig.index.get('mixamorig:Spine');
    const head = this.rig.index.get('mixamorig:Head');
    if (spine !== undefined) {
      this.qa.setFromAxisAngle(new THREE.Vector3(1, 0, 0), 0.035 * breath);
      this.qb.setFromAxisAngle(new THREE.Vector3(0, 0, 1), 0.05 * sway);
      this.qa.multiply(this.qb);
      const o = this.rig.quatOffset(spine);
      p[o] = this.qa.x; p[o + 1] = this.qa.y; p[o + 2] = this.qa.z; p[o + 3] = this.qa.w;
    }
    if (head !== undefined) {
      this.qa.setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.22 * Math.sin(2 * Math.PI * 0.05 * t + 1.3));
      const o = this.rig.quatOffset(head);
      p[o] = this.qa.x; p[o + 1] = this.qa.y; p[o + 2] = this.qa.z; p[o + 3] = this.qa.w;
    }
    p[0] = 0.04 * sway;
    p[1] = 0.98 + 0.008 * breath;

    if (this.idleBlend > 0.001) {
      const a = smooth(clamp(this.idleBlend));
      for (let k = 0; k < 3; k++)
        this.pose[k] += (p[k] - this.pose[k]) * a;
      for (let k = 3; k < this.pose.length; k += 4) {
        this.qa.set(this.pose[k], this.pose[k + 1], this.pose[k + 2], this.pose[k + 3]);
        this.qb.set(p[k], p[k + 1], p[k + 2], p[k + 3]);
        this.qa.slerp(this.qb, a);
        this.pose[k] = this.qa.x; this.pose[k + 1] = this.qa.y; this.pose[k + 2] = this.qa.z; this.pose[k + 3] = this.qa.w;
      }
    }

    // transition crossfade over the freshly switched clip
    if (this.transitionFrom && this.transitionT < 1) {
      this.transitionT = Math.min(1, this.transitionT + dt / this.transitionDur);
      const a = smooth(this.transitionT);
      const from = this.transitionFrom;
      for (let k = 0; k < 3; k++)
        this.pose[k] = from[k] + (this.pose[k] - from[k]) * a;
      for (let k = 3; k < this.pose.length; k += 4) {
        this.qa.set(from[k], from[k + 1], from[k + 2], from[k + 3]);
        this.qb.set(this.pose[k], this.pose[k + 1], this.pose[k + 2], this.pose[k + 3]);
        this.qa.slerp(this.qb, a);
        this.pose[k] = this.qa.x; this.pose[k + 1] = this.qa.y; this.pose[k + 2] = this.qa.z; this.pose[k + 3] = this.qa.w;
      }
      if (this.transitionT >= 1)
        this.transitionFrom = null;
    }

    // velocity limiter: mocap wrist outliers and whip cracks stay human
    const maxStep = 0.45;
    for (let k = 3; k < this.pose.length; k += 4) {
      const dot = Math.abs(
        this.pose[k] * this.prevPose[k] + this.pose[k + 1] * this.prevPose[k + 1] +
        this.pose[k + 2] * this.prevPose[k + 2] + this.pose[k + 3] * this.prevPose[k + 3],
      );
      const ang = 2 * Math.acos(clamp(dot, -1, 1));
      if (ang > maxStep) {
        this.qa.set(this.prevPose[k], this.prevPose[k + 1], this.prevPose[k + 2], this.prevPose[k + 3]);
        this.qb.set(this.pose[k], this.pose[k + 1], this.pose[k + 2], this.pose[k + 3]);
        this.qa.slerp(this.qb, maxStep / ang);
        this.pose[k] = this.qa.x; this.pose[k + 1] = this.qa.y;
        this.pose[k + 2] = this.qa.z; this.pose[k + 3] = this.qa.w;
      }
    }
    for (let k = 0; k < 3; k++) {
      const d = this.pose[k] - this.prevPose[k];
      if (Math.abs(d) > 0.08)
        this.pose[k] = this.prevPose[k] + Math.sign(d) * 0.08;
    }
    this.prevPose.set(this.pose);
  }
}
