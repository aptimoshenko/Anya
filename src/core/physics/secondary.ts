import * as THREE from 'three';
import type {SpringSkeleton} from './skeleton';

export const HAIR_STRANDS = 7;
export const HAIR_NODES = 7;
const HAIR_SEG = 0.062;
const DRESS_NODES = 14;
const DRESS_RADIUS = 0.26;
const DRESS_DROP = 0.34;

/**
 * Secondary motion: verlet hair strands below the shoulders and a dress hem
 * ring, both driven by body accelerations. This inertia is what makes the
 * silhouette feel alive rather than animated.
 */
export class Secondary {
  readonly hair = new Float32Array(HAIR_STRANDS * HAIR_NODES * 3);
  readonly hairPrev = new Float32Array(HAIR_STRANDS * HAIR_NODES * 3);
  readonly dress = new Float32Array(DRESS_NODES * 3);
  readonly dressPrev = new Float32Array(DRESS_NODES * 3);
  private readonly anchors: THREE.Vector3[] = [];
  private hairAnchorNodes: THREE.Object3D[] | null = null;
  dressEnabled = true;
  private readonly tmp = new THREE.Vector3();
  private readonly tmp2 = new THREE.Vector3();
  private readonly seg = new THREE.Vector3();
  private initialized = false;

  constructor(private readonly sk: SpringSkeleton) {
    for (let s = 0; s < HAIR_STRANDS; s++)
      this.anchors.push(new THREE.Vector3());
  }

/** Model-provided hair anchors (named empties on the Head bone). */
  setHairAnchors(nodes: THREE.Object3D[]): void {
    this.hairAnchorNodes = nodes.length >= HAIR_STRANDS ? nodes.slice(0, HAIR_STRANDS) : null;
  }

  private anchorOffsets(): THREE.Vector3[] {
    return [
      new THREE.Vector3(-0.13, 0.0, -0.13),
      new THREE.Vector3(-0.05, 0.0, -0.17),
      new THREE.Vector3(0.05, 0.0, -0.17),
      new THREE.Vector3(0.13, 0.0, -0.13),
      new THREE.Vector3(-0.19, -0.02, -0.02),
      new THREE.Vector3(0.19, -0.02, -0.02),
      new THREE.Vector3(0, -0.04, -0.19),
    ];
  }

  update(dt: number): void {
    const h = Math.min(dt, 1 / 30);
    const head = this.sk.bone('mixamorig:Head');
    const headQ = head >= 0 ? this.sk.worldQuat[head] : this.sk.rootQuat;
    const headP = head >= 0 ? this.sk.worldPos[head] : this.sk.rootPos;
    const offs = this.anchorOffsets();
    for (let s = 0; s < HAIR_STRANDS; s++) {
      if (this.hairAnchorNodes)
        this.hairAnchorNodes[s].getWorldPosition(this.anchors[s]);
      else
        this.anchors[s].copy(offs[s]).applyQuaternion(headQ).add(headP);
    }
    if (!this.initialized) {
      for (let s = 0; s < HAIR_STRANDS; s++) {
        for (let n = 0; n < HAIR_NODES; n++) {
          const i = (s * HAIR_NODES + n) * 3;
          this.hair[i] = this.anchors[s].x;
          this.hair[i + 1] = this.anchors[s].y - n * HAIR_SEG;
          this.hair[i + 2] = this.anchors[s].z;
        }
      }
      this.hairPrev.set(this.hair);
      for (let n = 0; n < DRESS_NODES; n++) {
        const a = (n / DRESS_NODES) * Math.PI * 2;
        const i = n * 3;
        this.dress[i] = this.sk.rootPos.x + Math.cos(a) * DRESS_RADIUS;
        this.dress[i + 1] = this.sk.rootPos.y - DRESS_DROP;
        this.dress[i + 2] = this.sk.rootPos.z + Math.sin(a) * DRESS_RADIUS;
      }
      this.dressPrev.set(this.dress);
      this.initialized = true;
    }

    const g = -9.8 * h * h;
    // hair verlet
    for (let s = 0; s < HAIR_STRANDS; s++) {
      for (let n = 1; n < HAIR_NODES; n++) {
        const i = (s * HAIR_NODES + n) * 3;
        for (let a = 0; a < 3; a++) {
          const cur = this.hair[i + a];
          const vel = (cur - this.hairPrev[i + a]) * 0.985;
          this.hairPrev[i + a] = cur;
          this.hair[i + a] = cur + vel + (a === 1 ? g : 0);
        }
      }
      const base = s * HAIR_NODES * 3;
      this.hair[base] = this.anchors[s].x;
      this.hair[base + 1] = this.anchors[s].y;
      this.hair[base + 2] = this.anchors[s].z;
      for (let it = 0; it < 3; it++) {
        for (let n = 1; n < HAIR_NODES; n++) {
          const i = (s * HAIR_NODES + n) * 3;
          const p = i - 3;
          this.seg.set(this.hair[i] - this.hair[p], this.hair[i + 1] - this.hair[p + 1], this.hair[i + 2] - this.hair[p + 2]);
          const d = this.seg.length() || 1e-6;
          const diff = (d - HAIR_SEG) / d;
          if (n === 1) {
            this.hair[i] -= this.seg.x * diff;
            this.hair[i + 1] -= this.seg.y * diff;
            this.hair[i + 2] -= this.seg.z * diff;
          } else {
            this.hair[i] -= this.seg.x * diff * 0.5;
            this.hair[i + 1] -= this.seg.y * diff * 0.5;
            this.hair[i + 2] -= this.seg.z * diff * 0.5;
            this.hair[p] += this.seg.x * diff * 0.5;
            this.hair[p + 1] += this.seg.y * diff * 0.5;
            this.hair[p + 2] += this.seg.z * diff * 0.5;
          }
        }
        // keep the lower hair out of the head sphere; near anchors stay put
        this.tmp.copy(headP).addScaledVector(this.tmp2.set(0, 1, 0).applyQuaternion(headQ), -0.06);
        for (let n = 3; n < HAIR_NODES; n++) {
          const i = (s * HAIR_NODES + n) * 3;
          this.seg.set(this.hair[i] - this.tmp.x, this.hair[i + 1] - this.tmp.y, this.hair[i + 2] - this.tmp.z);
          const d = this.seg.length();
          if (d < 0.11 && d > 1e-6) {
            const push = (0.11 - d) / d;
            this.hair[i] += this.seg.x * push;
            this.hair[i + 1] += this.seg.y * push;
            this.hair[i + 2] += this.seg.z * push;
          }
        }
        // hang-down rest shape: strands fall below the shoulders, not into
        // the torso silhouette and never flip upward
        for (let n = 1; n < HAIR_NODES; n++) {
          const i = (s * HAIR_NODES + n) * 3;
          this.hair[i] += (this.anchors[s].x - this.hair[i]) * 0.06;
          this.hair[i + 1] += (this.anchors[s].y - n * HAIR_SEG - this.hair[i + 1]) * 0.12;
          this.hair[i + 2] += (this.anchors[s].z - this.hair[i + 2]) * 0.06;
        }
      }
    }

    // dress hem ring
    if (!this.dressEnabled)
      return;
    const rest = new THREE.Vector3();
    for (let n = 0; n < DRESS_NODES; n++) {
      const i = n * 3;
      for (let a = 0; a < 3; a++) {
        const cur = this.dress[i + a];
        const vel = (cur - this.dressPrev[i + a]) * 0.97;
        this.dressPrev[i + a] = cur;
        this.dress[i + a] = cur + vel + (a === 1 ? g * 0.6 : 0);
      }
      const ang = (n / DRESS_NODES) * Math.PI * 2;
      rest.set(Math.cos(ang) * DRESS_RADIUS, -DRESS_DROP, Math.sin(ang) * DRESS_RADIUS)
        .applyQuaternion(this.sk.rootQuat).add(this.sk.rootPos);
      this.dress[i] += (rest.x - this.dress[i]) * 0.22;
      this.dress[i + 1] += (rest.y - this.dress[i + 1]) * 0.22;
      this.dress[i + 2] += (rest.z - this.dress[i + 2]) * 0.22;
    }
    const restLen = 2 * DRESS_RADIUS * Math.sin(Math.PI / DRESS_NODES);
    for (let it = 0; it < 2; it++) {
      for (let n = 0; n < DRESS_NODES; n++) {
        const i = n * 3;
        const j = ((n + 1) % DRESS_NODES) * 3;
        this.seg.set(this.dress[j] - this.dress[i], this.dress[j + 1] - this.dress[i + 1], this.dress[j + 2] - this.dress[i + 2]);
        const d = this.seg.length() || 1e-6;
        const diff = ((d - restLen) / d) * 0.5;
        this.dress[i] += this.seg.x * diff;
        this.dress[i + 1] += this.seg.y * diff;
        this.dress[i + 2] += this.seg.z * diff;
        this.dress[j] -= this.seg.x * diff;
        this.dress[j + 1] -= this.seg.y * diff;
        this.dress[j + 2] -= this.seg.z * diff;
      }
      // push the hem out of the legs
      for (const side of ['Left', 'Right'] as const) {
        const thigh = this.sk.bone(`mixamorig:${side}UpLeg`);
        const shin = this.sk.bone(`mixamorig:${side}Leg`);
        if (thigh < 0 || shin < 0)
          continue;
        const a = this.sk.rootPos;
        const b = this.sk.worldPos[thigh];
        const c = this.sk.worldPos[shin];
        for (let n = 0; n < DRESS_NODES; n++) {
          const i = n * 3;
          this.tmp.set(this.dress[i], this.dress[i + 1], this.dress[i + 2]);
          for (const [p, q] of [[a, b], [b, c]] as const) {
            this.seg.subVectors(q, p);
            const t = Math.max(0, Math.min(1, this.tmp2.subVectors(this.tmp, p).dot(this.seg) / (this.seg.lengthSq() || 1e-6)));
            this.tmp2.copy(p).addScaledVector(this.seg, t);
            this.seg.subVectors(this.tmp, this.tmp2);
            const d = this.seg.length();
            if (d < 0.1 && d > 1e-6) {
              const push = (0.1 - d) / d;
              this.dress[i] += this.seg.x * push;
              this.dress[i + 1] += this.seg.y * push;
              this.dress[i + 2] += this.seg.z * push;
            }
          }
        }
      }
    }
  }
}
