import * as THREE from 'three';
import type {Rig} from '../physics/rig';
import type {SpringSkeleton} from '../physics/skeleton';
import type {Secondary} from '../physics/secondary';
import {createHairGeometry, updateHairGeometry} from './hair';

/**
 * Placeholder body: contour-only girl (blonde hair below the shoulders,
 * short A-line dress) built in code on the shared rig. Rendered as a black
 * fill with a white fresnel rim plus an inverted-hull silhouette, so in
 * ASCII she reads as a glowing outline with no interior detail.
 *
 * Contract for the real model: glTF/VRM with Mixamo bone names, Y-up,
 * metres, T-pose rest; swap this class for a loader returning the same
 * pivots/hair/dress anchors.
 */

const CONTOUR_VERTEX = /* glsl */ `
varying vec3 vN;
varying vec3 vV;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  vN = normalMatrix * normal;
  vV = -mv.xyz;
  gl_Position = projectionMatrix * mv;
}
`;

const CONTOUR_FRAGMENT = /* glsl */ `
precision highp float;
varying vec3 vN;
varying vec3 vV;
void main() {
  float rim = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 1.4);
  float body = 0.02 + 1.0 * rim;
  gl_FragColor = vec4(vec3(body), 1.0);
}
`;

const HULL_VERTEX = /* glsl */ `
void main() {
  vec3 p = position + normal * 0.024;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}
`;

const HULL_FRAGMENT = /* glsl */ `
precision highp float;
void main() { gl_FragColor = vec4(vec3(1.0), 1.0); }
`;

export function contourMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: CONTOUR_VERTEX,
    fragmentShader: CONTOUR_FRAGMENT,
    side: THREE.DoubleSide,
  });
}

export function hullMaterial(push = 0.024): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: HULL_VERTEX.replace('0.024', push.toFixed(4)),
    fragmentShader: HULL_FRAGMENT,
    side: THREE.BackSide,
  });
}

/** Anything the stage can dress with the choreography: placeholder or glTF. */
export interface Body {
  readonly group: THREE.Group;
  update(sk: SpringSkeleton, sec: Secondary): void;
}

const DRESS_NODES = 14;

interface Part {
  bone: number;
  pivot: THREE.Object3D;
}

export class PlaceholderBody {
  readonly group = new THREE.Group();
  private readonly parts: Part[] = [];
  private readonly contour = contourMaterial();
  private readonly hull = hullMaterial();
  private hairGeom!: THREE.BufferGeometry;
  private hairMesh!: THREE.Mesh;
  private dressGeom!: THREE.BufferGeometry;
  private dressMesh!: THREE.Mesh;
  private readonly tmp = new THREE.Vector3();
  private readonly upv = new THREE.Vector3();

  constructor(private readonly rig: Rig) {
    const Y = new THREE.Vector3(0, 1, 0);
    for (let b = 0; b < rig.boneCount; b++) {
      const def = rig.def.bones[b];
      const pivot = new THREE.Object3D();
      this.group.add(pivot);
      this.parts.push({bone: b, pivot});
      const rest = new THREE.Vector3(...def.rest).normalize();
      const len = def.len;
      const name = def.name;
      const addMesh = (geom: THREE.BufferGeometry, at: number, scale?: THREE.Vector3): void => {
        const mesh = new THREE.Mesh(geom, this.contour);
        const hullMesh = new THREE.Mesh(geom, this.hull);
        const holder = new THREE.Object3D();
        holder.quaternion.setFromUnitVectors(Y, rest);
        holder.position.copy(rest).multiplyScalar(at);
        if (scale)
          holder.scale.copy(scale);
        holder.add(mesh, hullMesh);
        pivot.add(holder);
      };
      if (name.includes('Shoulder') || name.includes('Hand')) {
        addMesh(new THREE.SphereGeometry(name.includes('Hand') ? 0.034 : 0.055, 12, 10), len * 0.9);
      } else if (name.includes('Head')) {
        addMesh(new THREE.SphereGeometry(1, 18, 14), len * 0.55, new THREE.Vector3(0.15, 0.185, 0.16));
      } else if (name.includes('Spine') && !name.includes('Spine1')) {
        // torso: hourglass lathe from hips to chest
        const pts = [
          new THREE.Vector2(0.15, 0),
          new THREE.Vector2(0.135, 0.1),
          new THREE.Vector2(0.112, 0.2),
          new THREE.Vector2(0.135, 0.3),
          new THREE.Vector2(0.12, 0.4),
          new THREE.Vector2(0.095, 0.435),
        ];
        addMesh(new THREE.LatheGeometry(pts, 20), 0);
      } else if (name.includes('Hips')) {
        addMesh(new THREE.SphereGeometry(1, 14, 10), 0.02, new THREE.Vector3(0.16, 0.11, 0.12));
      } else if (name.includes('UpLeg')) {
        addMesh(new THREE.CapsuleGeometry(0.062, len * 0.8, 6, 12), len * 0.5);
      } else if (name.includes(':LeftLeg') || name.includes(':RightLeg')) {
        addMesh(new THREE.CapsuleGeometry(0.046, len * 0.8, 6, 12), len * 0.5);
      } else if (name.includes('Foot')) {
        addMesh(new THREE.CapsuleGeometry(0.038, len * 0.7, 6, 10), len * 0.5);
      } else if (name.includes('Toe')) {
        addMesh(new THREE.SphereGeometry(0.035, 8, 6), len * 0.5);
      } else if (name.includes('ForeArm')) {
        addMesh(new THREE.CapsuleGeometry(0.031, len * 0.8, 6, 12), len * 0.5);
      } else if (name.includes('Arm')) {
        addMesh(new THREE.CapsuleGeometry(0.041, len * 0.8, 6, 12), len * 0.5);
      } else if (name.includes('Neck')) {
        addMesh(new THREE.CapsuleGeometry(0.042, len * 0.8, 6, 10), len * 0.5);
      }
      // joint spheres hide seams between rigid segments
      if (name.includes('Arm') || name.includes('Leg') || name.includes('Neck') || name.includes('Foot')) {
        const j = new THREE.Mesh(new THREE.SphereGeometry(name.includes('Leg') || name.includes('UpLeg') ? 0.05 : 0.036, 10, 8), this.contour);
        j.position.copy(rest).multiplyScalar(len);
        pivot.add(j);
      }
    }
    this.buildHair();
    this.buildDress();
  }

  private buildHair(): void {
    this.hairGeom = createHairGeometry();
    this.hairMesh = new THREE.Mesh(this.hairGeom, this.contour);
    this.hairMesh.frustumCulled = false;
    this.group.add(this.hairMesh);
  }

  private buildDress(): void {
    // waist ring + mid ring + hem ring
    const verts = DRESS_NODES * 3;
    this.dressGeom = new THREE.BufferGeometry();
    this.dressGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts * 3), 3));
    const idx: number[] = [];
    for (let ring = 0; ring < 2; ring++) {
      for (let n = 0; n < DRESS_NODES; n++) {
        const m = (n + 1) % DRESS_NODES;
        const a = ring * DRESS_NODES + n;
        const b = ring * DRESS_NODES + m;
        const c = (ring + 1) * DRESS_NODES + n;
        const d = (ring + 1) * DRESS_NODES + m;
        idx.push(a, c, b, b, c, d);
      }
    }
    this.dressGeom.setIndex(idx);
    this.dressMesh = new THREE.Mesh(this.dressGeom, this.contour);
    this.dressMesh.frustumCulled = false;
    this.group.add(this.dressMesh);
  }

  update(sk: SpringSkeleton, sec: Secondary): void {
    for (const part of this.parts) {
      const p = this.rig.parents[part.bone];
      part.pivot.position.copy(p <= 0 ? sk.rootPos : sk.worldPos[p]);
      part.pivot.quaternion.copy(sk.worldQuat[part.bone]);
    }

    updateHairGeometry(this.hairGeom, sec);

    // dress: waist ring on the hips, hem from the verlet ring
    const dp = this.dressGeom.getAttribute('position') as THREE.BufferAttribute;
    for (let n = 0; n < DRESS_NODES; n++) {
      const a = (n / DRESS_NODES) * Math.PI * 2;
      this.tmp.set(Math.cos(a) * 0.15, -0.03, Math.sin(a) * 0.15)
        .applyQuaternion(sk.rootQuat).add(sk.rootPos);
      dp.setXYZ(n, this.tmp.x, this.tmp.y, this.tmp.z);
      const h = n * 3;
      this.tmp.set(sec.dress[h], sec.dress[h + 1], sec.dress[h + 2]);
      dp.setXYZ(DRESS_NODES * 2 + n, this.tmp.x, this.tmp.y, this.tmp.z);
      this.upv.set(
        (dp.getX(n) + this.tmp.x) * 0.5,
        (dp.getY(n) + this.tmp.y) * 0.5 - 0.02,
        (dp.getZ(n) + this.tmp.z) * 0.5,
      );
      dp.setXYZ(DRESS_NODES + n, this.upv.x, this.upv.y, this.upv.z);
    }
    dp.needsUpdate = true;
    this.dressGeom.computeVertexNormals();
  }
}
