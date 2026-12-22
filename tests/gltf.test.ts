import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {MotionLibrary} from '../src/core/choreo/library';
import {MotionPlayer} from '../src/core/choreo/player';
import {SpringSkeleton} from '../src/core/physics/skeleton';
import {Secondary} from '../src/core/physics/secondary';
import {GltfBody} from '../src/core/scene/gltf-body';
import {DisplayState} from '../src/core/state';

// Node fetch needs absolute URLs; serve fixture + library from disk.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = String(input);
  if (url.startsWith('http'))
    return realFetch(input, init);
  const buf = fs.readFileSync(path.resolve(process.cwd(), url));
  return {
    ok: true,
    status: 200,
    json: async () => JSON.parse(buf.toString('utf8')),
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  } as any;
}) as any;

function liveState(): DisplayState {
  const s = new DisplayState();
  s.playing = true;
  s.bpm = 120;
  s.tempoConfidence = 0.9;
  (s as any).hasFrame = true;
  (s as any).beatLocked = true;
  (s as any).nextBeatAt = performance.now() / 1000 + 0.5;
  (s as any).nextBeatBar = 0;
  return s;
}

test('glTF body loads a Mixamo rig and follows the skeleton', async () => {
  const lib = await MotionLibrary.load('public/motions/');
  const rig = lib.rig;
  const body = await GltfBody.load({url: 'public/fixtures/Xbot.glb'}, rig);
  const nodes = (body as any).nodes as THREE.Object3D[];
  assert.equal(nodes.length, rig.boneCount);

  const sk = new SpringSkeleton(rig);
  const sec = new Secondary(sk);
  const player = new MotionPlayer(lib, rig);
  (player as any).current = {meta: lib.clips[0], data: await lib.data(lib.clips[0].id)};
  (player as any).idleBlend = 0;
  const state = liveState();

  const restQ: THREE.Quaternion[] = (body as any).restModel.map((m: THREE.Matrix4) =>
    new THREE.Quaternion().setFromRotationMatrix(m).normalize());
  const wq = new THREE.Quaternion();
  const expect = new THREE.Quaternion();
  for (let f = 0; f < 120; f++) {
    player.update(1 / 60, state);
    sk.update(1 / 60, player.pose);
    body.update(sk, sec);
    await Promise.resolve();
    if (f % 30 === 29) {
      for (let b = 0; b < rig.boneCount; b++) {
        const node = nodes[b];
        assert.ok(Number.isFinite(node.position.x + node.position.y + node.position.z), 'NaN bone position');
        // world orientation = rig world quat · model rest quat
        node.getWorldQuaternion(wq);
        expect.copy(sk.worldQuat[b]).multiply(restQ[b]);
        const dot = Math.abs(wq.dot(expect));
        assert.ok(dot > 0.999, `bone ${rig.def.bones[b].name} orientation off: ${dot}`);
      }
    }
  }
});

test('missing model falls back to a rejection, not a crash', async () => {
  const lib = await MotionLibrary.load('public/motions/');
  await assert.rejects(() => GltfBody.load({url: 'public/fixtures/nope.glb'}, lib.rig));
});

test('glTF body renders verlet hair when secondary is enabled', async () => {
  const lib = await MotionLibrary.load('public/motions/');
  const body = await GltfBody.load({url: 'public/fixtures/Xbot.glb'}, lib.rig);
  assert.ok(body.hairMesh, 'hair mesh missing with secondary enabled');
  const count = body.hairMesh!.geometry.getAttribute('position').count;
  assert.equal(count, 7 * 7 * 5);
  const off = await GltfBody.load({url: 'public/fixtures/Xbot.glb', secondary: false}, lib.rig);
  assert.equal(off.hairMesh, null);
});

test('validator accepts the Mixamo fixture', async () => {
  const {validateModel} = await import('../tools/validate-model');
  const report = await validateModel('public/fixtures/Xbot.glb');
  assert.deepEqual(report.errors, []);
  assert.ok(report.ok);
});
