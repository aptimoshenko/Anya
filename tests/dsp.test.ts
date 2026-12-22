import test from 'node:test';
import assert from 'node:assert/strict';
import {FFT} from '../src/core/dsp/fft';
import {Analyzer, HOP_MS, HOP_RATE} from '../src/core/dsp/analyzer';
import {Orchestrator, REGION_IDS, type RegionId, type RegionState} from '../src/core/dsp/orchestrator';
import {ROLE_IDS, SAMPLE_RATE, type ScoreFrame} from '../src/core/protocol';
import {
  stereo, addTone, addKick, addHat, addNoiseBurst, makePopMix, makeOrchestralBed, makeDeepHouseMix, midi,
  type Stereo,
} from './synth';

function analyze(buf: Stereo, chunk = 480): ScoreFrame[] {
  const frames: ScoreFrame[] = [];
  const a = new Analyzer({onFrame: f => frames.push(f)});
  for (let off = 0; off < buf.left.length; off += chunk) {
    const n = Math.min(chunk, buf.left.length - off);
    a.pushStereo(buf.left.subarray(off, off + n), buf.right.subarray(off, off + n), ((off + n) / SAMPLE_RATE) * 1000);
  }
  return frames;
}

function avgRole(frames: ScoreFrame[], id: (typeof ROLE_IDS)[number], fromSec = 1, toSec = 99): number {
  const i = ROLE_IDS.indexOf(id);
  const slice = frames.filter(f => f.t / 1000 >= fromSec && f.t / 1000 <= toSec);
  if (!slice.length)
    return 0;
  return slice.reduce((s, f) => s + f.roles[i], 0) / slice.length;
}

function maxRole(frames: ScoreFrame[], id: (typeof ROLE_IDS)[number], fromSec = 0, toSec = 99): number {
  const i = ROLE_IDS.indexOf(id);
  return Math.max(0, ...frames.filter(f => f.t / 1000 >= fromSec && f.t / 1000 <= toSec).map(f => f.roles[i]));
}

test('FFT finds the frequency of a pure sine', () => {
  const N = 1024;
  const fft = new FFT(N);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const freq = 10;
  for (let i = 0; i < N; i++)
    re[i] = Math.sin((2 * Math.PI * freq * i) / N);
  fft.transform(re, im);
  let best = 0;
  let bestK = 0;
  for (let k = 1; k < N / 2; k++) {
    const p = re[k] * re[k] + im[k] * im[k];
    if (p > best) {
      best = p;
      bestK = k;
    }
  }
  assert.equal(bestK, freq);
});

test('chord and key detection on a sustained C major chord', () => {
  const buf = stereo(4.5);
  for (const n of [60, 64, 67, 72])
    addTone(buf, 0.05, 4.2, midi(n), 0.16, {harmonics: 4, pan: (n - 66) * 0.03});
  const frames = analyze(buf);
  const late = frames.filter(f => f.t > 2500);
  const chords = late.map(f => f.chord);
  assert.ok(chords.filter(c => c === 'C').length > chords.length * 0.7, `chords seen: ${[...new Set(chords)].join(',')}`);
  const last = frames[frames.length - 1];
  assert.ok(['C major', 'A minor'].includes(last.key), `unexpected key ${last.key}`);
  assert.equal(last.playing, true);
  assert.equal(last.chordConfidence > 0.5, true);
  // The sustained chord bed should call the legato strings; drums stay quiet.
  assert.ok(Math.max(avgRole(frames, 'cello', 2), avgRole(frames, 'violin', 2)) > 0.3, 'strings should carry a sustained chord');
  assert.ok(avgRole(frames, 'drum', 1) < 0.08);
});

test('kick-only material calls the drum, not the harp or bass', () => {
  const buf = stereo(5);
  for (let t = 0.2; t < 4.8; t += 0.5)
    addKick(buf, t, 0.9);
  const frames = analyze(buf);
  assert.ok(maxRole(frames, 'drum') > 0.5, `drum peak ${maxRole(frames, 'drum')}`);
  assert.ok(avgRole(frames, 'drum', 1) > avgRole(frames, 'bass', 1), 'drum should beat bass');
  assert.ok(avgRole(frames, 'harp', 1) < 0.12, `harp ${avgRole(frames, 'harp', 1)}`);
  assert.ok(frames.every(f => f.chord === '—'), 'kicks must not invent chords');
});

test('sustained 55 Hz bass lights the double bass, not the drum', () => {
  const buf = stereo(4);
  addTone(buf, 0.05, 3.8, 55, 0.4, {harmonics: 3});
  const frames = analyze(buf);
  assert.ok(avgRole(frames, 'bass', 1.5) > 0.55, `bass ${avgRole(frames, 'bass', 1.5)}`);
  assert.ok(avgRole(frames, 'drum', 1.5) < 0.15);
  assert.ok(avgRole(frames, 'bells', 1.5) < 0.1);
  assert.ok(frames.every(f => f.chord === '—'), 'a single bass note must not invent a chord');
});

test('pure high sine calls the flute and pure high noise calls the bells', () => {
  const tone = stereo(4);
  addTone(tone, 0.05, 3.8, 5000, 0.25, {harmonics: 1});
  const tf = analyze(tone);
  assert.ok(avgRole(tf, 'flute', 1.5) > 0.35, `flute ${avgRole(tf, 'flute', 1.5)}`);
  assert.ok(avgRole(tf, 'bells', 1.5) < avgRole(tf, 'flute', 1.5));

  const noise = stereo(4);
  for (let t = 0.2; t < 3.8; t += 0.25) {
    // high-passed hat-like bursts
    addHat(noise, t, 0.8, 0.09, 21);
    addNoiseBurst(noise, t, 0.25, 0.06, 9);
  }
  const nf = analyze(noise);
  assert.ok(maxRole(nf, 'bells') > 0.45, `bells ${maxRole(nf, 'bells')}`);
  assert.ok(avgRole(nf, 'flute', 1) < 0.25, `flute on noise ${avgRole(nf, 'flute', 1)}`);
});

test('pop mix: tempo, beats, chords and the whole ensemble', () => {
  const frames = analyze(makePopMix(10, 120));
  const late = frames.filter(f => f.t > 5000);
  const bpmAvg = late.reduce((s, f) => s + f.bpm, 0) / late.length;
  assert.ok(Math.abs(bpmAvg - 120) < 3, `bpm ${bpmAvg}`);
  assert.ok(late[late.length - 1].tempoConfidence > 0.5);

  // Beat phase should reset close to the actual beat times (0.2 + k * 0.5 s).
  for (const f of late) {
    const phase = f.beatPhase;
    const tSec = f.t / 1000;
    if (f.tempoConfidence > 0.7 && f.bpm > 0) {
      // beats happen at 0.2 + k*0.5; phase 0 is the beat, so refine away from wrap.
      const expected = ((tSec / 0.5) % 1 + 1) % 1;
      const dist = Math.min(Math.abs(phase - expected), 1 - Math.abs(phase - expected));
      assert.ok(dist < 0.16, `beat phase ${phase.toFixed(2)} at ${tSec.toFixed(2)}s expected ~${expected.toFixed(2)}`);
    }
  }

  const chords = new Set(frames.filter(f => f.t > 1500).map(f => f.chord));
  for (const expected of ['Am', 'F', 'C', 'G'])
    assert.ok(chords.has(expected), `missing chord ${expected}; got ${[...chords].join(',')}`);

  assert.ok(avgRole(frames, 'drum', 3) > 0.18, 'drum');
  assert.ok(avgRole(frames, 'bass', 3) > 0.35, 'bass');
  assert.ok(avgRole(frames, 'harp', 3) > 0.35, 'harp');
  assert.ok(avgRole(frames, 'bells', 3) > 0.25, 'bells');
  assert.ok(late.some(f => /^[A-G]/.test(f.key) && f.key.includes(' ')), 'a key should be found');
});

test('orchestral bed calls strings and harp, and quiet gaps decay to silence', () => {
  const bed = analyze(makeOrchestralBed(6));
  assert.ok(avgRole(bed, 'violin', 1) > 0.25);
  assert.ok(avgRole(bed, 'cello', 1) > 0.25);
  assert.ok(avgRole(bed, 'harp', 1) > 0.1);
  assert.ok(avgRole(bed, 'bells', 1) < 0.12, 'the bed has only very quiet bells');

  // Append 2 seconds of digital silence and make sure the analyzer goes idle.
  const silence = stereo(2);
  const silenceFrames = analyze(silence);
  assert.ok(silenceFrames.length > 20);
  let aFrame: ScoreFrame | null = null;
  const a = new Analyzer({onFrame: f => { aFrame = f; }});
  // Directly test the idle tick path used by the engine while capture is silent.
  let t = 0;
  for (let i = 0; i < 40; i++) {
    t += HOP_MS;
    a.idleTick(t);
  }
  const got = aFrame as ScoreFrame | null;
  assert.ok(got !== null);
  assert.equal(got!.playing, false);
  assert.ok(got!.level < 0.01);
  void HOP_RATE;
});

test('orchestrator maps HPSS archetypes to the intended roles', () => {
  const make = (partial: Partial<RegionState>): RegionState => ({
    h: 0, p: 0, pulseH: 0, pulseP: 0, sustainH: 0, sustainP: 0, flatness: 0.15, tonal: 0.9, legato: 0.8,
    ...partial,
  });
  const o = new Orchestrator();
  const hit = (over: Partial<Record<RegionId, Partial<RegionState>>> = {}) => {
    const r = {} as Record<RegionId, RegionState>;
    for (const id of REGION_IDS)
      r[id] = make(over[id] ?? {});
    return o.step({playing: true, regions: r, chordStrength: 0, chordConfidence: 0, chordPulse: 0});
  };
  // Percussive low hit -> drums only.
  let out = hit({sub: {p: 0.9, pulseP: 1, legato: 0.1}, low: {p: 0.8, pulseP: 0.7, legato: 0.1}});
  assert.ok(out.roles[0] > 0.5, 'kick should light drums');
  assert.ok(out.roles[1] < 0.1, 'a kick without harmonic sustain is not a bass');
  // Sustained tonal bass -> double bass.
  for (let i = 0; i < 28; i++)
    out = hit({sub: {h: 0.9, tonal: 1, sustainH: 0.9, legato: 0.85}, low: {h: 0.8, tonal: 0.95, sustainH: 0.9, legato: 0.85}});
  assert.ok(out.roles[1] > 0.45, `bass ${out.roles[1]}`);
  assert.ok(out.roles[0] < 0.15, 'no percussive pulse, no drums');
  // Legato mid bed -> violins, not harp; a busy plucked mid layer -> harp.
  for (let i = 0; i < 16; i++)
    out = hit({mid: {h: 0.9, tonal: 0.95, sustainH: 0.9, legato: 0.95}});
  assert.ok(out.roles[3] > 0.4, `violin ${out.roles[3]}`);
  assert.ok(out.roles[4] < 0.2, `legato pad should not call the harp (${out.roles[4]})`);
  for (let i = 0; i < 16; i++)
    out = hit({lowMid: {h: 0.8, tonal: 0.9, sustainH: 0.7, legato: 0.05, pulseH: 0.7}, mid: {h: 0.8, tonal: 0.9, sustainH: 0.7, legato: 0.05, pulseH: 0.7}});
  assert.ok(out.roles[4] > 0.35, `harp on plucks ${out.roles[4]}`);
  // High percussive hits -> bells; high tonal bed -> flute.
  out = hit({high: {h: 0.05, p: 0.9, pulseP: 1, sustainP: 0.8, tonal: 0.1, legato: 0.05}, air: {p: 0.7, pulseP: 0.8, sustainP: 0.6, tonal: 0.1, legato: 0.05}});
  assert.ok(out.roles[7] > 0.45, `bells ${out.roles[7]}`);
  assert.ok(out.roles[6] < 0.12, `percussive noise must not call the flute (${out.roles[6]})`);
  for (let i = 0; i < 18; i++)
    out = hit({high: {h: 0.8, tonal: 0.95, sustainH: 0.85, legato: 0.95}});
  assert.ok(out.roles[6] > 0.35, `flute ${out.roles[6]}`);
  // Sustained harmonic layers share a spotlight budget instead of all hitting 1.0.
  for (let i = 0; i < 80; i++)
    out = hit({
      lowMid: {h: 0.9, tonal: 0.95, sustainH: 0.9, legato: 0.95},
      mid: {h: 0.9, tonal: 0.95, sustainH: 0.9, legato: 0.95},
      upperMid: {h: 0.9, tonal: 0.95, sustainH: 0.9, legato: 0.95},
      high: {h: 0.9, tonal: 0.95, sustainH: 0.9, legato: 0.95},
    });
  const sum = out.roles[2] + out.roles[3] + out.roles[5] + out.roles[6];
  assert.ok(sum <= 1.22, `sustained role budget exceeded: ${sum}`);
  // Mid noise hit (clap/snare) -> drums.
  const o2 = new Orchestrator();
  const r = {} as Record<RegionId, RegionState>;
  for (const id of REGION_IDS) r[id] = make({});
  r.mid = make({p: 0.95, pulseP: 1, sustainP: 0.8, legato: 0.1, tonal: 0.2});
  const clap = o2.step({playing: true, regions: r, chordStrength: 0, chordConfidence: 0, chordPulse: 0});
  assert.ok(clap.roles[0] > 0.3, `clap should call drums (${clap.roles[0]})`);
});

test('deep-house loop: kick, bass, hats and chord stabs are separated', () => {
  const frames = analyze(makeDeepHouseMix(12, 122));
  const late = frames.filter(f => f.t > 3500 && f.t < 11500);
  const bpm = late.reduce((s, f) => s + f.bpm, 0) / late.length;
  assert.ok(Math.abs(bpm - 122) < 3, `bpm ${bpm}`);
  assert.ok(avgRole(frames, 'drum', 3, 11) > 0.25, `drum ${avgRole(frames, 'drum', 3, 11)}`);
  assert.ok(avgRole(frames, 'bass', 3, 11) > 0.35, `bass ${avgRole(frames, 'bass', 3, 11)}`);
  assert.ok(avgRole(frames, 'bells', 3, 11) > 0.3, `bells ${avgRole(frames, 'bells', 3, 11)}`);
  // No brass or flute material in this fixture: they must stay dark.
  assert.ok(avgRole(frames, 'brass', 2, 12) < 0.08, `brass ${avgRole(frames, 'brass', 2, 12)}`);
  assert.ok(avgRole(frames, 'flute', 2, 12) < 0.08, `flute ${avgRole(frames, 'flute', 2, 12)}`);
  // Beat grid should be locked and land on the synthetic 122 BPM quarter notes.
  assert.ok(late[late.length - 1].tempoConfidence > 0.4);
  const chords = new Set(late.map(f => f.chord));
  assert.ok([...chords].some(c => c.startsWith('A') || c.endsWith('m') || c.startsWith('C') || c.startsWith('F')), `chords seen: ${[...chords].join(',')}`);
});

test('push events and beat metadata are emitted for the renderer', () => {
  const frames = analyze(makePopMix(6, 120));
  const eventFrames = frames.filter(f => f.events.length > 0);
  assert.ok(eventFrames.length > frames.length * 0.1, 'expected a healthy stream of push events');
  const roleEvents = frames.flatMap(f => f.events.filter(e => e.r >= 0 && e.r < ROLE_IDS.length));
  const beatEvents = frames.flatMap(f => f.events.filter(e => e.beat));
  assert.ok(roleEvents.length > 10, `role events ${roleEvents.length}`);
  assert.ok(beatEvents.length > 2, `beat events ${beatEvents.length}`);
  assert.ok(roleEvents.every(e => e.age >= 0 && e.s >= 0 && e.s <= 1));
  assert.ok(beatEvents.every(e => e.bar !== undefined && e.bar >= 0 && e.bar <= 3));
  assert.ok(frames.every(f => f.beatIndex >= 0 && f.beatIndex <= 3 && f.barPhase >= 0 && f.barPhase < 1.0001));
  assert.ok(frames.every(f => f.flatness >= 0 && f.flatness <= 1));
});
