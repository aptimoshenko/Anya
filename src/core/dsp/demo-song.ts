import {SAMPLE_RATE} from '../protocol';

/**
 * A small built-in "concert" used by `--mode synth` for demos, screenshots
 * and tests without needing any external player. It is a 16-bar miniature in
 * four movements: strings, band, electronics and tutti.
 */

export interface StereoBuffer {
  left: Float32Array;
  right: Float32Array;
  seconds: number;
}

export const DEMO_BPM = 118;
export const DEMO_BEAT = 60 / DEMO_BPM;
export const DEMO_BARS = 16;
export const DEMO_LENGTH = DEMO_BARS * 4 * DEMO_BEAT;

interface AddOptions {
  pan?: number;
  harmonics?: number;
  attack?: number;
  release?: number;
  vibrato?: number;
}

function midi(note: number): number {
  return 440 * Math.pow(2, (note - 69) / 12);
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

function addTone(
  buf: StereoBuffer,
  startSec: number,
  durSec: number,
  freq: number,
  amp: number,
  opts: AddOptions = {},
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
    if (idx >= buf.left.length || idx < 0)
      continue;
    const t = i / SAMPLE_RATE;
    const env = Math.max(0, Math.min(1, t / attack, (durSec - t) / release));
    const phaseMod = vibrato ? Math.sin(2 * Math.PI * 5.1 * t) * vibrato : 0;
    let s = 0;
    for (let h = 1; h <= harmonics; h++) {
      const f = freq * h;
      if (f > 17000)
        break;
      s += Math.sin(2 * Math.PI * f * t + phaseMod * h) / Math.pow(h, 1.15);
    }
    s *= amp * env;
    buf.left[idx] += s * gl;
    buf.right[idx] += s * gr;
  }
}

function addKick(buf: StereoBuffer, startSec: number, amp = 0.85): void {
  const start = Math.floor(startSec * SAMPLE_RATE);
  const len = Math.floor(0.3 * SAMPLE_RATE);
  for (let i = 0; i < len; i++) {
    const idx = start + i;
    if (idx >= buf.left.length)
      break;
    const t = i / SAMPLE_RATE;
    const env = Math.exp(-t * 11) * Math.min(1, t / 0.002);
    const phase = 2 * Math.PI * (48 * t + (110 / 22) * (1 - Math.exp(-t * 22)));
    const s = Math.sin(phase) * env * amp;
    buf.left[idx] += s;
    buf.right[idx] += s;
  }
}

function addNoise(buf: StereoBuffer, startSec: number, amp: number, dur: number, decay: number, seed: number, highpass = 0, pan = 0): void {
  const start = Math.floor(startSec * SAMPLE_RATE);
  const len = Math.floor(dur * SAMPLE_RATE);
  const rng = makeRng(seed + Math.floor(startSec * 977));
  const gl = Math.sqrt(0.5 * (1 - pan));
  const gr = Math.sqrt(0.5 * (1 + pan));
  let prev = 0;
  for (let i = 0; i < len; i++) {
    const idx = start + i;
    if (idx >= buf.left.length)
      break;
    const t = i / SAMPLE_RATE;
    const w = rng() * 2 - 1;
    const s = highpass ? w - highpass * prev : w;
    prev = w;
    const v = s * Math.exp(-t * decay) * Math.min(1, t / 0.001) * amp;
    buf.left[idx] += v * gl;
    buf.right[idx] += v * gr;
  }
}

function addHat(buf: StereoBuffer, startSec: number, amp = 0.16, dur = 0.035): void {
  addNoise(buf, startSec, amp, dur, 85, 17, 0.92, 0.15);
}

function addSnare(buf: StereoBuffer, startSec: number, amp = 0.3): void {
  addNoise(buf, startSec, amp, 0.13, 26, 31, 0.35, -0.08);
  addTone(buf, startSec, 0.09, 185, amp * 0.35, {harmonics: 1, attack: 0.002, release: 0.08});
}

function addChord(buf: StereoBuffer, startSec: number, durSec: number, notes: number[], amp: number, harmonics = 4, spread = 0.1, attack = 0.08): void {
  notes.forEach((n, i) => {
    addTone(buf, startSec, durSec, midi(n), amp, {
      harmonics,
      attack,
      release: 0.18,
      vibrato: 0.0015,
      pan: (i - (notes.length - 1) / 2) * spread,
    });
  });
}

function addArpeggio(buf: StereoBuffer, startSec: number, notes: number[], stepSec: number, count: number, amp: number, harmonics = 1, octave = 12): void {
  for (let i = 0; i < count; i++) {
    const n = notes[i % notes.length] + octave;
    addTone(buf, startSec + i * stepSec, stepSec * 0.92, midi(n), amp * (i % 4 === 0 ? 1.15 : 0.85), {
      harmonics,
      attack: 0.004,
      release: 0.09,
      pan: Math.sin(i * 1.7) * 0.55,
    });
  }
}

const CHORDS = {
  C: [48, 55, 60, 64, 67, 72],
  Am: [45, 52, 57, 60, 64, 69],
  F: [41, 48, 53, 57, 60, 65],
  G: [43, 50, 55, 59, 62, 67],
  Em: [40, 47, 52, 55, 59, 64],
};

type ChordName = keyof typeof CHORDS;
const BASS_ROOT: Record<ChordName, number> = {C: 36, Am: 33, F: 29, G: 31, Em: 28};
const BAR = 4 * DEMO_BEAT;

export function makeDemoSong(): StereoBuffer {
  const seconds = DEMO_LENGTH + 0.1;
  const n = Math.ceil(seconds * SAMPLE_RATE);
  const buf: StereoBuffer = {left: new Float32Array(n), right: new Float32Array(n), seconds};

  // Movement A: strings, harp, soft timpani and far-away glass.
  {
    const progression: ChordName[] = ['C', 'Am', 'F', 'G'];
    progression.forEach((name, bar) => {
      const t0 = bar * BAR;
      const notes = CHORDS[name];
      addChord(buf, t0, BAR + 0.25, notes, 0.062, 5, 0.11, 0.24);
      addChord(buf, t0, BAR + 0.2, notes.slice(1, 5), 0.035, 3, 0.2, 0.3);
      // Harp arpeggio in eighths.
      addArpeggio(buf, t0, notes.slice(1), DEMO_BEAT / 2, 8, 0.075, 2, 12);
      // Timpani on bars, soft low pulse in the middle.
      addKick(buf, t0, 0.42);
      addKick(buf, t0 + 2 * DEMO_BEAT, 0.22);
      // A high sustained flute-like answer.
      addTone(buf, t0 + DEMO_BEAT, DEMO_BEAT * 3, midi(notes[4] + 24), 0.045, {
        harmonics: 1, attack: 0.12, release: 0.25, vibrato: 0.004, pan: 0.3,
      });
      // Glass sparkles.
      [88, 91, 96, 93].forEach((nt, k) => {
        if ((bar + k) % 2 === 0) {
          addTone(buf, t0 + (k + 0.5) * DEMO_BEAT, 0.7, midi(nt), 0.035, {
            harmonics: 1, attack: 0.002, release: 0.55, pan: k % 2 ? -0.5 : 0.5,
          });
        }
      });
    });
  }

  // Movement B: band — kick, snare, hats, bass and melody.
  {
    const progression: ChordName[] = ['Am', 'F', 'C', 'G'];
    progression.forEach((name, b) => {
      const bar = 4 + b;
      const t0 = bar * BAR;
      const notes = CHORDS[name];
      for (let beat = 0; beat < 4; beat++) {
        const tb = t0 + beat * DEMO_BEAT;
        addKick(buf, tb, beat % 2 === 0 ? 0.82 : 0.7);
        if (beat % 2 === 1)
          addSnare(buf, tb, 0.3);
        addHat(buf, tb, 0.17);
        addHat(buf, tb + DEMO_BEAT / 2, 0.12);
      }
      addChord(buf, t0, BAR + 0.1, notes, 0.043, 4, 0.12, 0.05);
      // Bass line in eighths with a couple of passing notes.
      const root = BASS_ROOT[name];
      const line = [0, 0, 7, 0, 12, 0, 7, 10];
      for (let i = 0; i < 8; i++) {
        const tb = t0 + i * DEMO_BEAT / 2;
        addTone(buf, tb, DEMO_BEAT / 2 * 0.85, midi(root + line[i]), 0.24, {
          harmonics: 3, attack: 0.006, release: 0.05,
        });
      }
      // Hook melody: upper register, slightly panned.
      const hooks: Record<ChordName, number[]> = {
        C: [76, 79, 76, 74, 72, 74, 76, 79],
        Am: [76, 72, 74, 76, 72, 76, 74, 72],
        F: [77, 81, 77, 76, 72, 76, 77, 81],
        G: [79, 74, 76, 79, 74, 79, 76, 74],
        Em: [76, 71, 74, 76, 67, 71, 74, 76],
      };
      hooks[name].forEach((nt, i) => {
        addTone(buf, t0 + i * DEMO_BEAT / 2, DEMO_BEAT / 2 * 0.88, midi(nt), 0.09, {
          harmonics: 3, attack: 0.008, release: 0.06, pan: i % 2 ? 0.25 : -0.25, vibrato: 0.002,
        });
      });
      addArpeggio(buf, t0, notes.slice(2, 5), DEMO_BEAT / 2, 8, 0.035, 2, 12);
    });
  }

  // Movement C: electronics — four-on-the-floor, sub bass and crystal arps.
  {
    const progression: ChordName[] = ['Am', 'F', 'C', 'G'];
    progression.forEach((name, b) => {
      const bar = 8 + b;
      const t0 = bar * BAR;
      const notes = CHORDS[name];
      for (let beat = 0; beat < 4; beat++) {
        const tb = t0 + beat * DEMO_BEAT;
        addKick(buf, tb, 0.88);
        addHat(buf, tb + DEMO_BEAT / 2, 0.18);
        if (beat % 2 === 1)
          addNoise(buf, tb, 0.2, 0.11, 24, 41, 0.2, 0.1);
      }
      addChord(buf, t0, BAR + 0.15, notes.slice(1, 5), 0.052, 5, 0.2, 0.06);
      // Pulsing sub/synth bass in sixteenths with rests.
      const root = BASS_ROOT[name];
      for (let i = 0; i < 16; i++) {
        if (i === 3 || i === 10 || i === 14)
          continue;
        addTone(buf, t0 + i * DEMO_BEAT / 4, DEMO_BEAT / 4 * 0.78, midi(root + (i % 8 === 6 ? 12 : 0)), 0.2, {
          harmonics: 2, attack: 0.004, release: 0.03,
        });
      }
      // Crystal arpeggio in sixteenths, high register.
      addArpeggio(buf, t0, notes.slice(2, 6), DEMO_BEAT / 4, 16, 0.055, 1, 24);
      // Noise sweep at the beginning of each second bar acts as a little riser.
      if (b % 2 === 1)
        addNoise(buf, t0 + BAR - DEMO_BEAT, 0.12, DEMO_BEAT * 0.9, -1, 57, 0.85, 0.0);
    });
  }

  // Movement D: tutti — everything joins for the finale.
  {
    const progression: ChordName[] = ['Am', 'F', 'C', 'G'];
    progression.forEach((name, b) => {
      const bar = 12 + b;
      const t0 = bar * BAR;
      const notes = CHORDS[name];
      for (let beat = 0; beat < 4; beat++) {
        const tb = t0 + beat * DEMO_BEAT;
        addKick(buf, tb, 0.9);
        if (beat % 2 === 1)
          addSnare(buf, tb, 0.3);
        addHat(buf, tb, 0.17);
        addHat(buf, tb + DEMO_BEAT / 2, 0.13);
      }
      addKick(buf, t0, 0.55); // timpani accent doubling the downbeat
      addChord(buf, t0, BAR + 0.2, notes, 0.06, 6, 0.13, 0.06);
      addArpeggio(buf, t0, notes.slice(1), DEMO_BEAT / 2, 8, 0.07, 2, 12);
      addArpeggio(buf, t0, notes.slice(2, 6), DEMO_BEAT / 4, 16, 0.04, 1, 24);
      const root = BASS_ROOT[name];
      for (let i = 0; i < 8; i++) {
        addTone(buf, t0 + i * DEMO_BEAT / 2, DEMO_BEAT / 2 * 0.85, midi(root + (i % 2 ? 12 : 0)), 0.225, {
          harmonics: 3, attack: 0.006, release: 0.05,
        });
      }
      // Brass-like lead.
      const lead: Record<ChordName, number[]> = {
        C: [79, 76, 79, 84, 83, 79, 76, 79],
        Am: [81, 76, 79, 81, 79, 76, 74, 76],
        F: [81, 84, 81, 77, 76, 77, 81, 84],
        G: [79, 83, 86, 83, 81, 79, 78, 79],
        Em: [79, 76, 79, 83, 79, 76, 74, 71],
      };
      lead[name].forEach((nt, i) => {
        addTone(buf, t0 + i * DEMO_BEAT / 2, DEMO_BEAT / 2 * 0.92, midi(nt), 0.085, {
          harmonics: 5, attack: 0.015, release: 0.05, pan: i % 2 ? 0.18 : -0.18, vibrato: 0.0025,
        });
      });
    });
  }

  // Soft-loop the last 0.1 s into the start to avoid a click at the loop point.
  const fade = Math.floor(0.05 * SAMPLE_RATE);
  for (let i = 0; i < fade; i++) {
    const k = i / fade;
    buf.left[n - 1 - i] *= k;
    buf.right[n - 1 - i] *= k;
  }
  return buf;
}
