import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {GLTFLoader} from 'three/examples/jsm/loaders/GLTFLoader.js';
import {Rig} from '../src/core/physics/rig';
import {normName} from '../src/core/scene/gltf-body';

/**
 * Headless contract check for a character glb before plugging it into Anya.
 * Errors block (missing bones / no mesh); warnings describe rest-pose and
 * orientation deviations that the rest-delta retarget will carry over.
 *
 * Usage: npm run validate:model -- path/to/model.glb
 */
export interface Report {
  ok: boolean;
  errors: string[];
  warnings: string[];
  info: string[];
}

export async function validateModel(file: string): Promise<Report> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const info: string[] = [];
  const rigDef = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'public/motions/rig.json'), 'utf8'));
  const rig = new Rig(rigDef);
  const buf = fs.readFileSync(path.resolve(process.cwd(), file));
  const gltf = await new GLTFLoader().parseAsync(
    buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    '',
  );
  const root = gltf.scene;
  root.updateMatrixWorld(true);

  const byName = new Map<string, THREE.Object3D>();
  let meshes = 0;
  let skinned = 0;
  root.traverse(o => {
    byName.set(normName(o.name), o);
    if ((o as THREE.Mesh).isMesh) {
      meshes++;
      if ((o as THREE.SkinnedMesh).isSkinnedMesh)
        skinned++;
    }
  });
  if (meshes === 0)
    errors.push('в файле нет мешей');

  const nodes: THREE.Object3D[] = [];
  for (const bone of rig.def.bones) {
    const node = byName.get(normName(bone.name));
    if (!node)
      errors.push(`нет кости ${bone.name}`);
    else
      nodes.push(node);
  }
  info.push(`костей найдено: ${nodes.length}/${rig.boneCount}, мешей: ${meshes} (skinned: ${skinned})`);

  const box = new THREE.Box3().setFromObject(root);
  const height = box.max.y - box.min.y;
  info.push(`рост rest-позы: ${height.toFixed(2)} м → авто-масштаб ×${(1.62 / Math.max(height, 0.2)).toFixed(2)}`);
  if (height < 0.5 || height > 5)
    warnings.push('рост вне разумного диапазона — проверь единицы экспорта');

  const world = (n: THREE.Object3D): THREE.Vector3 => n.getWorldPosition(new THREE.Vector3());
  const get = (name: string): THREE.Object3D | undefined => byName.get(normName(name));

  // rest arms should be horizontal (T-pose); droop carries into every pose
  for (const side of ['Left', 'Right']) {
    const sh = get(`${side}Shoulder`);
    const arm = get(`${side}Arm`);
    if (sh && arm) {
      const dir = world(arm).sub(world(sh)).normalize();
      const droop = Math.asin(Math.min(1, Math.abs(dir.y))) * 180 / Math.PI;
      if (droop > 25)
        warnings.push(`${side}Arm опущена на ${droop.toFixed(0)}° от горизонтали (A-pose?) — руки будут висеть ниже хореографии`);
    }
  }
  // facing: toes should point +Z in rest
  const foot = get('LeftFoot');
  const toe = get('LeftToeBase');
  if (foot && toe) {
    const dir = world(toe).sub(world(foot)).normalize();
    if (dir.z < 0)
      warnings.push('носки смотрят в -Z: модель будет танцевать спиной к камере — разверни root на 180° перед экспортом');
    else
      info.push('ориентация rest: носки в +Z ✓');
  }
  // hair / dress candidates: meshes hanging off Head / Hips
  for (const anchor of ['Head', 'Hips']) {
    const node = get(anchor);
    if (!node)
      continue;
    let attached = 0;
    node.traverse(o => {
      if ((o as THREE.Mesh).isMesh && o !== node)
        attached++;
    });
    info.push(`мешей-детей на ${anchor}: ${attached} (волосы/платье)`);
  }
  return {ok: errors.length === 0, errors, warnings, info};
}

const invokedDirectly = process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]));
if (invokedDirectly) {
  const file = process.argv[2] ?? 'public/fixtures/Xbot.glb';
  validateModel(file).then(r => {
    console.log(`[validate] ${file}`);
    for (const line of r.info)
      console.log(`  info: ${line}`);
    for (const line of r.warnings)
      console.log(`  WARN: ${line}`);
    for (const line of r.errors)
      console.log(`  ERROR: ${line}`);
    console.log(r.ok ? '[validate] OK — модель можно подключать' : '[validate] FAILED — исправь ошибки выше');
    process.exit(r.ok ? 0 : 1);
  }).catch(e => {
    console.error('[validate] не удалось прочитать модель:', (e as Error).message);
    process.exit(1);
  });
}
