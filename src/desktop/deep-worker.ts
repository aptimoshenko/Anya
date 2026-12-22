/**
 * Slow-path MIR worker. Receives an 8-second mono window of normalized audio
 * from the real-time engine and refines key, tempo, danceability and onset
 * rate using Essentia.js (WASM) and @audio/beat. Runs off the audio thread so
 * the 47-Hz score stream never stalls.
 */
import {parentPort} from 'node:worker_threads';
import {createRequire} from 'node:module';
import {tempo as beatTempo} from '@audio/beat';

const require = createRequire(import.meta.url);

interface EssentiaBundle {
  e: any;
  ess: any;
}

let core: EssentiaBundle | null = null;
let coreError = '';
try {
  const ess = require('essentia.js');
  core = {e: new ess.Essentia(ess.EssentiaWASM), ess};
} catch (error) {
  coreError = (error as Error).message;
}

const FLAT_TO_SHARP: Record<string, string> = {
  'Ab': 'G#', 'A': 'A', 'A#': 'A#', 'Bb': 'A#', 'B': 'B', 'Cb': 'B', 'C': 'C', 'C#': 'C#',
  'Db': 'C#', 'D': 'D', 'D#': 'D#', 'Eb': 'D#', 'E': 'E', 'Fb': 'E', 'F': 'F', 'F#': 'F#',
  'Gb': 'F#', 'G': 'G', 'G#': 'G#',
};

function normalizeKey(key: string, scale: string): string {
  const root = FLAT_TO_SHARP[key] ?? key;
  const mode = /^min/i.test(scale) ? 'minor' : 'major';
  return `${root} ${mode}`;
}

interface DeepRequest {
  id: number;
  audioMs: number;
  samples: Float32Array;
}

parentPort?.on('message', (msg: DeepRequest) => {
  const samples = msg.samples instanceof Float32Array ? msg.samples : new Float32Array(msg.samples);
  const out = {
    id: msg.id,
    audioMs: msg.audioMs,
    key: '—',
    keyStrength: 0,
    bpm: 0,
    bpmConfidence: 0,
    essBpm: 0,
    danceability: 0,
    onsetRate: 0,
    engine: 'none',
    error: coreError,
  };

  // @audio/beat: comb-filter tempo on the sliding window.
  try {
    const t = beatTempo(samples, {fs: 48000, frameSize: 2048, hopSize: 512, minBpm: 50, maxBpm: 200});
    if (t && Number.isFinite(t.bpm) && t.bpm > 0) {
      out.bpm = t.bpm;
      out.bpmConfidence = Math.max(0, Math.min(1, t.confidence));
      out.engine = '@audio/beat';
    }
  } catch { /* keep defaults */ }

  if (core) {
    const {e} = core;
    let vec: any = null;
    try {
      vec = e.arrayToVector(samples);
      try {
        const k = e.KeyExtractor(vec);
        if (k && typeof k.key === 'string' && typeof k.scale === 'string') {
          out.key = normalizeKey(k.key, k.scale);
          out.keyStrength = Number.isFinite(k.strength) ? k.strength : 0;
        }
      } catch { /* ignore */ }
      try {
        const d = e.Danceability(vec);
        if (d && Number.isFinite(d.danceability))
          out.danceability = d.danceability;
      } catch { /* ignore */ }
      try {
        const o = e.OnsetRate(vec);
        if (o && Number.isFinite(o.onsetRate))
          out.onsetRate = o.onsetRate;
      } catch { /* ignore */ }
      try {
        const pb = e.PercivalBpmEstimator(vec);
        if (pb && Number.isFinite(pb.bpm) && pb.bpm > 0)
          out.essBpm = pb.bpm;
      } catch { /* ignore */ }
      if (out.engine === 'none')
        out.engine = 'essentia.js';
      else if (out.key !== '—')
        out.engine = '@audio/beat + essentia.js';
    } catch (error) {
      out.error = (error as Error).message;
    } finally {
      // Essentia WASM vectors are manually managed.
      try { vec?.delete?.(); } catch { /* ignore */ }
    }
  }

  parentPort?.postMessage(out);
});
