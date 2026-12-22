import {ROLE_COUNT} from '../protocol';

/**
 * Regions of the spectrum used by the HPSS-based ensemble interpreter.
 * Harmonic (sustained, tonal) and percussive (transient, noisy) energies are
 * estimated separately in every region before they are mapped to roles.
 */
export const REGION_BOUNDS = {
  sub: [25, 120],
  low: [120, 300],
  lowMid: [300, 700],
  mid: [700, 1800],
  upperMid: [1800, 4500],
  high: [4500, 10000],
  air: [10000, 16000],
} as const;

export type RegionId = keyof typeof REGION_BOUNDS;
export const REGION_IDS = Object.keys(REGION_BOUNDS) as RegionId[];

export interface RegionState {
  /** Smoothed harmonic energy 0..1. */
  h: number;
  /** Smoothed percussive energy 0..1. */
  p: number;
  /** Short-lived harmonic onset pulse 0..1. */
  pulseH: number;
  /** Short-lived percussive onset pulse 0..1. */
  pulseP: number;
  /** Slow envelopes used to tell sustain from isolated hits. */
  sustainH: number;
  sustainP: number;
  /** Spectral flatness 0..1 and derived tonality (1 = pure tone). */
  flatness: number;
  tonal: number;
  /** 1 = legato/sustained harmonic bed, 0 = busy plucks/arpeggios. */
  legato: number;
}

export interface OrchestratorInput {
  playing: boolean;
  regions: Record<RegionId, RegionState>;
  chordStrength: number;
  chordConfidence: number;
  chordPulse: number;
}

export interface OrchestratorOutput {
  roles: number[];
  hits: number[];
}

const clamp = (x: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, x));

/** Map spectral flatness to "how tonal is this region" (0..1). */
export function tonalFromFlatness(flatness: number): number {
  return clamp((0.62 - flatness) / 0.42, 0, 1);
}

/** Turns a slow sustain envelope into a gentle gate, never fully closing it. */
export function sustainGate(s: number, t0 = 0.16, span = 0.34, min = 0.04): number {
  return clamp((s - t0) / span, min, 1);
}

interface RoleDynamics {
  attack: number;
  release: number;
}

const ROLE_KEYS = ['drum', 'bass', 'cello', 'violin', 'harp', 'brass', 'flute', 'bells'] as const;

/** Per-fast-hop (93.75 Hz) smoothing of role activations. */
const DYNAMICS: Record<(typeof ROLE_KEYS)[number], RoleDynamics> = {
  drum: {attack: 0.62, release: 0.075},
  bass: {attack: 0.32, release: 0.028},
  cello: {attack: 0.36, release: 0.030},
  violin: {attack: 0.38, release: 0.032},
  harp: {attack: 0.46, release: 0.036},
  brass: {attack: 0.46, release: 0.045},
  flute: {attack: 0.34, release: 0.030},
  bells: {attack: 0.60, release: 0.055},
};

/**
 * Interprets harmonic/percussive region statistics as eight live musicians.
 *
 * The interpreter follows the percussion/harmony split from the HPSS stage:
 *  - transient low hits feed drums, while sustained low harmonics feed bass;
 *  - sustained harmonic bands feed cello → violin → trumpet → flute by register;
 *  - harp follows chordal articulation (note attacks, chord changes, harmony);
 *  - transient noise/high energy feeds bells & cymbals (hats, claps, air).
 *
 * It is a deterministic real-time orchestration heuristic, not a source
 * separation model: every role reacts to what is actually present in its
 * register, and stays dark when the music has no such layer.
 */
export class Orchestrator {
  private roles = new Array<number>(ROLE_COUNT).fill(0);
  private rawHits = new Array<number>(ROLE_COUNT).fill(0);
  private hits = new Array<number>(ROLE_COUNT).fill(0);

  reset(): void {
    this.roles.fill(0);
    this.rawHits.fill(0);
    this.hits.fill(0);
  }

  step(input: OrchestratorInput): OrchestratorOutput {
    const r = input.regions;
    const active = input.playing;

    const tonSub = r.sub.tonal;
    const tonLow = (r.sub.tonal + r.low.tonal) * 0.5;
    const tonLowMid = r.lowMid.tonal;
    const tonMid = r.mid.tonal;
    const tonUpper = r.upperMid.tonal;
    const tonHigh = r.high.tonal;
    const tonAir = r.air.tonal;

    // 0 — Drums: percussive low hits (kick/timpani) plus mid noise hits (clap/snare).
    const midNoiseHit = Math.max(
      r.lowMid.pulseP * clamp(r.lowMid.p * 1.8),
      r.mid.pulseP * clamp(r.mid.p * 1.8),
      r.upperMid.pulseP * clamp(r.upperMid.p * 1.9) * 0.55,
    );
    const drum = active
      ? clamp(1.18 * Math.max(r.sub.pulseP, r.low.pulseP * 0.75) * (0.45 + 0.55 * clamp(r.sub.p + r.low.p))
        + 0.72 * midNoiseHit)
      : 0;

    // 1 — Double bass: sustained tonal harmonics in 30–200 Hz. HPSS, sustain
    // and a legato check keep isolated kick transients out of the bass part.
    const lowH = 0.62 * r.sub.h + 0.38 * r.low.h;
    const lowSustain = (r.sub.sustainH * 0.6 + r.low.sustainH * 0.4);
    const legLow = 0.68 + 0.32 * (r.sub.legato * 0.5 + r.low.legato * 0.5);
    const bass = active
      ? clamp(lowH * tonLow * 2.35 * sustainGate(lowSustain, 0.14, 0.30, 0.02) * legLow
        - 0.22 * Math.max(r.sub.pulseP, r.low.pulseP))
      : 0;

    // 2 — Cello: sustained, legato harmonic low mids (pads/strings). Busy
    // plucked/arpeggiated material is routed to the harp instead.
    const legLM = 0.06 + 0.94 * r.lowMid.legato;
    const celloRaw = active
      ? clamp(r.lowMid.h * tonLowMid * 2.0 * sustainGate(r.lowMid.sustainH, 0.13, 0.32) * legLM)
      : 0;

    // 3 — Violins: sustained harmonic mids (melody, pads, keys, vocals).
    const legM = 0.06 + 0.94 * r.mid.legato;
    const violinRaw = active
      ? clamp(r.mid.h * tonMid * 2.0 * sustainGate(r.mid.sustainH, 0.13, 0.32) * legM)
      : 0;

    // 4 — Harp: plucked/arpeggiated harmonic material and chord articulation.
    // Sustained legato beds belong to the strings; attacks and busy arps
    // (low legato) are claimed by the harp.
    const harmony = clamp(input.chordStrength) * clamp(input.chordConfidence * 1.25 + 0.15);
    const midH = 0.55 * r.lowMid.h + 0.45 * r.mid.h;
    const plucked = r.lowMid.h * (1 - r.lowMid.legato) * 0.65 +
      r.mid.h * (1 - r.mid.legato) * 1.0 +
      r.upperMid.h * (1 - r.upperMid.legato) * 0.55;
    const pluckPulse = Math.max(r.lowMid.pulseH * 0.9, r.mid.pulseH, r.upperMid.pulseH * 0.75);
    const harp = active
      ? clamp(
        0.80 * plucked * (0.4 + 0.6 * harmony) +
        0.36 * pluckPulse * (0.35 + 0.65 * harmony) +
        0.22 * input.chordPulse * (0.4 + 0.6 * harmony) +
        0.11 * midH * (1 - r.mid.legato) * (0.3 + 0.7 * harmony),
      )
      : 0;

    // 5 — Trumpet: legato harmonic upper mids with accented attacks.
    const legU = 0.08 + 0.92 * r.upperMid.legato;
    const brassRaw = active
      ? clamp(r.upperMid.h * tonUpper * 2.05 * sustainGate(r.upperMid.sustainH, 0.11, 0.30, 0.03) * legU *
        (0.55 + 0.65 * r.upperMid.pulseH))
      : 0;

    // 6 — Flute: pure, legato sustained highs and airy harmonic tops.
    const legH = 0.06 + 0.94 * r.high.legato;
    const legA = 0.06 + 0.94 * r.air.legato;
    const fluteRaw = active
      ? clamp(Math.max(
        r.high.h * tonHigh * 2.2 * sustainGate(r.high.sustainH, 0.12, 0.30, 0.025) * legH,
        r.air.h * tonAir * 1.55 * sustainGate(r.air.sustainH, 0.12, 0.30, 0.02) * legA,
      ) * (0.72 + 0.28 * (1 - clamp(r.high.pulseP))))
      : 0;

    // Sustained melodic layers share one visual spotlight budget: dense mixes
    // can still sound full without turning every musician to 100% at once.
    const sustainedSum = celloRaw + violinRaw + brassRaw + fluteRaw;
    const sustainedScale = sustainedSum > 1.15 ? 1.15 / sustainedSum : 1;
    const cello = celloRaw * sustainedScale;
    const violin = violinRaw * sustainedScale;
    const brass = brassRaw * sustainedScale;
    const flute = fluteRaw * sustainedScale;

    // 7 — Bells & cymbals: high-frequency percussive events (hats, cymbals,
    // claps) plus high tonal chimes.
    const highPerc = 0.85 * r.high.p + 0.75 * r.air.p + 0.35 * r.upperMid.p;
    const bells = active
      ? clamp(
        0.76 * r.high.pulseP +
        0.60 * r.air.pulseP +
        0.42 * midNoiseHit * clamp(r.upperMid.p * 1.9 + r.high.p) +
        0.20 * clamp(highPerc) +
        0.20 * r.high.pulseH * (1 - tonHigh) * 0.8,
      )
      : 0;

    const raw = [drum, bass, cello, violin, harp, brass, flute, bells];
    const rawHits = active
      ? [
        clamp(Math.max(r.sub.pulseP, r.low.pulseP * 0.85, midNoiseHit * 0.9)),
        clamp(Math.max(r.sub.pulseH * 0.55, r.low.pulseH, r.lowMid.pulseH * 0.25)),
        clamp(r.lowMid.pulseH),
        clamp(r.mid.pulseH),
        clamp(Math.max(pluckPulse, input.chordPulse * 0.85)),
        clamp(r.upperMid.pulseH),
        clamp(Math.max(r.high.pulseH, r.air.pulseH) * 0.8),
        clamp(Math.max(r.high.pulseP, r.air.pulseP * 0.9, r.upperMid.pulseP * 0.55, midNoiseHit * 0.4)),
      ]
      : [0, 0, 0, 0, 0, 0, 0, 0];

    for (let i = 0; i < ROLE_COUNT; i++) {
      const dyn = DYNAMICS[ROLE_KEYS[i]];
      const target = raw[i];
      const cur = this.roles[i];
      const k = target > cur ? dyn.attack : dyn.release;
      this.roles[i] = clamp(cur + (target - cur) * k);
      this.rawHits[i] = Math.max(rawHits[i], this.rawHits[i] * 0.86);
      // hits are kept slightly sharper than the sustained envelope
      const h = rawHits[i];
      this.hits[i] = clamp(Math.max(h, this.hits[i] * 0.84));
    }

    return {roles: [...this.roles], hits: [...this.hits]};
  }
}
