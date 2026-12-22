import {SAMPLE_RATE} from '../src/core/protocol';

export interface Stereo {
  left: Float32Array;
  right: Float32Array;
}

export function stereo(seconds: number): Stereo {
  const n = Math.round(seconds * SAMPLE_RATE);
  return {left: new Float32Array(n), right: new Float32Array(n)};
}

/** Deterministic pseudo-random generator for reproducible noise fixtures. */
export function rng(seed = 1): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

export function addTone(
  buf: Stereo,
  startSec: number,
  durSec: number,
  freq: number,
  amp: number,
  opts: {pan?: number; harmonics?: number; attack?: number; release?: number; vibrato?: number} = {},
): void {
  const pan = opts.pan ?? 0;
  const harmonics = opts.harmonics ?? 1;
  const attack = opts.attack ?? 0.02;
  const release = opts.release ?? 0.05;
  const vibrato = opts.vibrato ?? 0;
  const start = Math.floor(startSec * SAMPLE_RATE);
  const len = Math.floor(durSec * SAMPLE_RATE);
  const gl = Math.sqrt(0.5 * (1 - pan));
  const gr = Math.sqrt(0.5 * (1 + pan));
  for (let i = 0; i < len; i++) {
    const idx = start + i;
    if (idx >= buf.left.length)
      break;
    const t = i / SAMPLE_RATE;
    const env = Math.min(1, t / attack, (durSec - t) / release);
    const phaseMod = vibrato ? Math.sin(2 * Math.PI * 5.2 * t) * vibrato : 0;
    let s = 0;
    for (let h = 1; h <= harmonics; h++) {
      const f = freq * h;
      if (f > 16000)
        break;
      s += Math.sin(2 * Math.PI * f * t + phaseMod * h) / Math.pow(h, 1.15);
    }
    s *= amp * Math.max(0, env);
    buf.left[idx] += s * gl;
    buf.right[idx] += s * gr;
  }
}

export function addKick(buf: Stereo, startSec: number, amp = 0.9): void {
  const start = Math.floor(startSec * SAMPLE_RATE);
  const len = Math.floor(0.28 * SAMPLE_RATE);
  for (let i = 0; i < len; i++) {
    const idx = start + i;
    if (idx >= buf.left.length)
      break;
    const t = i / SAMPLE_RATE;
    const f = 48 + 110 * Math.exp(-t * 22);
    const env = Math.exp(-t * 11) * Math.min(1, t / 0.002);
    const s = Math.sin(2 * Math.PI * (48 * t + (110 / 22) * (1 - Math.exp(-t * 22)))) * env * amp;
    buf.left[idx] += s;
    buf.right[idx] += s;
  }
}

export function addHat(buf: Stereo, startSec: number, amp = 0.25, dur = 0.035, seed = 7): void {
  const start = Math.floor(startSec * SAMPLE_RATE);
  const len = Math.floor(dur * SAMPLE_RATE);
  const r = rng(seed + Math.floor(startSec * 997));
  let prev = 0;
  for (let i = 0; i < len; i++) {
    const idx = start + i;
    if (idx >= buf.left.length)
      break;
    const t = i / SAMPLE_RATE;
    const w = r() * 2 - 1;
    const hp = w - prev;
    prev = w;
    const env = Math.exp(-t * 90) * amp;
    const s = hp * env;
    buf.left[idx] += s * 0.8;
    buf.right[idx] += s * 1.0;
  }
}

export function addNoiseBurst(buf: Stereo, startSec: number, amp = 0.5, dur = 0.12, seed = 11): void {
  const start = Math.floor(startSec * SAMPLE_RATE);
  const len = Math.floor(dur * SAMPLE_RATE);
  const r = rng(seed + Math.floor(startSec * 131));
  for (let i = 0; i < len; i++) {
    const idx = start + i;
    if (idx >= buf.left.length)
      break;
    const t = i / SAMPLE_RATE;
    const env = Math.exp(-t * 28) * amp;
    const s = (r() * 2 - 1) * env;
    buf.left[idx] += s * 0.7;
    buf.right[idx] += s;
  }
}

export function mix(...bufs: Stereo[]): Stereo {
  const n = Math.max(...bufs.map(b => b.left.length));
  const out = stereo(0);
  out.left = new Float32Array(n);
  out.right = new Float32Array(n);
  for (const b of bufs) {
    for (let i = 0; i < b.left.length; i++) {
      out.left[i] += b.left[i];
      out.right[i] += b.right[i];
    }
  }
  return out;
}

export function midi(note: number): number {
  return 440 * Math.pow(2, (note - 69) / 12);
}

/** A short synthetic pop/rock-ish arrangement for DSP and UI tests. */
export function makePopMix(seconds = 8, bpm = 120): Stereo {
  const out = stereo(seconds);
  const beat = 60 / bpm;
  // Kick on every beat, snare-ish noise on 2 and 4, hats on eighths.
  for (let t = 0; t < seconds - 0.3; t += beat) {
    const b = Math.round(t / beat);
    addKick(out, t, b % 4 === 0 ? 0.85 : 0.7);
    if (b % 2 === 1)
      addNoiseBurst(out, t, 0.32, 0.11, 3);
    addHat(out, t, 0.22, 0.03, 5);
    addHat(out, t + beat / 2, 0.16, 0.03, 6);
  }
  // Bass line, mostly stepwise around A2.
  const bassNotes = [45, 45, 48, 47, 45, 45, 50, 48];
  for (let t = 0, i = 0; t < seconds - 0.25; t += beat / 2, i++)
    addTone(out, t, beat / 2 * 0.85, midi(bassNotes[i % bassNotes.length] - 12), 0.22, {harmonics: 3, attack: 0.008});
  // Chord pad: Am - F - C - G, one bar each.
  const chords = [
    [57, 60, 64, 69],
    [53, 57, 60, 65],
    [48, 52, 55, 60],
    [55, 59, 62, 67],
  ];
  const bar = beat * 4;
  for (let t = 0, i = 0; t < seconds; t += bar, i++) {
    const chord = chords[i % chords.length];
    for (const n of chord)
      addTone(out, t, Math.min(bar, seconds - t), midi(n), 0.055, {harmonics: 4, attack: 0.06, release: 0.2, vibrato: 0.002});
  }
  // A little melody in the mid/upper-mid register.
  const mel = [76, 72, 74, 76, 79, 76, 72, 74, 76, 74, 72, 71, 72, 74, 76, 79];
  for (let t = 0, i = 0; t < seconds - 0.2; t += beat / 2, i++)
    addTone(out, t, beat / 2 * 0.9, midi(mel[i % mel.length]), 0.08, {harmonics: 3, attack: 0.01, release: 0.06, pan: (i % 3 - 1) * 0.35});
  return out;
}

/** A warm sustained orchestral-ish chord bed with timpani accents. */
export function makeOrchestralBed(seconds = 6): Stereo {
  const out = stereo(seconds);
  const chords = [
    [48, 55, 60, 64, 67, 72],
    [45, 52, 57, 60, 64, 69],
  ];
  const bar = seconds / 2;
  for (let i = 0; i < 2; i++) {
    const t0 = i * bar;
    chords[i].forEach((n, j) => {
      addTone(out, t0, bar - 0.05, midi(n), 0.08, {
        harmonics: 5,
        attack: 0.18,
        release: 0.2,
        pan: (j - 2.5) * 0.12,
        vibrato: 0.0015,
      });
    });
    // Timpani-like low thump at the start of each bar.
    addKick(out, t0, 0.55);
    addTone(out, t0 + bar * 0.5, 0.4, 55, 0.3, {harmonics: 2, attack: 0.01, release: 0.1});
    // Sparse bell / triangle sparkles.
    for (let k = 0; k < 5; k++)
      addTone(out, t0 + k * bar / 5 + 0.08, 0.35, midi(88 + k * 2), 0.05, {harmonics: 1, attack: 0.002, release: 0.3, pan: k % 2 ? 0.4 : -0.4});
  }
  return out;
}

/** A 122 BPM deep-house style loop: 4/4 kick, offbeat hats, sub bass, chord stabs and a pluck. */
export function makeDeepHouseMix(seconds = 12, bpm = 122): Stereo {
  const out = stereo(seconds);
  const beat = 60 / bpm;
  const bar = beat * 4;
  const chords = [
    [57, 60, 64, 67], // Am7
    [53, 57, 60, 64], // Fmaj7
    [48, 52, 55, 59], // Cmaj7
    [55, 59, 62, 65], // G7
  ];
  // Kick: four on the floor.
  for (let t = 0; t < seconds - 0.3; t += beat)
    addKick(out, t, 0.9);
  // Clap on 2 and 4 (mid noise burst), hats on every offbeat eighth.
  for (let b = 0, t = 0; t < seconds - 0.1; t += beat, b++) {
    if (b % 2 === 1)
      addNoiseBurst(out, t, 0.26, 0.09, 13);
    addHat(out, t + beat * 0.5, 0.3, 0.035, 21);
  }
  // Sub bass: sustained root notes with a little movement, an octave below chords.
  const roots = [45, 41, 36, 43];
  for (let t = 0, b = 0; t < seconds - 0.1; t += bar, b++) {
    const root = roots[b % roots.length] - 12;
    for (let k = 0; k < 4; k++) {
      const tb = t + k * beat;
      if (tb + beat * 0.5 > seconds) break;
      addTone(out, tb, beat * 0.48, midi(root + (k === 2 ? 7 : 0)), 0.33, {harmonics: 2, attack: 0.015, release: 0.08});
    }
  }
  // Warm chord pad + rhythmic stab on the offbeat sixteenth.
  for (let t = 0, b = 0; t < seconds; t += bar, b++) {
    const chord = chords[b % chords.length];
    for (const n of chord)
      addTone(out, t, Math.min(bar, seconds - t), midi(n), 0.05, {harmonics: 4, attack: 0.25, release: 0.3, vibrato: 0.0015});
    for (let k = 0; k < 8; k++) {
      const ts = t + k * beat * 0.5 + beat * 0.25;
      if (ts + 0.15 > seconds) break;
      for (const n of chord)
        addTone(out, ts, 0.16, midi(n + 12), 0.035, {harmonics: 2, attack: 0.005, release: 0.12, pan: (n - 60) * 0.02});
    }
  }
  // Sparse bell/pluck motif high above.
  const motif = [76, 72, 79, 76, 77, 76, 72, 74];
  for (let t = 0, i = 0; t < seconds - 0.3; t += beat, i++) {
    if (i % 2 === 0)
      addTone(out, t, beat * 0.9, midi(motif[i % motif.length]), 0.06, {harmonics: 1, attack: 0.004, release: 0.25, pan: 0.35});
  }
  return out;
}
