import {FFT} from './fft';
import {
  Orchestrator,
  REGION_BOUNDS,
  REGION_IDS,
  type RegionId,
  type RegionState,
  sustainGate,
  tonalFromFlatness,
} from './orchestrator';
import {ODF_RATE, ODF_HOP_MS, RhythmTracker} from './rhythm';
import {
  BAND_COUNT,
  FAST_HOP,
  FFT_SIZE,
  F_MAX,
  F_MIN,
  HOP_SIZE,
  ROLE_COUNT,
  SAMPLE_RATE,
  type DeepInfo,
  type OnsetEvent,
  type ScoreFrame,
  bandCenters,
  generateBandEdges,
} from '../protocol';

export const HOP_RATE = SAMPLE_RATE / HOP_SIZE; // 46.875 Hz emitted frames
export const HOP_MS = (HOP_SIZE / SAMPLE_RATE) * 1000; // 21.333 ms
export {ODF_RATE, ODF_HOP_MS};

const BIN_HZ = SAMPLE_RATE / FFT_SIZE;
const HALF = FFT_SIZE / 2;
const HPSS_BINS = 64;
const TILT = 0.38;
const BAND_FLOOR_DB = -58;
const BAND_CEIL_DB = -9;
const ACTIVE_RMS_DB = -62;
const AGC_TARGET_DB = -18;
const FRAME_HOPS = HOP_SIZE / FAST_HOP; // 2
const HPSS_TIME = 25; // ~265 ms: bridges a deep-house kick and still tracks pads
const HPSS_FREQ = 5; // ±2 bands
const DEEP_RING_SECONDS = 10;

const clamp = (x: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, x));
const smoothstep = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
const frac = (x: number): number => x - Math.floor(x);

/* ------------------------------------------------------------------ */
/* Harmony (HPCP-like chroma, chords, key)                             */
/* ------------------------------------------------------------------ */

export const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

interface ChordQuality {
  suffix: string;
  intervals: number[];
  weights: number[];
}

const CHORD_QUALITIES: ChordQuality[] = [
  {suffix: '', intervals: [0, 4, 7], weights: [1.15, 1.0, 0.9]},
  {suffix: 'm', intervals: [0, 3, 7], weights: [1.15, 1.0, 0.9]},
  {suffix: 'dim', intervals: [0, 3, 6], weights: [1.15, 1.0, 0.9]},
  {suffix: 'aug', intervals: [0, 4, 8], weights: [1.15, 1.0, 0.9]},
  {suffix: 'sus4', intervals: [0, 5, 7], weights: [1.15, 1.0, 0.9]},
  {suffix: 'sus2', intervals: [0, 2, 7], weights: [1.15, 1.0, 0.9]},
  {suffix: 'maj7', intervals: [0, 4, 7, 11], weights: [1.15, 1.0, 0.9, 0.85]},
  {suffix: 'm7', intervals: [0, 3, 7, 10], weights: [1.15, 1.0, 0.9, 0.85]},
  {suffix: '7', intervals: [0, 4, 7, 10], weights: [1.15, 1.0, 0.9, 0.85]},
  {suffix: 'm7b5', intervals: [0, 3, 6, 10], weights: [1.15, 1.0, 0.9, 0.85]},
  {suffix: 'dim7', intervals: [0, 3, 6, 9], weights: [1.15, 1.0, 0.9, 0.85]},
];

const QUALITY_PRIOR: Record<string, number> = {
  '': 0.045,
  m: 0.045,
  '7': 0.02,
  maj7: 0.02,
  m7: 0.02,
  dim: 0,
  aug: -0.03,
  sus4: -0.01,
  sus2: -0.02,
  m7b5: -0.01,
  dim7: -0.02,
};

interface ChordCandidate {
  root: number;
  quality: ChordQuality;
  score: number;
  name: string;
}

function bestChordCandidates(chroma: number[]): ChordCandidate[] {
  const results: ChordCandidate[] = [];
  for (let root = 0; root < 12; root++) {
    for (const quality of CHORD_QUALITIES) {
      const pcs = quality.intervals.map(i => (root + i) % 12);
      let inSum = 0;
      let wSum = 0;
      for (let i = 0; i < pcs.length; i++) {
        inSum += chroma[pcs[i]] * quality.weights[i];
        wSum += quality.weights[i];
      }
      let outSum = 0;
      let outCount = 0;
      for (let pc = 0; pc < 12; pc++) {
        if (!pcs.includes(pc)) {
          outSum += chroma[pc];
          outCount++;
        }
      }
      const outAvg = outCount > 0 ? outSum / outCount : 0;
      const score = inSum / wSum - 0.42 * outAvg + 0.05 * chroma[root] + (QUALITY_PRIOR[quality.suffix] ?? 0);
      results.push({root, quality, score, name: `${NOTE_NAMES[root]}${quality.suffix}`});
    }
  }
  results.sort((a, b) => b.score - a.score);
  return results;
}

const KEY_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KEY_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function chordMode(name: string): 'major' | 'minor' | null {
  if (!name || name === '—')
    return null;
  const quality = name.replace(/^[A-G]#?/, '');
  if (quality === 'm' || quality === 'm7' || quality === 'm7b5' || quality === 'dim' || quality === 'dim7')
    return quality === 'dim' || quality === 'dim7' ? null : 'minor';
  if (quality === '' || quality === 'maj7' || quality === '7')
    return 'major';
  return null;
}

function scalePitchClasses(key: string): Set<number> | null {
  const m = /^([A-G]#?)\s+(major|minor)$/.exec(key);
  if (!m)
    return null;
  const root = NOTE_NAMES.indexOf(m[1]);
  if (root < 0)
    return null;
  const intervals = m[2] === 'minor' ? [0, 2, 3, 5, 7, 8, 10] : [0, 2, 4, 5, 7, 9, 11];
  return new Set(intervals.map(i => (root + i) % 12));
}

function sameScaleSet(a: string, b: string): boolean {
  const sa = scalePitchClasses(a);
  const sb = scalePitchClasses(b);
  if (!sa || !sb || sa.size !== sb.size)
    return false;
  for (const v of sa) {
    if (!sb.has(v))
      return false;
  }
  return true;
}

const FLAT_TO_SHARP: Record<string, string> = {
  'Ab': 'G#', 'A': 'A', 'A#': 'A#', 'Bb': 'A#', 'B': 'B', 'Cb': 'B', 'C': 'C', 'C#': 'C#',
  'Db': 'C#', 'D': 'D', 'D#': 'D#', 'Eb': 'D#', 'E': 'E', 'Fb': 'E', 'F': 'F', 'F#': 'F#',
  'Gb': 'F#', 'G': 'G', 'G#': 'G#',
};

export function normalizeKeyName(raw: string): string {
  const m = /^\s*([A-G][#b]?)\s*(major|minor|maj|min)?\s*$/i.exec(raw);
  if (!m)
    return raw;
  const root = FLAT_TO_SHARP[m[1]] ?? m[1];
  const modeRaw = (m[2] ?? 'major').toLowerCase();
  const mode = modeRaw.startsWith('min') ? 'minor' : 'major';
  return `${root} ${mode}`;
}

function keyProfile(name: string): number[] | null {
  const m = /^([A-G]#?)\s+(major|minor)$/.exec(name);
  if (!m)
    return null;
  const root = NOTE_NAMES.indexOf(m[1]);
  if (root < 0)
    return null;
  const base = m[2] === 'minor' ? KEY_MINOR : KEY_MAJOR;
  const out = new Array<number>(12);
  for (let pc = 0; pc < 12; pc++)
    out[pc] = base[(pc - root + 12) % 12];
  return out;
}

function correlate(a: number[], b: number[]): number {
  const n = a.length;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return da > 1e-12 && db > 1e-12 ? num / Math.sqrt(da * db) : 0;
}

/* ------------------------------------------------------------------ */
/* Analyzer                                                            */
/* ------------------------------------------------------------------ */

interface RegionRuntime {
  id: RegionId;
  bands: number[];
  binStart: number;
  binEnd: number;
  state: RegionState;
  fluxSlowH: number;
  fluxSlowP: number;
  flatnessInit: boolean;
}

interface BandRuntime {
  binStart: number;
  binEnd: number;
  tilt: Float64Array;
  center: number;
}

export interface AnalyzerOptions {
  onFrame?: (frame: ScoreFrame) => void;
}

export interface DeepAnalysisResult {
  key: string;
  keyStrength: number;
  bpm: number;
  bpmConfidence: number;
  danceability: number;
  onsetRate: number;
  engine: string;
  audioMs: number;
  essBpm?: number;
}

interface PendingEvent {
  r: number;
  s: number;
  t: number;
  beat?: boolean;
  bar?: number;
}

export class Analyzer {
  private readonly fft = new FFT(FFT_SIZE);
  private readonly window = new Float64Array(FFT_SIZE);
  private readonly re = new Float64Array(FFT_SIZE);
  private readonly im = new Float64Array(FFT_SIZE);
  private readonly specL = new Float64Array(HALF + 1);
  private readonly specR = new Float64Array(HALF + 1);

  // Zero-padded FFT for pitch-class folding (chroma).
  private readonly chromaFft = new FFT(16384);
  private readonly chromaRe = new Float64Array(16384);
  private readonly chromaIm = new Float64Array(16384);
  private readonly chromaBins: {k: number; pc: number; w: number}[] = [];

  // Analysis ring buffer.
  private readonly ringL = new Float32Array(FFT_SIZE);
  private readonly ringR = new Float32Array(FFT_SIZE);
  private writePos = 0;
  private pending = 0;
  private fastHops = 0;
  private totalSamples = 0;

  // Rolling mono audio for the slow deep-MIR worker (~10 s).
  private readonly deepRing = new Float32Array(DEEP_RING_SECONDS * SAMPLE_RATE);
  private deepWrite = 0;

  private readonly bandsDef: BandRuntime[];
  private readonly regions: RegionRuntime[];
  private readonly regionLookup: Record<RegionId, RegionRuntime> = {} as Record<RegionId, RegionRuntime>;
  private readonly regionStateView: Record<RegionId, RegionState> = {} as Record<RegionId, RegionState>;
  private readonly orchestrator = new Orchestrator();
  private readonly rhythm = new RhythmTracker();

  // Per-band scratch/history.
  private readonly rawNorm = new Float64Array(BAND_COUNT);
  private readonly prevRawNorm = new Float64Array(BAND_COUNT);
  private readonly hBand = new Float64Array(BAND_COUNT);
  private readonly pBand = new Float64Array(BAND_COUNT);
  private readonly prevHBand = new Float64Array(BAND_COUNT);
  private readonly prevPBand = new Float64Array(BAND_COUNT);
  private readonly hpHist = new Float32Array(HPSS_TIME * BAND_COUNT);
  private readonly hpScratch = new Float64Array(Math.max(HPSS_TIME, HPSS_FREQ, 32));
  private readonly hpTime = new Float64Array(BAND_COUNT);
  private hpWrite = 0;
  private hpFilled = 0;
  private bandRegion: (RegionId | null)[] = new Array(BAND_COUNT).fill(null);

  private readonly bands = new Float64Array(BAND_COUNT);
  private readonly peaks = new Float64Array(BAND_COUNT);
  private readonly pans = new Float64Array(BAND_COUNT);
  private readonly chroma = new Float64Array(12);
  private readonly prevChroma = new Float64Array(12);
  private readonly keyChroma = new Float64Array(12);

  private seq = 0;
  private lastEmitWall = -Infinity;
  private lastPushWall = -Infinity;
  private idleSteps = 0;
  private lastFrameWall = -Infinity;

  // AGC / gate / levels.
  private rmsSlowDb = AGC_TARGET_DB;
  private agcInitialized = false;
  private silentHops = 0;
  private level = 0;
  private width = 0;
  private stereo = 0;
  private centroid = 0.3;
  private flatness = 0.3;
  private playing = false;
  private activeNow = false;

  private bass = 0;
  private mid = 0;
  private high = 0;

  // Harmony.
  private chromaGate = 0;
  private chord = '—';
  private chordConfidence = 0;
  private chordPulse = 0;
  private chordCandidate: ChordCandidate | null = null;
  private chordCandidateCount = 0;
  private currentChordScore = 0;
  private chordInvalidCount = 0;
  private key = '—';
  private keyConfidence = 0;
  private keyCounter = 0;
  private pendingChromaNovelty = 0;
  private chordStrength = 0;
  private deepKey: string | null = null;
  private deepKeyStrength = 0;
  private majorChordHits = 0;
  private minorChordHits = 0;
  private keyCandidateName = '';
  private keyCandidateCount = 0;

  // Structure.
  private readonly profileHistory: Float64Array[] = [];
  private profileCounter = 0;
  private novelty = 0;
  private movement = 1;
  private movementCooldown = 0;

  // Events and deep data.
  private readonly pendingEvents: PendingEvent[] = [];
  private readonly lastRoleEventHop = new Array<number>(ROLE_COUNT).fill(-999);
  private readonly prevRoleSignal = new Array<number>(ROLE_COUNT).fill(0);
  private deep: DeepInfo | null = null;
  private onsetPulse = 0;
  private odfSlow = 0;

  private readonly onFrame?: (frame: ScoreFrame) => void;

  constructor(options: AnalyzerOptions = {}) {
    this.onFrame = options.onFrame;

    for (let i = 0; i < FFT_SIZE; i++)
      this.window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1));

    const edges = generateBandEdges(BAND_COUNT, F_MIN, F_MAX);
    const centers = bandCenters();
    this.bandsDef = [];
    for (let b = 0; b < BAND_COUNT; b++) {
      const binStart = Math.max(1, Math.ceil(edges[b] / BIN_HZ));
      const binEnd = Math.min(HALF, Math.max(binStart + 1, Math.ceil(edges[b + 1] / BIN_HZ)));
      const tilt = new Float64Array(binEnd - binStart);
      for (let k = binStart; k < binEnd; k++)
        tilt[k - binStart] = Math.pow(Math.max(0.001, (k * BIN_HZ) / 1000), TILT);
      this.bandsDef.push({binStart, binEnd, tilt, center: centers[b]});
    }

    // Pitch-class mapping for the zero-padded chroma FFT (80 Hz .. 4.2 kHz).
    {
      const fineBinHz = SAMPLE_RATE / 16384;
      const kStart = Math.ceil(80 / fineBinHz);
      const kEnd = Math.floor(4200 / fineBinHz);
      for (let k = kStart; k <= kEnd; k++) {
        const f = k * fineBinHz;
        const midi = 69 + 12 * Math.log2(f / 440);
        const nearest = Math.round(midi);
        const cents = (midi - nearest) * 100;
        const pitchW = Math.exp(-0.5 * Math.pow(cents / 24, 2));
        if (pitchW < 0.02)
          continue;
        const pc = ((nearest % 12) + 12) % 12;
        const w = pitchW / Math.sqrt(1 + f / 1500);
        this.chromaBins.push({k, pc, w});
      }
    }

    this.regions = [];
    for (const id of REGION_IDS) {
      const [lo, hi] = REGION_BOUNDS[id];
      const bands: number[] = [];
      for (let b = 0; b < BAND_COUNT; b++) {
        if (centers[b] >= lo && centers[b] < hi)
          bands.push(b);
      }
      if (bands.length === 0) {
        // Ensure every region owns at least one band (near band edges).
        let best = 0;
        let bestDist = Infinity;
        for (let b = 0; b < BAND_COUNT; b++) {
          const d = Math.abs(centers[b] - (lo + hi) * 0.5);
          if (d < bestDist) {
            bestDist = d;
            best = b;
          }
        }
        bands.push(best);
      }
      const binStart = Math.max(1, Math.ceil(lo / BIN_HZ));
      const binEnd = Math.min(HALF + 1, Math.ceil(hi / BIN_HZ));
      const rt: RegionRuntime = {
        id,
        bands,
        binStart,
        binEnd,
        state: {h: 0, p: 0, pulseH: 0, pulseP: 0, sustainH: 0, sustainP: 0, flatness: 0.2, tonal: 0.5, legato: 0.5},
        fluxSlowH: 0,
        fluxSlowP: 0,
        flatnessInit: false,
      };
      this.regions.push(rt);
      this.regionLookup[id] = rt;
      this.regionStateView[id] = rt.state;
      for (const b of bands)
        this.bandRegion[b] = id;
    }
  }

  /* ----------------------------- input ------------------------------ */

  /** Feed interleaved stereo float32 PCM (PipeWire monitor stream). */
  pushInterleaved(interleaved: Float32Array, frameCount: number, nowMs: number): void {
    let i = 0;
    let remaining = frameCount;
    while (remaining > 0) {
      const need = Math.min(FAST_HOP - this.pending, remaining);
      for (let n = 0; n < need; n++) {
        const l = interleaved[i++];
        const r = interleaved[i++];
        this.writeSample(l, r);
      }
      this.pending += need;
      this.totalSamples += need;
      remaining -= need;
      this.lastPushWall = nowMs;
      if (this.pending >= FAST_HOP) {
        this.pending = 0;
        this.processFastHop(nowMs);
      }
    }
  }

  /** Feed planar stereo float32 PCM (tests, offline replay). */
  pushStereo(left: Float32Array, right: Float32Array, nowMs: number): void {
    const total = Math.min(left.length, right.length);
    let off = 0;
    while (off < total) {
      const need = Math.min(FAST_HOP - this.pending, total - off);
      for (let n = 0; n < need; n++)
        this.writeSample(left[off + n], right[off + n]);
      this.pending += need;
      this.totalSamples += need;
      off += need;
      this.lastPushWall = nowMs;
      if (this.pending >= FAST_HOP) {
        this.pending = 0;
        this.processFastHop(nowMs);
      }
    }
  }

  private writeSample(l: number, r: number): void {
    const idx = this.writePos;
    this.ringL[idx] = l;
    this.ringR[idx] = r;
    this.writePos = (idx + 1) % FFT_SIZE;
    this.deepRing[this.deepWrite] = (l + r) * 0.5;
    this.deepWrite = (this.deepWrite + 1) % this.deepRing.length;
  }

  /** Copy the last `seconds` of mono audio for the slow deep-analysis worker. */
  getRecentMono(seconds = 8): Float32Array {
    const n = Math.min(this.deepRing.length, Math.round(seconds * SAMPLE_RATE));
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++)
      out[i] = this.deepRing[(this.deepWrite - n + i + this.deepRing.length) % this.deepRing.length];
    return out;
  }

  get audioMs(): number {
    return (this.totalSamples / SAMPLE_RATE) * 1000;
  }

  hasAudio(): boolean {
    return this.totalSamples > SAMPLE_RATE * 2;
  }

  /** True while audio is active (used to gate the slow deep worker). */
  isActive(): boolean {
    return this.playing && this.level > 0.02;
  }

  applyDeep(result: DeepAnalysisResult): void {
    const normalized = normalizeKeyName(result.key);
    this.deep = {
      key: normalized,
      keyConfidence: clamp(result.keyStrength),
      bpm: result.bpm > 0 ? result.bpm : 0,
      bpmConfidence: clamp(result.bpmConfidence),
      danceability: result.danceability,
      onsetRate: result.onsetRate,
      engine: result.engine,
    };
    if (normalized.includes(' ')) {
      this.deepKey = normalized;
      this.deepKeyStrength = clamp(result.keyStrength);
    }
    const hintBpm = result.bpm > 0 && result.bpmConfidence > 0.15
      ? result.bpm
      : (result.essBpm && result.essBpm > 0 ? result.essBpm : 0);
    if (hintBpm > 0)
      this.rhythm.setHint(hintBpm, result.bpmConfidence > 0.15 ? result.bpmConfidence : 0.35);
  }

  /**
   * Produces decaying idle frames when audio capture is silent or stalled.
   * A no-op while frames from real PCM are arriving.
   */
  idleTick(nowMs: number): void {
    // Only emit synthetic idle frames when PCM capture has actually stalled.
    // Capture chunks arrive in bursts; emitting idle frames between bursts
    // would inject zero-ODF hops and corrupt tempo/beat tracking.
    if (nowMs - this.lastPushWall < 160)
      return;
    if (nowMs - this.lastEmitWall < HOP_MS * 0.9)
      return;
    this.idleSteps++;
    this.decayIdle();
    this.emit(this.makeFrame(nowMs, false));
  }

  private emit(frame: ScoreFrame): void {
    this.lastEmitWall = frame.t;
    this.lastFrameWall = frame.t;
    this.onFrame?.(frame);
  }

  /* --------------------------- fast hop ----------------------------- */

  private processFastHop(nowMs: number): void {
    const N = FFT_SIZE;
    const w = this.window;
    this.fastHops++;

    // 1. FFT of left and right channels over the latest 4096 samples.
    for (let ch = 0; ch < 2; ch++) {
      const ring = ch === 0 ? this.ringL : this.ringR;
      const spec = ch === 0 ? this.specL : this.specR;
      for (let i = 0; i < N; i++) {
        const idx = (this.writePos + i) % N;
        this.re[i] = ring[idx] * w[i];
        this.im[i] = 0;
      }
      this.fft.transform(this.re, this.im);
      spec[0] = this.re[0] * this.re[0];
      spec[HALF] = this.re[HALF] * this.re[HALF];
      for (let k = 1; k < HALF; k++)
        spec[k] = this.re[k] * this.re[k] + this.im[k] * this.im[k];
    }

    // 2. Time-domain measurements over the newest fast hop (512 samples).
    let sumSqL = 0;
    let sumSqR = 0;
    let sumSqSide = 0;
    const start = (this.writePos - FAST_HOP + N) % N;
    for (let i = 0; i < FAST_HOP; i++) {
      const idx = (start + i) % N;
      const l = this.ringL[idx];
      const r = this.ringR[idx];
      sumSqL += l * l;
      sumSqR += r * r;
      const side = (l - r) * 0.5;
      sumSqSide += side * side;
    }
    const rmsLin = Math.sqrt((sumSqL + sumSqR) / (2 * FAST_HOP));
    const rmsDb = 20 * Math.log10(rmsLin + 1e-9);
    const rawActive = rmsDb > ACTIVE_RMS_DB;
    this.activeNow = rawActive;

    // 3. Slow AGC.
    if (rawActive) {
      this.silentHops = 0;
      if (!this.agcInitialized) {
        this.rmsSlowDb = rmsDb;
        this.agcInitialized = true;
      } else {
        const k = rmsDb > this.rmsSlowDb ? 0.028 : 0.0045;
        this.rmsSlowDb += (rmsDb - this.rmsSlowDb) * k;
      }
    } else {
      this.silentHops++;
      if (this.silentHops > ODF_RATE * 2.2)
        this.agcInitialized = false;
    }
    const gainDb = clamp(AGC_TARGET_DB - this.rmsSlowDb, 0, 36);
    const playing = rawActive || this.silentHops < ODF_RATE * 1.05;
    this.playing = playing;

    // 4. Band energies + raw log-magnitude flux (ODF).
    const NORM = 16 / (N * N);
    let odfAll = 0;
    let odfLow = 0;
    let odfMid = 0;
    let odfHigh = 0;
    let weightedPan = 0;
    let panWeight = 0;
    let centroidNum = 0;
    let centroidDen = 0;

    for (let b = 0; b < BAND_COUNT; b++) {
      const def = this.bandsDef[b];
      let pL = 0;
      let pR = 0;
      for (let k = def.binStart; k < def.binEnd; k++) {
        const t = def.tilt[k - def.binStart];
        pL += this.specL[k] * t;
        pR += this.specR[k] * t;
      }
      const ampDb = 10 * Math.log10((pL + pR) * 0.5 * NORM + 1e-18);
      const norm = rawActive
        ? Math.pow(clamp((ampDb + gainDb - BAND_FLOOR_DB) / (BAND_CEIL_DB - BAND_FLOOR_DB)), 1.16)
        : 0;
      const prevNorm = this.prevRawNorm[b];
      this.rawNorm[b] = norm;

      // Log-magnitude spectral flux for onsets and beat tracking.
      if (rawActive) {
        const d = Math.log1p(7 * norm) - Math.log1p(7 * prevNorm);
        if (d > 0) {
          odfAll += d;
          if (def.center < 180)
            odfLow += d;
          else if (def.center < 2200)
            odfMid += d;
          else
            odfHigh += d;
        }
      }

      // Smoothed band envelope (fast-hop time constants).
      const prev = this.bands[b];
      const k = norm > prev ? 0.34 : 0.06;
      this.bands[b] = prev + (norm - prev) * k;
      this.peaks[b] = Math.max(norm, this.peaks[b] - 0.0052);

      // Stereo pan of this band.
      const pan = (pR - pL) / (pR + pL + 1e-15);
      const pt = norm > 0.03 ? norm : 0;
      if (pt > 0) {
        this.pans[b] += (pan - this.pans[b]) * 0.12;
        weightedPan += pan * pt;
        panWeight += pt;
      }
      centroidNum += norm * (b / (BAND_COUNT - 1));
      centroidDen += norm;
    }

    // 5. HPSS on the 64-band envelope: median over time (harmonic) and over
    // frequency (percussive) — Fitzgerald-style separation on a band matrix.
    this.updateHpss();
    // Also seed prevHBand/prevPBand on the very first hop.

    // 6. Region flatness (tonal vs noisy) with relative noise floor.
    for (const rt of this.regions) {
      const count = Math.max(1, rt.binEnd - rt.binStart);
      let pMax = 0;
      for (let k = rt.binStart; k < rt.binEnd; k++)
        pMax = Math.max(pMax, this.specL[k] + this.specR[k]);
      const floor = Math.max(1e-30, pMax * 1e-6);
      let pSum = 0;
      let logSum = 0;
      for (let k = rt.binStart; k < rt.binEnd; k++) {
        const p = Math.max(floor, this.specL[k] + this.specR[k]);
        pSum += p;
        logSum += Math.log(p);
      }
      const flat = clamp(Math.exp(logSum / count) / (pSum / count + 1e-30), 0, 1);
      if (!rt.flatnessInit) {
        rt.state.flatness = flat;
        rt.flatnessInit = true;
      } else {
        rt.state.flatness += (flat - rt.state.flatness) * 0.22;
      }
    }

    // 7. Region harmonic/percussive energies, flux pulses, sustain.
    for (const rt of this.regions) {
      const nb = rt.bands.length;
      let hSum = 0, hMax = 0, pSum = 0, pMaxV = 0;
      let fH = 0, fP = 0;
      for (const b of rt.bands) {
        const hv = this.hBand[b];
        const pv = this.pBand[b];
        hSum += hv;
        if (hv > hMax) hMax = hv;
        pSum += pv;
        if (pv > pMaxV) pMaxV = pv;
        if (rawActive) {
          const dh = hv - this.prevHBand[b];
          const dp = pv - this.prevPBand[b];
          if (dh > 0) fH += dh;
          if (dp > 0) fP += dp;
        }
      }
      // Scale region energies into a musical 0..1 working range: a sparse
      // narrow band rarely reaches full scale even when it is clearly audible.
      const hInst = clamp((0.35 * (hSum / nb) + 0.65 * hMax) * 1.7);
      const pInst = clamp((0.35 * (pSum / nb) + 0.65 * pMaxV) * 1.45);
      const fluxH = (fH / nb) * 4.2;
      const fluxP = (fP / nb) * 4.2;

      const st = rt.state;
      const kh = hInst > st.h ? 0.42 : 0.075;
      st.h += (hInst - st.h) * kh;
      const kp = pInst > st.p ? 0.46 : 0.085;
      st.p += (pInst - st.p) * kp;

      // Tonality blends spectral flatness (fine spectrum) with the harmonic
      // fraction from HPSS (robust when kicks share the same register).
      const flatTonal = tonalFromFlatness(st.flatness);
      const fracH = st.h / (st.h + st.p + 1e-6);
      const tonalTarget = clamp(0.42 * flatTonal + 0.58 * clamp((fracH - 0.18) / 0.5, 0, 1));
      st.tonal += (tonalTarget - st.tonal) * 0.18;

      rt.fluxSlowH += (fluxH - rt.fluxSlowH) * 0.012;
      rt.fluxSlowP += (fluxP - rt.fluxSlowP) * 0.012;
      // Legato vs articulated: the harmonic share from HPSS tells whether the
      // region is dominated by sustained tones or by plucks/percussion.
      const legatoTarget = clamp((fracH - 0.34) / 0.38, 0.05, 1);
      st.legato += (legatoTarget - st.legato) * 0.085;
      const instH = rawActive ? clamp((fluxH - rt.fluxSlowH * 1.18) * 2.1, 0, 1) : 0;
      const instP = rawActive ? clamp((fluxP - rt.fluxSlowP * 1.18) * 2.1, 0, 1) : 0;
      st.pulseH = Math.max(instH, st.pulseH * 0.78);
      st.pulseP = Math.max(instP, st.pulseP * 0.78);
      if (!rawActive && st.pulseH < 0.004) st.pulseH = 0;
      if (!rawActive && st.pulseP < 0.004) st.pulseP = 0;

      const shTarget = rawActive ? hInst : 0;
      st.sustainH += (shTarget - st.sustainH) * (shTarget > st.sustainH ? 0.055 : 0.010);
      const spTarget = rawActive ? pInst : 0;
      st.sustainP += (spTarget - st.sustainP) * (spTarget > st.sustainP ? 0.09 : 0.02);

      // Harmonic / percussive band flux history.
      for (const b of rt.bands) {
        this.prevHBand[b] = this.hBand[b];
        this.prevPBand[b] = this.pBand[b];
      }
    }
    // Bands without a region (rare) still need their history advanced.
    for (let b = 0; b < BAND_COUNT; b++) {
      if (!this.bandRegion[b]) {
        this.prevHBand[b] = this.hBand[b];
        this.prevPBand[b] = this.pBand[b];
      }
    }

    // 8. Global measures.
    if (rawActive) {
      const midLin = Math.sqrt(((sumSqL + sumSqR) * 0.25) / FAST_HOP);
      const sideLin = Math.sqrt(sumSqSide / FAST_HOP);
      const widthNow = clamp(sideLin / (midLin + 1e-5), 0, 1);
      this.width += (widthNow - this.width) * 0.07;
      const stereoNow = panWeight > 1e-5 ? clamp(weightedPan / panWeight, -1, 1) : 0;
      this.stereo += (stereoNow - this.stereo) * 0.06;
      const centroidNow = centroidDen > 1e-5 ? centroidNum / centroidDen : this.centroid;
      this.centroid += (centroidNow - this.centroid) * 0.06;
    }
    const levelNow = rawActive ? clamp((rmsDb + gainDb + 38) / 32, 0, 1) : 0;
    this.level += (levelNow - this.level) * 0.11;
    if (this.level < 0.002)
      this.level = 0;

    this.bass += ((this.regionLookup.sub.state.h + this.regionLookup.low.state.h) * 0.5 - this.bass) * 0.1;
    this.mid += ((this.regionLookup.lowMid.state.h + this.regionLookup.mid.state.h) * 0.5 - this.mid) * 0.1;
    this.high += ((this.regionLookup.high.state.h + this.regionLookup.air.state.h) * 0.5 - this.high) * 0.1;
    this.flatness += ((this.regionLookup.lowMid.state.flatness + this.regionLookup.mid.state.flatness +
      this.regionLookup.upperMid.state.flatness + this.regionLookup.high.state.flatness) * 0.25 - this.flatness) * 0.1;

    // 9. Rhythm: multi-band ODF → tempo + DP beats.
    const audioMs = this.audioMs;
    const odfScaled = odfAll * 0.32;
    this.odfSlow += (odfScaled - this.odfSlow) * 0.012;
    const odfInst = rawActive ? clamp((odfScaled - this.odfSlow * 1.2) * 1.9, 0, 1) : 0;
    this.onsetPulse = Math.max(odfInst, this.onsetPulse * 0.78);
    if (!rawActive && this.onsetPulse < 0.004)
      this.onsetPulse = 0;
    const beatInfo = this.rhythm.push(odfAll, odfLow, odfMid, odfHigh, playing);
    if (beatInfo.beatWrap) {
      this.pendingEvents.push({r: -1, s: beatInfo.beatStrength, t: audioMs, beat: true, bar: beatInfo.beatIndex});
    }

    // 10. Ensemble interpretation at the fast-hop rate.
    const orch = this.orchestrator.step({
      playing,
      regions: this.regionStateView,
      chordStrength: this.chordStrength,
      chordConfidence: this.chordConfidence,
      chordPulse: this.chordPulse,
    });
    this.chordPulse *= 0.90; // ≈0.5 s tail, replenished by updateChord
    if (this.chordPulse < 0.004)
      this.chordPulse = 0;

    // 11. Discrete onset events for the renderer's push queue.
    if (rawActive)
      this.collectRoleEvents(audioMs);

    // 12. Emit a frame every two fast hops (46.875 Hz).
    if (this.fastHops % FRAME_HOPS === 0) {
      this.updateFrameRateFeatures(nowMs, playing, orch);
    }

    for (let b = 0; b < BAND_COUNT; b++)
      this.prevRawNorm[b] = this.rawNorm[b];
  }

  /** HPSS band matrix: temporal median = harmonic, spectral median = percussive. */
  private updateHpss(): void {
    const base = this.hpWrite * BAND_COUNT;
    for (let b = 0; b < BAND_COUNT; b++)
      this.hpHist[base + b] = this.rawNorm[b];
    this.hpWrite = (this.hpWrite + 1) % HPSS_TIME;
    this.hpFilled = Math.min(this.hpFilled + 1, HPSS_TIME);
    const frames = this.hpFilled;

    for (let b = 0; b < BAND_COUNT; b++) {
      for (let t = 0; t < frames; t++) {
        const idx = (this.hpWrite - 1 - t + HPSS_TIME) % HPSS_TIME;
        this.hpScratch[t] = this.hpHist[idx * BAND_COUNT + b];
      }
      this.hpTime[b] = medianInPlace(this.hpScratch, frames);
    }

    const half = HPSS_FREQ >> 1;
    for (let b = 0; b < BAND_COUNT; b++) {
      for (let j = 0; j < HPSS_FREQ; j++) {
        const bi = Math.min(BAND_COUNT - 1, Math.max(0, b - half + j));
        this.hpScratch[j] = this.rawNorm[bi];
      }
      const pFreq = medianInPlace(this.hpScratch, HPSS_FREQ);
      const h = this.hpTime[b];
      const maskH = (h * h) / (h * h + pFreq * pFreq + 1e-6);
      // Keep a soft harmonic/percussive partition; both parts sum to rawNorm.
      this.hBand[b] = this.rawNorm[b] * maskH;
      this.pBand[b] = this.rawNorm[b] * (1 - maskH);
    }
  }

  private roleSignals(): number[] {
    const r = this.regionLookup;
    const midNoise = Math.max(
      r.lowMid.state.pulseP * clamp(r.lowMid.state.p * 1.8),
      r.mid.state.pulseP * clamp(r.mid.state.p * 1.8),
      r.upperMid.state.pulseP * clamp(r.upperMid.state.p * 1.9) * 0.55,
    );
    const pluckPulse = Math.max(r.lowMid.state.pulseH * 0.9, r.mid.state.pulseH, r.upperMid.state.pulseH * 0.75);
    return [
      Math.max(r.sub.state.pulseP, r.low.state.pulseP * 0.85, midNoise * 0.9),
      Math.max(r.sub.state.pulseH * 0.55, r.low.state.pulseH, r.lowMid.state.pulseH * 0.25),
      r.lowMid.state.pulseH,
      r.mid.state.pulseH,
      Math.max(pluckPulse, this.chordPulse * 0.85),
      r.upperMid.state.pulseH,
      Math.max(r.high.state.pulseH, r.air.state.pulseH) * 0.8,
      Math.max(r.high.state.pulseP, r.air.state.pulseP * 0.9, r.upperMid.state.pulseP * 0.55, midNoise * 0.4),
    ];
  }

  private collectRoleEvents(audioMs: number): void {
    const signals = this.roleSignals();
    const thresholds = [0.36, 0.34, 0.36, 0.36, 0.34, 0.38, 0.40, 0.34];
    const cooldowns = [5, 8, 8, 8, 6, 8, 9, 5]; // in fast hops (10.7 ms)
    for (let role = 0; role < ROLE_COUNT; role++) {
      const s = signals[role];
      const rising = s > thresholds[role] && s > this.prevRoleSignal[role] + 0.01;
      const cooled = this.fastHops - this.lastRoleEventHop[role] >= cooldowns[role];
      if (rising && cooled) {
        this.lastRoleEventHop[role] = this.fastHops;
        this.pendingEvents.push({r: role, s: clamp(s), t: audioMs});
      }
      this.prevRoleSignal[role] = s;
    }
  }

  /* ------------------------- frame-rate features -------------------- */

  private updateFrameRateFeatures(
    nowMs: number,
    playing: boolean,
    orch: {roles: number[]; hits: number[]},
  ): void {
    this.updateChroma();
    this.updateChord(playing);
    this.chordStrength = topThreeMean(this.chroma) * this.chromaGate;
    this.updateKey();
    this.updateStructure();

    // The harp gets its chord-change accent through the same push queue.
    const audioMs = this.audioMs;
    if (playing && this.chordPulse > 0.72 && this.lastChordEventAgeMs(audioMs) > 90)
      this.pendingEvents.push({r: 4, s: 0.8, t: audioMs});

    // Expire stale events and deliver the fresh ones once.
    const fresh: OnsetEvent[] = [];
    for (const ev of this.pendingEvents) {
      const age = audioMs - ev.t;
      if (age > 150)
        continue;
      const item: OnsetEvent = {r: ev.r, s: ev.s, age: Math.max(0, Math.round(age))};
      if (ev.beat !== undefined) {
        item.beat = ev.beat;
        item.bar = ev.bar;
      }
      fresh.push(item);
    }
    this.pendingEvents.length = 0;
    // Sort so the strongest/oldest deliver consistently.
    fresh.sort((a, b) => (b.age - a.age) || (b.s - a.s));

    this.emit(this.makeFrame(nowMs, playing, orch, fresh.slice(0, 24)));
    this.idleSteps = 0;
  }

  private lastChordEventTime = -9999;

  private lastChordEventAgeMs(audioMs: number): number {
    const age = audioMs - this.lastChordEventTime;
    if (age > 30)
      this.lastChordEventTime = audioMs;
    return age;
  }

  private updateChroma(): void {
    const M = 16384;
    const N = FFT_SIZE;
    const w = this.window;
    for (let i = 0; i < N; i++) {
      const idx = (this.writePos + i) % N;
      this.chromaRe[i] = ((this.ringL[idx] + this.ringR[idx]) * 0.5) * w[i];
      this.chromaIm[i] = 0;
    }
    for (let i = N; i < M; i++) {
      this.chromaRe[i] = 0;
      this.chromaIm[i] = 0;
    }
    this.chromaFft.transform(this.chromaRe, this.chromaIm);

    const powers = new Float64Array(12);
    for (const bin of this.chromaBins) {
      const r = this.chromaRe[bin.k];
      const im = this.chromaIm[bin.k];
      powers[bin.pc] += (r * r + im * im) * bin.w;
    }
    let maxP = 0;
    for (let pc = 0; pc < 12; pc++)
      maxP = Math.max(maxP, powers[pc]);
    for (let pc = 0; pc < 12; pc++) {
      const prev = this.chroma[pc];
      const target = maxP > 1e-16 ? Math.sqrt(powers[pc] / maxP) : 0;
      const k = target > prev ? 0.5 : 0.22;
      this.prevChroma[pc] = prev;
      this.chroma[pc] = prev + (target - prev) * k;
    }
    let l1 = 0;
    for (let pc = 0; pc < 12; pc++)
      l1 += Math.abs(this.chroma[pc] - this.prevChroma[pc]);
    this.pendingChromaNovelty = l1;

    const r = this.regionLookup;
    const coreEnergy = (r.lowMid.state.h + r.mid.state.h + r.upperMid.state.h) / 3;
    const tonalCore = (
      r.lowMid.state.tonal * 0.35 + r.mid.state.tonal * 0.4 + r.upperMid.state.tonal * 0.25
    );
    const coreSustain = (
      sustainGate(r.lowMid.state.sustainH) + sustainGate(r.mid.state.sustainH) + sustainGate(r.upperMid.state.sustainH)
    ) / 3;
    const gateTarget = smoothstep(0.03, 0.16, coreEnergy) * smoothstep(0.18, 0.52, tonalCore) *
      smoothstep(0.08, 0.42, coreSustain);
    this.chromaGate += (gateTarget - this.chromaGate) * 0.25;
  }

  private updateChord(playing: boolean): void {
    const noveltyPulse = clamp(this.pendingChromaNovelty * 1.25, 0, 1);
    this.chordPulse = Math.max(noveltyPulse * (playing ? 1 : 0), this.chordPulse * 0.78);
    if (this.chordPulse < 0.004)
      this.chordPulse = 0;

    const chroma = Array.from(this.chroma);
    const strength = topThreeMean(chroma) * this.chromaGate;
    const ranked = bestChordCandidates(chroma);
    const best = ranked[0];
    const second = ranked[1];
    const valid = playing && this.chromaGate > 0.38 && strength > 0.34 && best.score > 0.58;

    if (valid) {
      if (this.chordCandidate && this.chordCandidate.name === best.name) {
        this.chordCandidateCount++;
        this.chordCandidate = best;
      } else {
        this.chordCandidate = best;
        this.chordCandidateCount = 1;
      }
      const margin = best.score - second.score;
      const targetConf = clamp(
        (0.30 + clamp(margin * 4.0, 0, 0.55) + clamp((best.score - 0.58) * 1.5, 0, 0.15)) *
        clamp((strength - 0.22) / 0.32, 0, 1),
        0, 1,
      );
      this.chordConfidence += (targetConf - this.chordConfidence) * 0.15;

      const stable = this.chordCandidateCount >= (this.chord === '—' ? 5 : 8);
      if (stable && (this.chord === '—' || (best.name !== this.chord && best.score > this.currentChordScore + 0.015))) {
        const changed = best.name !== this.chord;
        this.chord = best.name;
        this.currentChordScore = best.score;
        this.chordInvalidCount = 0;
        if (changed) {
          this.chordPulse = 1;
          this.lastChordEventTime = this.audioMs - 999; // allow a harp event
          if (best.name !== '—' && this.chord !== '—') {
            const mode = chordMode(this.chord);
            if (mode === 'minor')
              this.minorChordHits = Math.min(24, this.minorChordHits + 1);
            else if (mode === 'major')
              this.majorChordHits = Math.min(24, this.majorChordHits + 0.7);
          }
        }
      } else if (best.name === this.chord) {
        this.currentChordScore = best.score;
        this.chordInvalidCount = 0;
      }
    } else {
      this.chordCandidateCount = 0;
      this.chordInvalidCount++;
      this.chordConfidence *= 0.94;
      if (this.chordInvalidCount > 10 || (!playing && this.chordInvalidCount > 3)) {
        this.chord = '—';
        this.currentChordScore = 0;
        this.chordConfidence = 0;
      }
    }
  }

  private updateKey(): void {
    const keyGate = this.chromaGate;
    for (let pc = 0; pc < 12; pc++)
      this.keyChroma[pc] = this.keyChroma[pc] * 0.998 + this.chroma[pc] * keyGate * 0.012;
    this.majorChordHits *= 0.992;
    this.minorChordHits *= 0.992;
    this.keyCounter++;
    if (this.keyCounter < 24)
      return;
    this.keyCounter = 0;
    const total = this.keyChroma.reduce((a, b) => a + b, 0);
    if (total < 0.25) {
      this.keyConfidence *= 0.85;
      if (this.keyConfidence < 0.08)
        this.key = '—';
      return;
    }
    const profile = Array.from(this.keyChroma);
    let best = -2;
    let second = -2;
    let bestName = '—';
    let bestR = -2;
    for (let root = 0; root < 12; root++) {
      const major = new Array<number>(12);
      const minor = new Array<number>(12);
      for (let pc = 0; pc < 12; pc++) {
        major[pc] = KEY_MAJOR[(pc - root + 12) % 12];
        minor[pc] = KEY_MINOR[(pc - root + 12) % 12];
      }
      // Chords provide mode evidence that resolves relative major/minor ties.
      const modeBonus = clamp((this.majorChordHits - this.minorChordHits) * 0.014, -0.055, 0.055);
      const rMaj = correlate(profile, major) + modeBonus;
      const rMin = correlate(profile, minor) - modeBonus;
      for (const [r, mode] of [[rMaj, 'major'], [rMin, 'minor']] as const) {
        if (r > best) {
          second = best;
          best = r;
          bestR = r;
          bestName = `${NOTE_NAMES[root]} ${mode}`;
        } else if (r > second) {
          second = r;
        }
      }
    }
    let chosenName = bestName;
    let chosenR = bestR;
    let deepAgrees = false;
    if (this.deepKey) {
      const deepProfile = keyProfile(this.deepKey);
      if (deepProfile) {
        const samePitchSet = sameScaleSet(this.deepKey, bestName);
        if (this.deepKey === bestName) {
          deepAgrees = true;
        } else if (samePitchSet) {
          // Relative major/minor: both agree on the scale; mode comes from chords.
          deepAgrees = true;
        } else if (this.keyConfidence < 0.25 && this.deepKeyStrength > 0.55) {
          // Local chroma is still unsure: trust the slow MIR worker.
          const rDeep = correlate(profile, deepProfile);
          if (rDeep > 0.42) {
            chosenName = this.deepKey;
            chosenR = rDeep;
          }
        }
      }
    }
    let conf = clamp((chosenR - second) * 5.5 + (chosenR - 0.35) * 0.9, 0, 1);
    if (deepAgrees)
      conf = clamp(conf + 0.12 * this.deepKeyStrength);
    if (conf > 0.16 && chosenR > 0.35) {
      if (chosenName === this.key) {
        this.keyCandidateName = '';
        this.keyCandidateCount = 0;
        this.keyConfidence += (conf - this.keyConfidence) * 0.35;
      } else {
        if (this.keyCandidateName === chosenName)
          this.keyCandidateCount++;
        else {
          this.keyCandidateName = chosenName;
          this.keyCandidateCount = 1;
        }
        const needed = this.key === '—' ? 5 : 10; // ≈2.5 s / ≈5 s of stable evidence
        if (this.keyCandidateCount >= needed) {
          this.key = chosenName;
          this.keyConfidence = conf * 0.6;
          this.keyCandidateName = '';
          this.keyCandidateCount = 0;
        } else {
          // Keep the previous key; nudge confidence toward the evidence size.
          this.keyConfidence += (conf - this.keyConfidence) * 0.12;
        }
      }
    } else {
      this.keyConfidence *= 0.9;
      if (this.keyConfidence < 0.1)
        this.key = '—';
    }
  }

  private updateStructure(): void {
    this.movementCooldown = Math.max(0, this.movementCooldown - 1);
    this.profileCounter++;
    if (this.profileCounter < Math.round(0.8 * HOP_RATE))
      return;
    this.profileCounter = 0;
    this.profileHistory.push(new Float64Array(this.bands));
    if (this.profileHistory.length > 9)
      this.profileHistory.shift();
    if (this.profileHistory.length < 7) {
      this.novelty *= 0.9;
      return;
    }
    const n = this.profileHistory.length;
    let diff = 0;
    for (let b = 0; b < BAND_COUNT; b++) {
      const recent = (this.profileHistory[n - 1][b] + this.profileHistory[n - 2][b] + this.profileHistory[n - 3][b]) / 3;
      const old = (this.profileHistory[n - 4][b] + this.profileHistory[n - 5][b] + this.profileHistory[n - 6][b]) / 3;
      diff += Math.abs(recent - old);
    }
    diff /= BAND_COUNT;
    const raw = clamp((diff - 0.03) * 5.6, 0, 1);
    this.novelty += (raw - this.novelty) * 0.45;
    if (raw > 0.28 && this.movementCooldown === 0 && this.level > 0.08) {
      this.movement++;
      this.movementCooldown = Math.round(9.0 * HOP_RATE);
    }
  }

  /* ------------------------------ idle ------------------------------ */

  private decayIdle(): void {
    for (let b = 0; b < BAND_COUNT; b++) {
      this.rawNorm[b] = 0;
      this.prevRawNorm[b] = 0;
      this.hBand[b] = 0;
      this.pBand[b] = 0;
      this.prevHBand[b] = 0;
      this.prevPBand[b] = 0;
      this.bands[b] *= 0.88;
      this.peaks[b] = Math.max(0, this.peaks[b] - 0.012);
      this.pans[b] *= 0.92;
    }
    for (const rt of this.regions) {
      rt.state.h *= 0.88;
      rt.state.p *= 0.88;
      rt.state.pulseH *= 0.72;
      rt.state.pulseP *= 0.72;
      rt.state.legato += (0.5 - rt.state.legato) * 0.1;
      rt.state.sustainH *= 0.9;
      rt.state.sustainP *= 0.9;
    }
    this.level *= 0.86;
    this.width *= 0.9;
    this.stereo *= 0.9;
    this.bass *= 0.9;
    this.mid *= 0.9;
    this.high *= 0.9;
    this.chordPulse *= 0.78;
    this.onsetPulse *= 0.75;
    this.chordConfidence *= 0.86;
    this.chromaGate *= 0.85;
    this.chordStrength *= 0.85;
    for (let pc = 0; pc < 12; pc++)
      this.chroma[pc] *= 0.92;
    this.orchestrator.step({
      playing: false,
      regions: this.regionStateView,
      chordStrength: 0,
      chordConfidence: 0,
      chordPulse: 0,
    });
    this.rhythm.push(0, 0, 0, 0, false);
    if (this.idleSteps > 2) {
      this.chord = '—';
      this.chordConfidence = 0;
    }
    this.novelty *= 0.85;
    this.pendingEvents.length = 0;
    this.playing = false;
  }

  private makeFrame(
    nowMs: number,
    playing: boolean,
    orch?: {roles: number[]; hits: number[]},
    events: OnsetEvent[] = [],
  ): ScoreFrame {
    let roles: number[];
    let hits: number[];
    if (orch) {
      roles = orch.roles;
      hits = orch.hits;
    } else {
      const out = this.orchestrator.step({
        playing: false,
        regions: this.regionStateView,
        chordStrength: 0,
        chordConfidence: 0,
        chordPulse: 0,
      });
      roles = out.roles;
      hits = out.hits;
    }
    const frame: ScoreFrame = {
      seq: this.seq++,
      t: nowMs,
      playing,
      level: this.level,
      bands: Array.from(this.bands),
      peaks: Array.from(this.peaks),
      pans: Array.from(this.pans),
      bass: clamp(this.bass),
      mid: clamp(this.mid),
      high: clamp(this.high),
      centroid: clamp(this.centroid),
      flux: clamp(this.onsetPulse),
      onset: clamp(this.onsetPulse),
      beat: clamp(this.rhythm.beat),
      beatPhase: this.rhythm.phase,
      bpm: this.rhythm.bpm,
      tempoConfidence: clamp(this.rhythm.bpmConfidence * 0.7 + this.rhythm.beatStrength * 0.3),
      chroma: Array.from(this.chroma),
      flatness: clamp(this.flatness),
      beatIndex: this.rhythm.beatIndex,
      barPhase: this.rhythm.barPhase,
      events,
      deep: this.deep ? {...this.deep} : null,
      chord: this.chord,
      chordConfidence: clamp(this.chordConfidence),
      chordPulse: clamp(this.chordPulse),
      key: this.key,
      keyConfidence: clamp(this.keyConfidence),
      stereo: clamp(this.stereo, -1, 1),
      width: clamp(this.width),
      movement: this.movement,
      novelty: clamp(this.novelty),
      roles,
      hits,
    };
    return frame;
  }
}

/** Median of the first n values (reorders the scratch array). */
function medianInPlace(buf: Float64Array, n: number): number {
  if (n <= 0)
    return 0;
  // Insertion sort is fastest for our tiny windows (n ≤ 15).
  for (let i = 1; i < n; i++) {
    const v = buf[i];
    let j = i - 1;
    while (j >= 0 && buf[j] > v) {
      buf[j + 1] = buf[j];
      j--;
    }
    buf[j + 1] = v;
  }
  return buf[n >> 1];
}

function topThreeMean(values: ArrayLike<number>): number {
  let a = 0, b = 0, c = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v >= a) {
      c = b; b = a; a = v;
    } else if (v >= b) {
      c = b; b = v;
    } else if (v > c) {
      c = v;
    }
  }
  return (a + b + c) / 3;
}

export {smoothstep, frac};
