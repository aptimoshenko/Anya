import * as THREE from 'three';
import {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';
import type {Rig} from '../physics/rig';
import type {SpringSkeleton} from '../physics/skeleton';
import type {Secondary} from '../physics/secondary';
import {contourMaterial, type Body} from './body';
import {createHairGeometry, updateHairGeometry} from './hair';

/**
 * Real character body: glTF/VRM-exported glb with Mixamo bone names.
 * Driven by rest-delta retargeting:
 *   world_node = world_rig(b) · inv(rest_rig(b)) · rest_model(b)
 * so any proportioned model follows the same choreography and physics.
 * Materials are replaced with the contour shader (skinning-aware) plus an
 * inverted hull, keeping the monochrome outline style.
 */

const SKIN_CONTOUR_VERTEX = /* glsl */ `
#include <common>
#include <skinning_pars_vertex>
varying vec3 vN;
varying vec3 vV;
void main() {
  #include <beginnormal_vertex>
  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #include <defaultnormal_vertex>
  vN = normalize(normalMatrix * transformedNormal);
  #include <begin_vertex>
  #include <skinning_vertex>
  #include <project_vertex>
  vV = -mvPosition.xyz;
}
`;

const SKIN_HULL_VERTEX = /* glsl */ `
#include <common>
#include <skinning_pars_vertex>
void main() {
  #include <beginnormal_vertex>
  #include <skinbase_vertex>
  #include <skinnormal_vertex>
  #include <defaultnormal_vertex>
  #include <begin_vertex>
  #include <skinning_vertex>
  transformed += normalize(transformedNormal) * 0.02;
  #include <project_vertex>
}
`;

const CONTOUR_FRAGMENT = /* glsl */ `
precision highp float;
varying vec3 vN;
varying vec3 vV;
void main() {
  float rim = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 1.4);
  gl_FragColor = vec4(vec3(0.02 + rim), 1.0);
}
`;

const HULL_FRAGMENT = /* glsl */ `
precision highp float;
void main() { gl_FragColor = vec4(vec3(1.0), 1.0); }
`;

export interface BodyConfig {
  url: string;
  /** Run the verlet hair/dress layer (false when the model skins its own). */
  secondary?: boolean;
  hairAnchors?: string[];
}

export function normName(n: string): string {
  return n.replace(/^mixamorig[:_]?/i, '').toLowerCase();
}

export class GltfBody implements Body {
  readonly group = new THREE.Group();
  readonly hairAnchorNodes: THREE.Object3D[] = [];
  readonly secondaryEnabled: boolean;
  /** Verlet strand tubes, rendered when the secondary layer is enabled. */
  hairMesh: THREE.Mesh | null = null;
  private hairGeom: THREE.BufferGeometry | null = null;
  private readonly nodes: THREE.Object3D[] = [];
  private readonly restModel: THREE.Matrix4[] = [];
  private readonly invRestRig: THREE.Matrix4[] = [];
  private readonly desired: THREE.Matrix4[] = [];
  private readonly tmp = new THREE.Matrix4();
  private readonly tmpQ = new THREE.Quaternion();
  private readonly tmpV = new THREE.Vector3();
  private readonly tmpS = new THREE.Vector3();
  private readonly unit = new THREE.Vector3(1, 1, 1);

  private constructor(
    private readonly rig: Rig,
    private readonly root: THREE.Object3D,
    config: BodyConfig,
  ) {
    this.secondaryEnabled = config.secondary !== false;
    this.group.add(root);
  }

  static async load(config: BodyConfig, rig: Rig): Promise<GltfBody> {
    const res = await fetch(config.url);
    if (!res.ok)
      throw new Error(`model ${config.url}: ${res.status}`);
    const buf = await res.arrayBuffer();
    const gltf = await new GLTFLoader().parseAsync(buf, '');
    const root = gltf.scene;
    root.updateMatrixWorld(true);

    const byName = new Map<string, THREE.Object3D>();
    root.traverse(o => byName.set(normName(o.name), o));
    const nodes: THREE.Object3D[] = [];
    for (const bone of rig.def.bones) {
      const node = byName.get(normName(bone.name));
      if (!node)
        throw new Error(`model missing bone ${bone.name}`);
      nodes.push(node);
    }

    // uniform scale to the rig's stature, measured on the rest pose
    const box = new THREE.Box3().setFromObject(root);
    const height = box.max.y - box.min.y;
    if (height > 0.2)
      root.scale.multiplyScalar(1.62 / height);
    root.updateMatrixWorld(true);

    const body = new GltfBody(rig, root, config);
    body.nodes.push(...nodes);
    for (const node of nodes)
      body.restModel.push(node.matrixWorld.clone());

    // rig rest world matrices: identity locals, root at standing height
    const restPos: THREE.Vector3[] = [];
    const rootRest = new THREE.Vector3(0, 0.98, 0);
    for (let b = 0; b < rig.boneCount; b++) {
      const p = rig.parents[b];
      const start = p <= 0 ? rootRest : restPos[p];
      restPos.push(start.clone().add(new THREE.Vector3(...rig.def.bones[b].rest).normalize().multiplyScalar(rig.def.bones[b].len)));
      body.invRestRig.push(new THREE.Matrix4().compose(start, new THREE.Quaternion(), body.unit).invert());
      body.desired.push(new THREE.Matrix4());
    }

    // contour style over the model's own materials
    const contour = new THREE.ShaderMaterial({
      vertexShader: SKIN_CONTOUR_VERTEX,
      fragmentShader: CONTOUR_FRAGMENT,
      side: THREE.DoubleSide,
    });
    const hull = new THREE.ShaderMaterial({
      vertexShader: SKIN_HULL_VERTEX,
      fragmentShader: HULL_FRAGMENT,
      side: THREE.BackSide,
    });
    const skinned: THREE.SkinnedMesh[] = [];
    root.traverse(o => {
      if ((o as THREE.Mesh).isMesh)
        skinned.push(o as THREE.SkinnedMesh);
    });
    for (const mesh of skinned) {
      mesh.material = contour;
      if (mesh.isSkinnedMesh && mesh.parent) {
        // sibling, not child: a child would apply the mesh transform twice
        const outline = new THREE.SkinnedMesh(mesh.geometry, hull);
        outline.skeleton = mesh.skeleton;
        outline.bindMatrix.copy(mesh.bindMatrix);
        outline.bindMatrixInverse.copy(mesh.bindMatrixInverse);
        outline.position.copy(mesh.position);
        outline.quaternion.copy(mesh.quaternion);
        outline.scale.copy(mesh.scale);
        outline.frustumCulled = false;
        mesh.parent.add(outline);
      }
      mesh.frustumCulled = false;
    }

    for (const name of config.hairAnchors ?? []) {
      const node = byName.get(normName(name));
      if (node)
        body.hairAnchorNodes.push(node);
    }
    if (body.secondaryEnabled) {
      body.hairGeom = createHairGeometry();
      body.hairMesh = new THREE.Mesh(body.hairGeom, contourMaterial());
      body.hairMesh.frustumCulled = false;
      body.group.add(body.hairMesh);
    }
    return body;
  }

  update(sk: SpringSkeleton, sec: Secondary): void {
    for (let b = 0; b < this.rig.boneCount; b++) {
      const p = this.rig.parents[b];
      const start = p <= 0 ? sk.rootPos : sk.worldPos[p];
      this.tmp.compose(start, sk.worldQuat[b], this.unit);
      this.tmp.multiply(this.invRestRig[b]);
      this.desired[b].copy(this.tmp).multiply(this.restModel[b]);
    }
    this.root.updateMatrixWorld(true);
    for (let b = 0; b < this.rig.boneCount; b++) {
      const p = this.rig.parents[b];
      // actual glTF parent (armature for the root bone) may carry its own rest transform
      const parentWorld = p <= 0
        ? (this.nodes[b].parent?.matrixWorld ?? this.root.matrixWorld)
        : this.desired[p];
      this.tmp.copy(parentWorld).invert().multiply(this.desired[b]);
      this.tmp.decompose(this.tmpV, this.tmpQ, this.tmpS);
      const node = this.nodes[b];
      node.matrixAutoUpdate = false;
      node.position.copy(this.tmpV);
      node.quaternion.copy(this.tmpQ);
      node.scale.copy(this.tmpS);
      node.updateMatrix();
    }
    this.group.updateMatrixWorld(true);
    if (this.hairGeom)
      updateHairGeometry(this.hairGeom, sec);
  }
}
