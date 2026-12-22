import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {MotionLibrary} from '../src/core/choreo/library';
import {MotionPlayer} from '../src/core/choreo/player';
import {selectNext} from '../src/core/choreo/selector';
import {SpringSkeleton} from '../src/core/physics/skeleton';
import {FootLock} from '../src/core/physics/footik';
import {DisplayState} from '../src/core/state';

// Node fetch needs absolute URLs; serve the motion library from disk.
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

function liveState(bpm = 120): DisplayState {
  const s = new DisplayState();
  s.playing = true;
  s.bpm = bpm;
  s.tempoConfidence = 0.9;
  s.rms = 0.6;
  (s as any).hasFrame = true;
  (s as any).beatLocked = true;
  (s as any).nextBeatAt = performance.now() / 1000 + 0.5;
  (s as any).nextBeatBar = 0;
  return s;
}

test('library loads and clips are well-formed', async () => {
  const lib = await MotionLibrary.load('public/motions/');
  assert.ok(lib.clips.length >= 100);
  assert.equal(lib.rig.boneCount, 21);
  const clip = lib.clips[0];
  const data = await lib.data(clip.id);
  assert.equal(data.length, clip.frames * lib.rig.def.floatsPerFrame);
  assert.ok(data.every(v => Number.isFinite(v)));
  // quaternions normalized
  for (let f = 0; f < clip.frames; f += 37) {
    for (let k = 3; k < lib.rig.def.floatsPerFrame; k += 4) {
      const o = f * lib.rig.def.floatsPerFrame + k;
      const n = Math.hypot(data[o], data[o + 1], data[o + 2], data[o + 3]);
      assert.ok(Math.abs(n - 1) < 1e-3, `quat norm ${n}`);
    }
  }
});

test('selector respects tempo window and avoids current clip', async () => {
  const lib = await MotionLibrary.load('public/motions/');
  const state = liveState(120);
  const sel = selectNext(lib, state, null, []);
  assert.ok(sel);
  const ratio = sel!.clip.bpm / 120;
  assert.ok(ratio > 0.84 && ratio < 1.16);
  const again = selectNext(lib, state, sel!.clip.id, [sel!.clip.id]);
  assert.notEqual(again?.clip.id, sel!.clip.id);
});

test('transitions keep joint velocity bounded (no pose teleport)', async () => {
  const lib = await MotionLibrary.load('public/motions/');
  const rig = lib.rig;
  const player = new MotionPlayer(lib, rig);
  const state = liveState(120);
  const dt = 1 / 60;
  let prev = new Float32Array(player.pose);
  let maxJump = 0;
  let switches = 0;
  let lastId: string | null = null;
  for (let f = 0; f < 60 * 40; f++) {
    // drive bar edges so switches happen
    (state as any).nextBeatAt = performance.now() / 1000 + (f % 30 === 0 ? -0.01 : 0.4);
    state.downbeatPulse = f % 30 === 0 ? 1 : 0;
    player.update(dt, state);
    if (player.currentId !== lastId) {
      switches++;
      lastId = player.currentId;
    }
    for (let k = 3; k < player.pose.length; k += 4) {
      const dot = Math.abs(
        player.pose[k] * prev[k] + player.pose[k + 1] * prev[k + 1] +
        player.pose[k + 2] * prev[k + 2] + player.pose[k + 3] * prev[k + 3],
      );
      maxJump = Math.max(maxJump, 2 * Math.acos(Math.min(1, dot)));
    }
    prev.set(player.pose);
    await Promise.resolve(); // let async clip loads settle between frames
  }
  assert.ok(switches >= 2, `expected switches, got ${switches}`);
  // geodesic joint rotation per 16 ms frame; waacking hand whips reach
  // ~30 rad/s in the source mocap, teleports would be ~pi
  assert.ok(maxJump < 0.5, `max joint jump ${maxJump} rad`);
});

test('spring skeleton is stable and feet stay on the floor', async () => {
  const lib = await MotionLibrary.load('public/motions/');
  const rig = lib.rig;
  const sk = new SpringSkeleton(rig);
  const lock = new FootLock(sk);
  const player = new MotionPlayer(lib, rig);
  const state = liveState(120);
  const clip = lib.clips[0];
  (player as any).current = {meta: clip, data: await lib.data(clip.id)};
  (player as any).idleBlend = 0;
  let minY = 1e9;
  let maxSpeed = 0;
  const prev = new Float32Array(sk.local.length);
  for (let f = 0; f < 60 * 12; f++) {
    player.update(1 / 60, state);
    sk.update(1 / 60, player.pose);
    lock.update(1 / 60);
    if (f === 0) {
      prev.set(sk.local);
      continue;
    }
    for (let i = 0; i < sk.local.length; i++)
      assert.ok(Number.isFinite(sk.local[i]), 'NaN in skeleton');
    for (let b = 0; b < rig.boneCount; b++) {
      const o = b * 4;
      const dot = Math.abs(
        sk.local[o] * prev[o] + sk.local[o + 1] * prev[o + 1] +
        sk.local[o + 2] * prev[o + 2] + sk.local[o + 3] * prev[o + 3],
      );
      maxSpeed = Math.max(maxSpeed, 2 * Math.acos(Math.min(1, dot)));
    }
    prev.set(sk.local);
    await Promise.resolve();
    for (const side of ['Left', 'Right']) {
      const leg = sk.bone(`mixamorig:${side}Leg`);
      minY = Math.min(minY, sk.worldPos[leg].y);
    }
  }
  assert.ok(maxSpeed < 0.5, `joint speed ${maxSpeed} rad/frame`);
  assert.ok(minY > -0.06, `ankle below floor: ${minY}`);
});
