import {
  BAND_COUNT,
  ROLE_COUNT,
  ROLE_IDS,
  type DeepInfo,
  type HelloMessage,
  type OnsetEvent,
  type ScoreFrame,
} from './protocol';
import type {LinkStatus} from './source';

const clamp = (x: number, lo = 0, hi = 1): number => Math.min(hi, Math.max(lo, x));
const approach = (current: number, target: number, rate: number, dt: number): number =>
  current + (target - current) * (1 - Math.exp(-rate * dt));

export interface VisualEvent {
  /** Register index, or -1 for a scheduled beat. */
  r: number;
  s: number;
  /** Local performance.now()/1000 time at which the event should fire. */
  t: number;
  beat?: boolean;
  bar?: number;
}

/**
 * Render-side interpolation + hybrid sync layer.
 *
 * Pull: continuous envelopes (bands, registers, chroma, flatness, RMS) are
 * interpolated toward the latest 47-Hz analysis frame.
 * Push: discrete onset events arrive through a local timestamped queue, and
 * the upcoming beat grid is extrapolated from the engine phase and scheduled
 * slightly ahead of time ("hook the beat before it sounds").
 *
 * The choreographer reads this state; no dance logic lives here.
 */
export class DisplayState {
  linkStatus: LinkStatus = 'connecting';
  hello: HelloMessage | null = null;
  framesReceived = 0;
  lastFrameAt = -1e9;

  playing = false;
  /** 0..1 activity envelope (1 while music is alive). */
  level = 0;
  /** Smoothed programme loudness (RMS-derived 0..1). */
  rms = 0;
  onset = 0;
  flux = 0;
  beat = 0;
  beatPhase = 0;
  beatIndex = 0;
  barPhase = 0;
  bpm = 0;
  tempoConfidence = 0;
  chord = '—';
  chordConfidence = 0;
  chordPulse = 0;
  key = '—';
  keyConfidence = 0;
  stereo = 0;
  width = 0;
  flatness = 0.25;
  bass = 0;
  mid = 0;
  high = 0;
  centroid = 0.3;
  movement = 1;
  movementPulse = 0;
  novelty = 0;
  lastMovementAt = -1e9;
  deep: DeepInfo | null = null;

  /** Drive envelopes for scene effects. */
  beatPulse = 0;
  barPulse = 0;
  downbeatPulse = 0;
  scalePulse = 0;
  kickPulse = 0;
  strobe = 0;
  glint = 0;
  eventPulse = 0;

  readonly bands = new Float32Array(BAND_COUNT);
  readonly peaks = new Float32Array(BAND_COUNT);
  readonly pans = new Float32Array(BAND_COUNT);
  /** Per-register energies (drums, bass, …) in ROLE_IDS order. */
  readonly roles = new Float32Array(ROLE_COUNT);
  readonly roleHits = new Float32Array(ROLE_COUNT);
  readonly chroma = new Float32Array(12);

  /** Pending push events (onsets and scheduled beats). */
  private readonly queue: VisualEvent[] = [];
  recentEvents: VisualEvent[] = [];

  idle = 1;
  elapsed = 0;

  private readonly frameBands = new Float32Array(BAND_COUNT);
  private readonly framePeaks = new Float32Array(BAND_COUNT);
  private readonly framePans = new Float32Array(BAND_COUNT);
  private readonly frameRoles = new Float32Array(ROLE_COUNT);
  private readonly frameHits = new Float32Array(ROLE_COUNT);
  private readonly frameChroma = new Float32Array(12);
  private hasFrame = false;
  private frameRms = 0;
  private frameFlatness = 0.25;
  private frameLow = 0;
  private frameMid = 0;
  private frameHigh = 0;
  private centroidTarget = 0.3;

  // Beat-grid extrapolation ("scheduled ahead").
  private nextBeatAt = 0;
  private nextBeatBar = 0;
  private lastBeatFiredAt = -1e9;
  private lastBpm = 0;
  private beatLocked = false;
  private lastBeatStrength = 0;

  onHello(hello: HelloMessage): void {
    this.hello = hello;
  }

  onFrame(frame: ScoreFrame): void {
    this.framesReceived++;
    const nowMs = performance.now();
    this.lastFrameAt = nowMs;
    this.hasFrame = true;
    for (let i = 0; i < BAND_COUNT; i++) {
      this.frameBands[i] = frame.bands[i];
      this.framePeaks[i] = frame.peaks[i];
      this.framePans[i] = frame.pans[i] ?? 0;
    }
    for (let i = 0; i < ROLE_COUNT; i++) {
      this.frameRoles[i] = frame.roles[i] ?? 0;
      this.frameHits[i] = frame.hits[i] ?? 0;
    }
    for (let i = 0; i < 12; i++)
      this.frameChroma[i] = frame.chroma[i] ?? 0;

    this.playing = frame.playing;
    this.beatPhase = frame.beatPhase;
    this.beatIndex = frame.beatIndex ?? 0;
    this.barPhase = frame.barPhase ?? 0;
    this.bpm = frame.bpm;
    this.tempoConfidence = frame.tempoConfidence;
    this.chord = frame.chord;
    this.chordConfidence = frame.chordConfidence;
    this.chordPulse = Math.max(frame.chordPulse, this.chordPulse);
    this.key = frame.key;
    this.keyConfidence = frame.keyConfidence;
    this.stereo = frame.stereo;
    this.width = frame.width;
    this.novelty = frame.novelty;
    this.flatness = frame.flatness ?? this.flatness;
    this.frameRms = frame.level;
    this.frameFlatness = frame.flatness ?? this.frameFlatness;
    this.frameLow = frame.bass ?? 0;
    this.frameMid = frame.mid ?? 0;
    this.frameHigh = frame.high ?? 0;
    this.centroidTarget = frame.centroid ?? 0.3;
    this.deep = frame.deep ?? null;
    if (frame.movement !== this.movement) {
      this.movement = frame.movement;
      this.movementPulse = 1;
      this.lastMovementAt = nowMs;
    }

    const nowSec = nowMs / 1000;
    const events: OnsetEvent[] = frame.events ?? [];
    for (const ev of events) {
      if (ev.beat)
        continue; // beats are scheduled locally from the grid below
      const t = nowSec - Math.min(ev.age, 45) / 1000 + 0.010;
      this.enqueue({r: ev.r, s: clamp(ev.s), t});
      if (ev.r === 0)
        this.kickPulse = Math.max(this.kickPulse, 0.65 * clamp(ev.s));
      if (ev.r === 7)
        this.glint = Math.max(this.glint, 0.8 * clamp(ev.s));
      if (ev.r === 1)
        this.scalePulse = Math.max(this.scalePulse, 0.5 * clamp(ev.s));
    }

    // --- beat grid extrapolation -----------------------------------------
    const usable = frame.playing && frame.bpm > 0 && frame.tempoConfidence > 0.16;
    if (usable) {
      const periodMs = 60000 / frame.bpm;
      const nowS = nowMs / 1000;
      const anticipation = 0.024;
      const phase = ((frame.beatPhase % 1) + 1) % 1;
      let remainingMs = (1 - phase) * periodMs;
      if (phase < 0.001)
        remainingMs = periodMs;
      const due = nowS + remainingMs / 1000 - anticipation;
      const tempoJump = Math.abs(frame.bpm - this.lastBpm) > 0.8;
      if (!this.beatLocked || tempoJump) {
        this.nextBeatAt = due;
        const barAfter = phase > 0.02 && phase < 0.75
          ? (frame.beatIndex + 1) % 4
          : frame.beatIndex;
        this.nextBeatBar = barAfter;
      } else {
        const diff = due - this.nextBeatAt;
        if (diff < -0.5 * (periodMs / 1000)) {
          // keep the later prediction; it belongs to the next beat
        } else {
          this.nextBeatAt += diff * 0.25;
        }
        if (phase > 0.02 && phase < 0.3 && nowS - this.lastBeatFiredAt > 0.15 * periodMs / 1000)
          this.nextBeatBar = frame.beatIndex;
      }
      this.lastBpm = frame.bpm;
      this.beatLocked = true;
      this.lastBeatStrength = clamp(frame.tempoConfidence);
    } else {
      this.beatLocked = false;
      this.nextBeatAt = 0;
    }

    if (this.recentEvents.length > 64)
      this.recentEvents.splice(0, this.recentEvents.length - 64);
  }

  private enqueue(ev: VisualEvent): void {
    let i = this.queue.length;
    while (i > 0 && this.queue[i - 1].t > ev.t) {
      this.queue[i] = this.queue[i - 1];
      i--;
    }
    this.queue[i] = ev;
    this.recentEvents.push(ev);
  }

  /** Push events that are due (now or within the anticipation window). */
  drainEvents(nowSec: number, anticipation = 0.024): VisualEvent[] {
    const due: VisualEvent[] = [];
    while (this.queue.length > 0 && this.queue[0].t <= nowSec + anticipation) {
      const ev = this.queue.shift()!;
      if (nowSec - ev.t < 0.35)
        due.push(ev);
    }
    return due;
  }

  setLinkStatus(status: LinkStatus): void {
    this.linkStatus = status;
    if (status === 'offline') {
      this.hasFrame = false;
      this.playing = false;
      this.beatLocked = false;
    }
  }

  get online(): boolean {
    return this.linkStatus === 'online';
  }

  /** True while the beat grid is locked and music is playing. */
  get beatGridLive(): boolean {
    return this.beatLocked && this.playing && this.hasFrame && this.bpm > 0;
  }

  /** Advance all smooth envelopes and the beat scheduler. */
  update(dt: number): void {
    const step = Math.min(0.1, Math.max(0.001, dt));
    this.elapsed += step;
    const nowMs = performance.now();
    const nowSec = nowMs / 1000;

    const stale = nowMs - this.lastFrameAt > 550;
    if (stale) {
      this.hasFrame = false;
      this.playing = false;
      this.beatLocked = false;
    }

    const activeTarget = this.playing && this.hasFrame ? 1 : 0;
    this.idle = approach(this.idle, activeTarget ? 0 : 1, activeTarget ? 5 : 0.9, step);
    this.level = approach(this.level, this.hasFrame ? activeTarget : 0, 4, step);
    this.rms = approach(this.rms, this.hasFrame ? this.frameRms : 0, 5, step);
    this.flatness = approach(this.flatness, this.hasFrame ? this.frameFlatness : 0.25, 2.5, step);
    this.bass = approach(this.bass, this.hasFrame ? this.frameLow : 0, 4, step);
    this.mid = approach(this.mid, this.hasFrame ? this.frameMid : 0, 4, step);
    this.high = approach(this.high, this.hasFrame ? this.frameHigh : 0, 4, step);
    this.centroid = approach(this.centroid, this.hasFrame ? this.centroidTarget : 0.3, 3, step);

    for (let i = 0; i < BAND_COUNT; i++) {
      const target = this.hasFrame ? this.frameBands[i] : 0;
      const cur = this.bands[i];
      this.bands[i] = approach(cur, target, target > cur ? 24 : 6.5, step);
      const peakTarget = this.hasFrame ? this.framePeaks[i] : 0;
      this.peaks[i] = Math.max(peakTarget, this.peaks[i] - step * 0.3, this.bands[i]);
      const panTarget = this.hasFrame ? this.framePans[i] : 0;
      this.pans[i] = approach(this.pans[i], panTarget, 3.5, step);
    }

    for (let i = 0; i < ROLE_COUNT; i++) {
      const target = this.hasFrame ? this.frameRoles[i] : 0;
      const cur = this.roles[i];
      this.roles[i] = approach(cur, target, target > cur ? 14 : 4.6, step);
      const engineHit = this.hasFrame ? this.frameHits[i] : 0;
      this.roleHits[i] = Math.max(engineHit, this.roleHits[i] * Math.exp(-step * 4.8));
    }

    for (let i = 0; i < 12; i++) {
      const target = this.hasFrame ? this.frameChroma[i] : 0;
      const cur = this.chroma[i];
      this.chroma[i] = approach(cur, target, target > cur ? 9 : 3.5, step);
    }

    // --- scheduled beats ("hook the beat before it sounds") ---------------
    if (this.beatGridLive && this.nextBeatAt > 0) {
      if (nowSec >= this.nextBeatAt && nowSec - this.lastBeatFiredAt > 0.16) {
        const bar = this.nextBeatBar % 4;
        const strength = clamp(0.55 + 0.45 * this.lastBeatStrength);
        const accent = bar === 0 ? 1 : 0.72;
        this.beatPulse = Math.max(this.beatPulse, accent * strength);
        this.kickPulse = Math.max(this.kickPulse, 0.85 * accent * strength);
        this.scalePulse = Math.max(this.scalePulse, (bar === 0 ? 1 : 0.55) * strength);
        this.strobe = Math.min(0.13, this.strobe + (bar === 0 ? 0.060 : 0.032) * strength * (0.7 + 0.3 * this.rms));
        if (bar === 0) {
          this.barPulse = 1;
          this.downbeatPulse = 1;
        }
        this.enqueue({r: -1, s: accent * strength, t: this.nextBeatAt, beat: true, bar});
        this.lastBeatFiredAt = nowSec;
        const period = 60 / Math.max(40, this.bpm);
        let next = this.nextBeatAt + period;
        while (next < nowSec + 0.03)
          next += period;
        this.nextBeatAt = next;
        this.nextBeatBar = (bar + 1) % 4;
      }
    }

    // --- decay envelopes ---------------------------------------------------
    this.beatPulse *= Math.exp(-step * 6.5);
    this.kickPulse *= Math.exp(-step * 7.5);
    this.scalePulse *= Math.exp(-step * 3.2);
    this.strobe *= Math.exp(-step * 11.0);
    this.glint *= Math.exp(-step * 5.5);
    this.barPulse *= Math.exp(-step * 2.0);
    this.downbeatPulse *= Math.exp(-step * 2.4);
    this.eventPulse *= Math.exp(-step * 4.0);
    this.onset = Math.max(this.kickPulse, this.onset * Math.exp(-step * 3.6));
    this.chordPulse *= Math.exp(-step * 3.2);
    this.movementPulse *= Math.exp(-step * 1.1);
    if (this.linkStatus !== 'online') {
      this.beatPulse *= Math.exp(-step * 3);
      this.tempoConfidence = approach(this.tempoConfidence, 0, 3, step);
    }

    // --- continuous dance phase from the local grid ------------------------
    if (this.beatGridLive) {
      const period = 60 / Math.max(40, this.bpm);
      let ph = (nowSec - (this.nextBeatAt - period)) / period;
      ph -= Math.floor(ph);
      this.beatPhase = ph;
      this.beatIndex = (((this.nextBeatBar - 1) % 4) + 4) % 4;
      this.barPhase = (this.beatIndex + ph) / 4;
    }
  }

  roleIndex(id: (typeof ROLE_IDS)[number]): number {
    return ROLE_IDS.indexOf(id);
  }
}
