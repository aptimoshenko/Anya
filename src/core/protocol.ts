/**
 * Shared protocol between the Anya audio daemon and the browser stage.
 * Everything is plain JSON over loopback WebSocket. "Roles" are frequency
 * registers inherited from the orchestra engine; the choreographer reads
 * them as per-register energies.
 */

export const PROTOCOL_VERSION = 1;
export const ENGINE_WS_PORT = 47841;
export const SAMPLE_RATE = 48000;
export const FFT_SIZE = 4096;
/** Audio samples between emitted score frames (46.875 Hz). */
export const HOP_SIZE = 1024;
/** Internal fast hop for onsets, HPSS and beat tracking (93.75 Hz). */
export const FAST_HOP = 512;
export const BAND_COUNT = 64;
export const F_MIN = 25;
export const F_MAX = 16000;

export const ROLE_IDS = [
  'drum',
  'bass',
  'cello',
  'violin',
  'harp',
  'brass',
  'flute',
  'bells',
] as const;

export type RoleId = (typeof ROLE_IDS)[number];
export const ROLE_COUNT = ROLE_IDS.length;

export interface RoleMeta {
  id: RoleId;
  /** Russian short name used in the HUD. */
  ru: string;
  /** Latin stage label drawn in 3D. */
  en: string;
  /** What the role listens for. */
  listens: string;
  color: string;
  /** Slice of the 64 spectrum bands painted on the musician's podium. */
  bandStart: number;
  bandEnd: number;
}

export const ROLE_META: Record<RoleId, RoleMeta> = {
  drum: {
    id: 'drum',
    ru: 'Ударные',
    en: 'DRUMS',
    listens: 'бочка, снейр, клэп — перкуссивные атаки',
    color: '#ff5f4a',
    bandStart: 0,
    bandEnd: 3,
  },
  bass: {
    id: 'bass',
    ru: 'Контрабас',
    en: 'BASS',
    listens: 'низкий тональный бас',
    color: '#ff8b3d',
    bandStart: 3,
    bandEnd: 10,
  },
  cello: {
    id: 'cello',
    ru: 'Виолончель',
    en: 'CELLO',
    listens: 'низкая середина, смычковые',
    color: '#f7b04a',
    bandStart: 10,
    bandEnd: 19,
  },
  violin: {
    id: 'violin',
    ru: 'Скрипки',
    en: 'VIOLINS',
    listens: 'средние тона и мелодия',
    color: '#ffe59a',
    bandStart: 19,
    bandEnd: 28,
  },
  harp: {
    id: 'harp',
    ru: 'Арфа',
    en: 'HARP',
    listens: 'аккорды, пэды, щипки и гармония',
    color: '#ff9fb5',
    bandStart: 28,
    bandEnd: 36,
  },
  brass: {
    id: 'brass',
    ru: 'Труба',
    en: 'TRUMPET',
    listens: 'яркая верхняя середина',
    color: '#ffc857',
    bandStart: 36,
    bandEnd: 46,
  },
  flute: {
    id: 'flute',
    ru: 'Флейта',
    en: 'FLUTE',
    listens: 'высокий тональный слой',
    color: '#8ce8c8',
    bandStart: 46,
    bandEnd: 55,
  },
  bells: {
    id: 'bells',
    ru: 'Колокольчики',
    en: 'BELLS',
    listens: 'тарелки, хай-хэт, высокие шумовые атаки',
    color: '#7fd3ff',
    bandStart: 55,
    bandEnd: 64,
  },
};

export const ROLE_LIST: RoleMeta[] = ROLE_IDS.map(id => ROLE_META[id]);

/** Short-lived instrument event, delivered once for sample-accurate visual accents. */
export interface OnsetEvent {
  /** Role index (0..7) or -1 for a generic downbeat/onset. */
  r: number;
  /** Strength 0..1. */
  s: number;
  /** Milliseconds since the onset occurred in the audio stream. */
  age: number;
  /** True for a scheduled beat-grid hit (used for strobes / bar pulses). */
  beat?: boolean;
  /** Beat index in the bar 0..3 when beat is true. */
  bar?: number;
}

/** Results of the slow, deep MIR worker (Essentia.js + @audio/beat). */
export interface DeepInfo {
  key: string;
  keyConfidence: number;
  bpm: number;
  bpmConfidence: number;
  danceability: number;
  onsetRate: number;
  /** Which backend produced the latest refinement. */
  engine: string;
}

export interface ScoreFrame {
  seq: number;
  /** Engine monotonic time, milliseconds. */
  t: number;
  playing: boolean;
  level: number;
  bands: number[];
  peaks: number[];
  /** Per-band stereo balance, -1 (left) .. +1 (right). */
  pans: number[];
  bass: number;
  mid: number;
  high: number;
  centroid: number;
  flux: number;
  onset: number;
  beat: number;
  beatPhase: number;
  /** 0 when no reliable tempo is known. */
  bpm: number;
  tempoConfidence: number;
  chroma: number[];
  /** Global spectral flatness, 0 (tonal) .. 1 (noisy). Drives hall expansion. */
  flatness: number;
  /** Estimated bar position: 0..3 beat inside a 4/4 bar, plus continuous phase. */
  beatIndex: number;
  barPhase: number;
  /** Onset/instrument events fired during the last frame (with audio-age). */
  events: OnsetEvent[];
  /** Slow deep-analysis refinements (null until the worker has data). */
  deep: DeepInfo | null;
  /** Pretty chord symbol such as "Am", "F#maj7" or "—". */
  chord: string;
  chordConfidence: number;
  chordPulse: number;
  key: string;
  keyConfidence: number;
  stereo: number;
  width: number;
  movement: number;
  novelty: number;
  /** Smoothed activity (0..1) for every role, in ROLE_IDS order. */
  roles: number[];
  /** Short-lived hit pulses (0..1) for every role, in ROLE_IDS order. */
  hits: number[];
}

export interface HelloMessage {
  type: 'hello';
  v: number;
  source: string;
  sampleRate: number;
  bandCount: number;
  /** Centre frequency of every band, Hz. */
  bandFreqs: number[];
  roleIds: RoleId[];
  /** Band indices belonging to every role's podium lights. */
  roleBands: number[][];
  edition: string;
}

export interface FrameMessage {
  type: 'frame';
  frame: ScoreFrame;
}

export type ServerMessage = HelloMessage | FrameMessage;

export function generateBandEdges(
  count = BAND_COUNT,
  fMin = F_MIN,
  fMax = F_MAX,
): number[] {
  const edges: number[] = [];
  for (let i = 0; i <= count; i++)
    edges.push(fMin * Math.pow(fMax / fMin, i / count));
  return edges;
}

export function bandCenters(): number[] {
  const edges = generateBandEdges();
  const centers: number[] = [];
  for (let i = 0; i < BAND_COUNT; i++)
    centers.push(Math.sqrt(edges[i] * edges[i + 1]));
  return centers;
}

export function roleBands(): number[][] {
  return ROLE_LIST.map(r => {
    const out: number[] = [];
    for (let b = r.bandStart; b < r.bandEnd; b++)
      out.push(b);
    return out;
  });
}

export function makeHello(source: string, edition = 'engine'): HelloMessage {
  return {
    type: 'hello',
    v: PROTOCOL_VERSION,
    source,
    sampleRate: SAMPLE_RATE,
    bandCount: BAND_COUNT,
    bandFreqs: bandCenters(),
    roleIds: [...ROLE_IDS],
    roleBands: roleBands(),
    edition,
  };
}

export function isFrameMessage(msg: unknown): msg is FrameMessage {
  return typeof msg === 'object' && msg !== null &&
    (msg as {type?: string}).type === 'frame';
}

/** Round numbers so JSON frames stay compact. */
export function roundFrame(frame: ScoreFrame): ScoreFrame {
  const r = (x: number, p = 3): number => {
    const m = 10 ** p;
    return Math.round(x * m) / m;
  };
  const arr = (a: number[]): number[] => a.map(x => r(x));
  return {
    ...frame,
    t: Math.round(frame.t),
    level: r(frame.level),
    bands: arr(frame.bands),
    peaks: arr(frame.peaks),
    pans: frame.pans.map(x => r(x, 2)),
    bass: r(frame.bass),
    mid: r(frame.mid),
    high: r(frame.high),
    centroid: r(frame.centroid),
    flux: r(frame.flux),
    onset: r(frame.onset),
    beat: r(frame.beat),
    beatPhase: r(frame.beatPhase),
    bpm: r(frame.bpm, 1),
    tempoConfidence: r(frame.tempoConfidence),
    chroma: arr(frame.chroma),
    flatness: r(frame.flatness),
    beatIndex: frame.beatIndex,
    barPhase: r(frame.barPhase),
    events: (frame.events ?? []).map(e => ({r: e.r, s: r(e.s), age: Math.round(e.age), ...(e.beat !== undefined ? {beat: e.beat} : {}), ...(e.bar !== undefined ? {bar: e.bar} : {})})),
    deep: frame.deep ? {key: frame.deep.key, keyConfidence: r(frame.deep.keyConfidence), bpm: r(frame.deep.bpm, 1), bpmConfidence: r(frame.deep.bpmConfidence), danceability: r(frame.deep.danceability), onsetRate: r(frame.deep.onsetRate, 2), engine: frame.deep.engine} : null,
    chordConfidence: r(frame.chordConfidence),
    chordPulse: r(frame.chordPulse),
    keyConfidence: r(frame.keyConfidence),
    stereo: r(frame.stereo),
    width: r(frame.width),
    novelty: r(frame.novelty),
    roles: arr(frame.roles),
    hits: arr(frame.hits),
  };
}
