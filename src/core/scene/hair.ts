import * as THREE from 'three';
import {HAIR_NODES, HAIR_STRANDS, type Secondary} from '../physics/secondary';

const RADIAL = 5;

/** Tube-grid geometry for the verlet hair strands (world-space positions). */
export function createHairGeometry(): THREE.BufferGeometry {
  const geom = new THREE.BufferGeometry();
  const verts = HAIR_STRANDS * HAIR_NODES * RADIAL;
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts * 3), 3));
  const idx: number[] = [];
  for (let s = 0; s < HAIR_STRANDS; s++) {
    for (let n = 0; n < HAIR_NODES - 1; n++) {
      for (let r = 0; r < RADIAL; r++) {
        const a = (s * HAIR_NODES + n) * RADIAL + r;
        const b = (s * HAIR_NODES + n) * RADIAL + (r + 1) % RADIAL;
        const c = (s * HAIR_NODES + n + 1) * RADIAL + r;
        const d = (s * HAIR_NODES + n + 1) * RADIAL + (r + 1) % RADIAL;
        idx.push(a, c, b, b, c, d);
      }
    }
  }
  geom.setIndex(idx);
  return geom;
}

const tmp = new THREE.Vector3();
const tan = new THREE.Vector3();
const side = new THREE.Vector3();
const upv = new THREE.Vector3();

/** Refresh strand tubes from the simulation; call after Secondary.update. */
export function updateHairGeometry(geom: THREE.BufferGeometry, sec: Secondary): void {
  const pos = geom.getAttribute('position') as THREE.BufferAttribute;
  for (let s = 0; s < HAIR_STRANDS; s++) {
    for (let n = 0; n < HAIR_NODES; n++) {
      const i = (s * HAIR_NODES + n) * 3;
      tmp.set(sec.hair[i], sec.hair[i + 1], sec.hair[i + 2]);
      const j = (s * HAIR_NODES + Math.min(n + 1, HAIR_NODES - 1)) * 3;
      const k = (s * HAIR_NODES + Math.max(n - 1, 0)) * 3;
      tan.set(sec.hair[j] - sec.hair[k], sec.hair[j + 1] - sec.hair[k + 1], sec.hair[j + 2] - sec.hair[k + 2]);
      if (tan.lengthSq() < 1e-10)
        tan.set(0, -1, 0);
      tan.normalize();
      side.set(0, 1, 0);
      if (Math.abs(tan.dot(side)) > 0.95)
        side.set(1, 0, 0);
      side.crossVectors(tan, side).normalize();
      upv.crossVectors(side, tan).normalize();
      const radius = 0.028 * (1 - n / HAIR_NODES * 0.5);
      for (let r = 0; r < RADIAL; r++) {
        const a = (r / RADIAL) * Math.PI * 2;
        const vi = (s * HAIR_NODES + n) * RADIAL + r;
        pos.setXYZ(
          vi,
          tmp.x + (side.x * Math.cos(a) + upv.x * Math.sin(a)) * radius,
          tmp.y + (side.y * Math.cos(a) + upv.y * Math.sin(a)) * radius,
          tmp.z + (side.z * Math.cos(a) + upv.z * Math.sin(a)) * radius,
        );
      }
    }
  }
  pos.needsUpdate = true;
  geom.computeVertexNormals();
}
