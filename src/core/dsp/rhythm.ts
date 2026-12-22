import {FAST_HOP, SAMPLE_RATE} from '../protocol';

/** Fast-hop rate for onsets and beat tracking: 93.75 Hz (10.67 ms). */
export const ODF_RATE = SAMPLE_RATE / FAST_HOP;
export const ODF_HOP_MS = (FAST_HOP / SAMPLE_RATE) * 1000;

const RING_SIZE = 2048; // ~21.8 seconds of ODF history
const TEMPO_WINDOW_SEC = 8.0;
const DP_WINDOW_SEC = 8.0;
const TRACK_EVERY_HOPS = 26; // ~0.277 s
const MIN_TEMPO_HOPS = Math.round(2.4 * ODF_RATE);

const clamp = (x: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, x));
const frac = (x: number): number => x - Math.floor(x);

function mod(a: number, n: number): number {
  return ((a % n) + n) % n;
}

export interface RhythmPushResult {
  /** True on the fast hop where the beat phase wrapped around zero. */
  beatWrap: boolean;
  beatIndex: number;
  beatStrength: number;
  phase: number;
  bpm: number;
}

interface TempoChoice {
  bpm: number;
  score: number;
  radius: number;
  r1: number;
  confidence: number;
}

/**
 * Streaming rhythm module built on the manual's two pillars:
 *  1. Tempo from autocorrelation / comb-filter resonance of the onset
 *     detection function (Scheirer 1998).
 *  2. Beat times from dynamic-programming beat tracking (Ellis 2007), solved
 *     repeatedly over a sliding ODF window and extrapolated forward.
 *
 * The onset function is produced by Analyzer from multi-band spectral flux at
 * 93.75 Hz. A 4/4 bar phase is inferred from low-band (kick) accents.
 */
export class RhythmTracker {
  private readonly odf = new Float64Array(RING_SIZE);
  private readonly low = new Float64Array(RING_SIZE);
  private readonly mid = new Float64Array(RING_SIZE);
  private readonly high = new Float64Array(RING_SIZE);
  private write = 0;
  private filled = 0;
  /** Total fast hops observed since start. */
  hop = 0;
  private hopSinceTrack = 0;
  private hopSinceActive = 9999;

  bpm = 0;
  bpmConfidence = 0;
  phase = 0;
  beat = 0;
  beatIndex = 0;
  barPhase = 0;
  beatStrength = 0;

  private anchorHop = 0;
  private anchorBar = 0;
  private phaseShift = 0;
  private barOffset = 0;
  private barOffsetInitialized = false;
  private periodFrames = 0;

  private candidateBpm = 0;
  private candidateCount = 0;
  private lowTries = 0;
  private hintBpm = 0;
  private hintConfidence = 0;

  reset(): void {
    this.odf.fill(0);
    this.low.fill(0);
    this.mid.fill(0);
    this.high.fill(0);
    this.write = 0;
    this.filled = 0;
    this.hop = 0;
    this.hopSinceTrack = 0;
    this.hopSinceActive = 9999;
    this.bpm = 0;
    this.bpmConfidence = 0;
    this.phase = 0;
    this.beat = 0;
    this.beatIndex = 0;
    this.barPhase = 0;
    this.beatStrength = 0;
    this.anchorHop = 55;
    this.anchorBar = 0;
    this.phaseShift = 0;
    this.barOffset = 0;
    this.barOffsetInitialized = false;
    this.periodFrames = 0;
    this.candidateBpm = 0;
    this.candidateCount = 0;
    this.lowTries = 0;
    this.hintBpm = 0;
    this.hintConfidence = 0;
  }

  /** Optional slow BPM hint from the deep MIR worker. */
  setHint(bpm: number, confidence: number): void {
    if (bpm > 45 && bpm < 210) {
      this.hintBpm = bpm;
      this.hintConfidence = clamp(confidence);
    }
  }

  push(odf: number, low: number, mid: number, high: number, playing: boolean): RhythmPushResult {
    const w = this.write;
    this.odf[w] = Math.max(0, odf);
    this.low[w] = Math.max(0, low);
    this.mid[w] = Math.max(0, mid);
    this.high[w] = Math.max(0, high);
    this.write = (w + 1) % RING_SIZE;
    this.filled = Math.min(this.filled + 1, RING_SIZE);
    this.hop++;
    this.hopSinceTrack++;
    this.hopSinceActive = playing ? 0 : this.hopSinceActive + 1;

    if (this.hopSinceTrack >= TRACK_EVERY_HOPS) {
      this.hopSinceTrack = 0;
      if (playing && this.filled >= MIN_TEMPO_HOPS)
        this.track();
      else if (!playing)
        this.decay();
    }

    const prevPhase = this.phase;
    this.advance();
    const beatWrap = this.periodFrames > 0 && prevPhase > 0.72 && this.phase < 0.28 && this.beatStrength > 0.25;
    return {
      beatWrap,
      beatIndex: this.beatIndex,
      beatStrength: this.beatStrength,
      phase: this.phase,
      bpm: this.bpm,
    };
  }

  private advance(): void {
    if (this.bpm <= 0 || this.periodFrames <= 0) {
      this.phase = 0;
      this.beat = 0;
      this.barPhase = 0;
      return;
    }
    const beats = (this.hop - this.anchorHop) / this.periodFrames + this.phaseShift;
    this.phase = frac(beats);
    this.beatIndex = mod(Math.floor(beats) + this.anchorBar, 4);
    this.barPhase = (this.beatIndex + this.phase) / 4;
    this.beat = clamp(this.beatStrength) * Math.exp(-this.phase * 4.8) * (this.beatIndex === 0 ? 1.0 : 0.86);
  }

  private decay(): void {
    this.bpmConfidence *= 0.9;
    this.beatStrength *= 0.88;
    this.hopSinceActive += 0;
    if (this.bpmConfidence < 0.05) {
      this.bpm = 0;
      this.periodFrames = 0;
      this.beatStrength = 0;
      this.beat = 0;
    }
  }

  /** Copy the last n samples of a ring buffer in chronological order. */
  private window(ring: Float64Array, n: number): Float64Array {
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++)
      out[i] = ring[mod(this.write - n + i, RING_SIZE)];
    return out;
  }

  private track(): void {
    const tempo = this.estimateTempo();
    if (tempo) {
      const currentScore = this.bpm > 0 ? this.combScoreFor(this.bpm) : -1;
      const best = tempo.bpm;
      const hintMatch = this.hintBpm > 0 && (
        Math.abs(best - this.hintBpm) / this.hintBpm < 0.035 ||
        Math.abs(best - this.hintBpm * 2) / (this.hintBpm * 2) < 0.035 ||
        Math.abs(best - this.hintBpm * 0.5) / (this.hintBpm * 0.5) < 0.035
      );
      const hintBoost = hintMatch ? 1 + 0.12 * this.hintConfidence : 1;
      const effScore = tempo.score * hintBoost;

      if (this.bpm === 0) {
        this.adoptTempo(best, tempo.confidence);
      } else if (Math.abs(best - this.bpm) / this.bpm < 0.035) {
        // Same tempo: refine smoothly.
        this.bpm += (best - this.bpm) * 0.22;
        this.bpmConfidence += (Math.max(tempo.confidence, this.hintConfidence * 0.7) - this.bpmConfidence) * 0.45;
        this.periodFrames = (60 * ODF_RATE) / this.bpm;
        this.candidateBpm = 0;
        this.candidateCount = 0;
        this.lowTries = 0;
      } else {
        // Different metrical level or real tempo change. Hysteresis prevents
        // octave flips (95 ↔ 190 BPM) caused by alternating instrumental layers.
        const better = currentScore < 0 ? 1.3 : effScore / currentScore;
        if (this.candidateBpm > 0 && Math.abs(best - this.candidateBpm) / this.candidateBpm < 0.035)
          this.candidateCount++;
        else {
          this.candidateBpm = best;
          this.candidateCount = 1;
        }
        if (this.candidateCount >= 3 && better > 1.07)
          this.adoptTempo(best, tempo.confidence);
        else {
          // Keep current tempo; refresh confidence slightly conservatively.
          this.bpmConfidence += (clamp(tempo.confidence * 0.8) - this.bpmConfidence) * 0.25;
          this.lowTries++;
          if (this.lowTries > 18) {
            // The old tempo vanished for several seconds: follow the new one.
            this.adoptTempo(best, tempo.confidence);
          }
        }
      }
    }

    if (this.bpm > 0)
      this.solveBeatDP();
  }

  private adoptTempo(bpm: number, confidence: number): void {
    this.bpm = bpm;
    this.periodFrames = (60 * ODF_RATE) / bpm;
    this.bpmConfidence = clamp(confidence);
    this.candidateBpm = 0;
    this.candidateCount = 0;
    this.lowTries = 0;
    // Reset phase so the DP grid can lock quickly.
    this.phaseShift = 0;
    this.anchorHop = this.hop;
    this.anchorBar = 0;
  }

  private combScoreFor(bpm: number): number {
    const n = Math.min(this.filled, Math.round(TEMPO_WINDOW_SEC * ODF_RATE));
    if (n < 64 || bpm <= 0)
      return -1;
    const x = this.window(this.odf, n);
    return this.combScoreArray(x, (60 * ODF_RATE) / bpm);
  }

  private combScoreArray(x: Float64Array, lag: number): number {
    const n = x.length;
    let mean = 0;
    for (let i = 0; i < n; i++)
      mean += x[i];
    mean /= n;
    let denom = 0;
    for (let i = 0; i < n; i++) {
      x[i] -= mean;
      denom += x[i] * x[i];
    }
    if (denom < 1e-9)
      return 0;
    const acf = (l: number): number => {
      const L = Math.round(l);
      if (L < 2 || L >= n - 4)
        return 0;
      let num = 0;
      let cnt = 0;
      for (let i = L; i < n; i++) {
        num += x[i] * x[i - L];
        cnt++;
      }
      return (num / cnt) / (denom / n + 1e-9);
    };
    const bpm = (60 * ODF_RATE) / lag;
    return (acf(lag) + 0.55 * acf(lag * 2) + 0.35 * acf(lag * 3) + 0.25 * acf(lag * 4)) * this.tempoPrior(bpm);
  }

  private tempoPrior(bpm: number): number {
    // Broad prior around 118 BPM; wide enough for deep house, hip-hop and
    // half-time interpretations of fast electronic music.
    return Math.exp(-0.5 * Math.pow(Math.log2(bpm / 118) / 0.72, 2));
  }

  private estimateTempo(): TempoChoice | null {
    const n = Math.min(this.filled, Math.round(TEMPO_WINDOW_SEC * ODF_RATE));
    if (n < 64)
      return null;
    const x = this.window(this.odf, n);
    let mean = 0;
    for (let i = 0; i < n; i++)
      mean += x[i];
    mean /= n;
    let denom = 0;
    for (let i = 0; i < n; i++) {
      x[i] -= mean;
      denom += x[i] * x[i];
    }
    if (denom < 1e-6)
      return null;
    const maxLag = Math.min(n - 8, Math.ceil((60 * ODF_RATE) / 45));
    const acf = new Float64Array(maxLag + 1);
    for (let lag = 1; lag <= maxLag; lag++) {
      let num = 0;
      const cnt = n - lag;
      for (let i = lag; i < n; i++)
        num += x[i] * x[i - lag];
      acf[lag] = (num / cnt) / (denom / n + 1e-9);
    }
    const lagMin = Math.max(8, Math.floor((60 * ODF_RATE) / 205));
    const lagMax = Math.min(maxLag - 2, Math.ceil((60 * ODF_RATE) / 45));
    let bestLag = lagMin;
    let bestScore = -Infinity;
    let bestR1 = 0;
    const scoreAt = (lag: number): {score: number; r1: number} => {
      const r = (l: number): number => {
        if (l < 2 || l > maxLag)
          return 0;
        const i = Math.floor(l);
        const f = l - i;
        return acf[i] * (1 - f) + acf[Math.min(maxLag, i + 1)] * f;
      };
      const bpm = (60 * ODF_RATE) / lag;
      const r1 = r(lag);
      const score = (r1 + 0.55 * r(lag * 2) + 0.35 * r(lag * 3) + 0.25 * r(lag * 4)) * this.tempoPrior(bpm);
      return {score, r1};
    };
    for (let lag = lagMin; lag <= lagMax; lag++) {
      const s = scoreAt(lag);
      if (s.score > bestScore) {
        bestScore = s.score;
        bestLag = lag;
        bestR1 = s.r1;
      }
    }
    // Parabolic refinement around the best integer lag.
    let refined = bestLag;
    const sm = scoreAt(bestLag - 1).score;
    const s0 = bestScore;
    const sp = scoreAt(bestLag + 1).score;
    const denomP = sm - 2 * s0 + sp;
    if (Math.abs(denomP) > 1e-9)
      refined = bestLag + clamp((0.5 * (sm - sp)) / denomP, -0.5, 0.5);
    const bpm = (60 * ODF_RATE) / refined;
    const evidence = clamp((bestR1 - 0.035) / 0.24, 0, 1);
    const conf = clamp(evidence * (0.75 + 0.25 * clamp(bestScore / 0.5)));
    return {bpm, score: bestScore, radius: bestR1, r1: bestR1, confidence: conf};
  }

  /** Ellis (2007) dynamic-programming beat tracker over the sliding ODF window. */
  private solveBeatDP(): void {
    const P = (60 * ODF_RATE) / this.bpm;
    this.periodFrames = P;
    const W = Math.min(this.filled, Math.round(DP_WINDOW_SEC * ODF_RATE));
    if (W < Math.round(P * 2.5) || P < 4)
      return;
    const o = this.window(this.odf, W);
    let mean = 0;
    for (let i = 0; i < W; i++)
      mean += o[i];
    mean /= W;
    let variance = 0;
    for (let i = 0; i < W; i++) {
      o[i] -= mean;
      variance += o[i] * o[i];
    }
    const std = Math.sqrt(variance / W);
    if (std < 1e-5) {
      this.beatStrength *= 0.85;
      return;
    }
    for (let i = 0; i < W; i++)
      o[i] /= std;

    const alpha = 420;
    const score = new Float64Array(W);
    const prev = new Int32Array(W).fill(-1);
    const minGap = Math.max(2, Math.floor(P * 0.55));
    const maxGap = Math.max(minGap + 1, Math.ceil(P * 1.8));
    for (let i = 0; i < W; i++)
      score[i] = o[i];
    for (let i = 1; i < W; i++) {
      const lo = Math.max(0, i - maxGap);
      const hi = i - minGap;
      let bestS = score[i];
      let bestJ = -1;
      for (let j = lo; j <= hi; j++) {
        const logR = Math.log((i - j) / P);
        const s = score[j] + o[i] - alpha * logR * logR;
        if (s > bestS) {
          bestS = s;
          bestJ = j;
        }
      }
      score[i] = bestS;
      prev[i] = bestJ;
    }
    // Pick the best ending within the last period so the chain reaches «now».
    const endLo = Math.max(0, W - Math.ceil(P));
    let bestEnd = endLo;
    for (let i = endLo + 1; i < W; i++) {
      if (score[i] > score[bestEnd])
        bestEnd = i;
    }
    const framesLocal: number[] = [];
    for (let cur = bestEnd; cur >= 0; cur = prev[cur]) {
      framesLocal.push(cur);
      if (cur === 0 || prev[cur] < 0)
        break;
    }
    framesLocal.reverse();
    if (framesLocal.length < 2)
      return;
    const baseHop = this.hop - W;
    const beats = framesLocal.map(f => baseHop + f);

    // Beat-grid strength: how much ODF energy lands around the DP beats.
    let total = 0;
    let onBeat = 0;
    const near = Math.max(1, Math.round(P * 0.09));
    for (let i = 0; i < W; i++)
      total += Math.max(0, o[i]);
    const beatEnergy: number[] = [];
    for (const b of beats) {
      let e = 0;
      for (const src of [this.odf, this.low]) {
        for (let d = -near; d <= near; d++) {
          const idx = mod(b + d, RING_SIZE);
          const wt = 0.5 + 0.5 * Math.cos((Math.PI * d) / (near + 1));
          e += Math.max(0, src[idx]) * wt;
        }
      }
      beatEnergy.push(e);
    }
    // Recompute onBeat using raw ODF (not z-scored) for a bounded 0..1 value.
    for (const b of beats) {
      for (let d = -near; d <= near; d++) {
        const idx = mod(b + d, RING_SIZE);
        onBeat += this.odf[idx] * (0.5 + 0.5 * Math.cos((Math.PI * d) / (near + 1)));
      }
    }
    let rawTotal = 0;
    for (let i = 0; i < W; i++)
      rawTotal += this.odf[mod(this.hop - W + i, RING_SIZE)];
    const gridShare = clamp(rawTotal > 1e-6 ? (onBeat / rawTotal) * 1.6 : 0, 0, 1);
    const dpConfidence = clamp(0.35 + 0.65 * gridShare) * clamp(0.4 + this.bpmConfidence * 0.9);
    this.beatStrength += (dpConfidence - this.beatStrength) * 0.45;

    // Choose a recent beat as anchor, extrapolating the grid if the last DP
    // beat lies more than one period in the past.
    let anchorIdx = beats.length - 1;
    while (anchorIdx > 0 && beats[anchorIdx] > this.hop)
      anchorIdx--;
    let anchor = beats[anchorIdx];
    while (anchor > this.hop - P * 0.5)
      anchor -= P;
    const dpPhase = frac((this.hop - anchor) / P);
    const oldPhase = frac(this.phase + 1 / P);
    const diff = wrapHalf(dpPhase - oldPhase);

    // 4/4 bar offset from low-band accents.
    let offset = this.barOffset;
    if (!this.barOffsetInitialized || beats.length >= 8) {
      let bestOff = this.barOffset;
      let bestScore = -Infinity;
      for (let off = 0; off < 4; off++) {
        let s = 0;
        for (let bi = 0; bi < beats.length; bi++) {
          const barPos = mod(bi + off, 4);
          if (barPos !== 0)
            continue;
          const hopAbs = beats[bi];
          for (const src of [this.low, this.odf]) {
            for (let d = -near; d <= near; d++) {
              const wt = 0.5 + 0.5 * Math.cos((Math.PI * d) / (near + 1));
              s += src[mod(hopAbs + d, RING_SIZE)] * wt * (src === this.low ? 1.0 : 0.35);
            }
          }
        }
        if (off === this.barOffset)
          s *= 1.12; // hysteresis
        if (s > bestScore) {
          bestScore = s;
          bestOff = off;
        }
      }
      offset = bestOff;
    }
    this.barOffset = offset;
    this.barOffsetInitialized = true;

    this.anchorHop = anchor;
    this.anchorBar = mod(anchorIdx + offset, 4);
    // Nudge, rather than snap, the phase toward the DP grid for continuity.
    this.phaseShift = clamp(diff * 0.38, -0.45, 0.45);
    void beatEnergy;
    void oldPhase;
    this.advance();
  }
}

function wrapHalf(x: number): number {
  let v = x - Math.round(x);
  if (v > 0.5)
    v -= 1;
  if (v < -0.5)
    v += 1;
  return v;
}

export {frac, mod};
