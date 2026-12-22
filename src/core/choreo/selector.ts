import type {DisplayState} from '../state';
import type {ClipMeta, MotionLibrary} from './library';

const clamp = (x: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, x));

/**
 * Soft genre affinity from spectral character — probabilities, not a hard
 * classifier, because the music can be anything.
 */
function genreWeights(state: DisplayState): Map<string, number> {
  const drum = state.roles[0];
  const bass = state.roles[1];
  const mid = state.roles[3] + state.roles[4];
  const high = state.roles[6] + state.roles[7];
  const tonal = 1 - state.flatness;
  const w = new Map<string, number>();
  const add = (g: string, v: number): void => {
    w.set(g, (w.get(g) ?? 0) + v);
  };
  // percussive, bass-heavy → street styles
  add('gBR', 0.5 * drum + 0.3 * bass);
  add('gMH', 0.45 * drum + 0.3 * bass + 0.2 * (1 - tonal));
  add('gLH', 0.4 * drum + 0.3 * bass);
  add('gHO', 0.5 * drum + 0.25 * bass + 0.25 * clamp(state.bpm / 130));
  add('gPO', 0.4 * drum + 0.3 * (1 - tonal));
  add('gLO', 0.35 * drum + 0.3 * mid);
  add('gKR', 0.4 * drum + 0.3 * (1 - tonal) + 0.2 * state.rms);
  // tonal, melodic → jazz / waacking
  add('gWA', 0.4 * mid + 0.3 * tonal + 0.2 * high);
  add('gJS', 0.4 * mid + 0.35 * tonal);
  add('gJB', 0.35 * mid + 0.4 * tonal + 0.2 * (1 - state.rms));
  return w;
}

export interface Selection {
  clip: ClipMeta;
  score: number;
}

/**
 * Pick the next clip on a bar boundary: tempo reachability, energy match,
 * genre affinity, transition-graph reachability and recency penalty.
 */
export function selectNext(
  lib: MotionLibrary,
  state: DisplayState,
  currentId: string | null,
  recent: string[],
): Selection | null {
  if (!state.beatGridLive || lib.clips.length === 0)
    return null;
  const gw = genreWeights(state);
  const targetEnergy = clamp(0.25 + 0.75 * state.rms + 0.2 * state.roles[0]);
  const current = currentId ? lib.meta(currentId) : undefined;
  const edgeCost = new Map<string, number>();
  if (current)
    for (const e of current.edges)
      edgeCost.set(e.to, e.cost);

  let best: Selection | null = null;
  const scored: Selection[] = [];
  for (const clip of lib.clips) {
    if (clip.id === currentId)
      continue;
    const ratio = clip.bpm / state.bpm;
    const warp = Math.abs(Math.log(ratio));
    if (warp > 0.16)
      continue; // beyond ±16% time-warp the groove breaks
    let score = 1.6 * Math.exp(-Math.pow(warp / 0.07, 2));
    score += 1.1 * Math.exp(-Math.pow((clip.energy - targetEnergy) / 0.3, 2));
    score += 0.9 * clamp(gw.get(clip.genre) ?? 0.2);
    const ec = edgeCost.get(clip.id);
    score += ec !== undefined ? 0.8 * Math.exp(-ec / 6) : 0;
    const ri = recent.indexOf(clip.id);
    if (ri >= 0)
      score -= 1.2 * (1 - ri / Math.max(1, recent.length));
    scored.push({clip, score});
    if (!best || score > best.score)
      best = {clip, score};
  }
  if (!best)
    return null;
  // small variety: sometimes take a near-top alternative
  scored.sort((a, b) => b.score - a.score);
  if (scored.length > 2 && Math.random() < 0.25)
    return scored[1 + Math.floor(Math.random() * 2)];
  return best;
}
