import type {DisplayState} from '../core/state';
import {ROLE_IDS} from '../core/protocol';

/** Minimal debug overlay: link, tempo, harmony, activity. Toggle with H. */
export class Hud {
  private readonly root: HTMLDivElement;
  private readonly line1: HTMLDivElement;
  private readonly line2: HTMLDivElement;
  private readonly beatDot: HTMLSpanElement;
  private readonly bars: HTMLDivElement;
  private readonly barEls: HTMLDivElement[] = [];
  private visible = true;

  constructor() {
    this.root = document.createElement('div');
    this.root.className = 'hud';
    this.line1 = document.createElement('div');
    this.line2 = document.createElement('div');
    this.beatDot = document.createElement('span');
    this.beatDot.className = 'beat-dot';
    this.bars = document.createElement('div');
    this.bars.className = 'reg-bars';
    for (let i = 0; i < ROLE_IDS.length; i++) {
      const b = document.createElement('div');
      b.className = 'reg-bar';
      b.title = ROLE_IDS[i];
      this.bars.appendChild(b);
      this.barEls.push(b);
    }
    this.line1.appendChild(this.beatDot);
    this.root.append(this.line1, this.line2, this.bars);
    document.body.appendChild(this.root);
    window.addEventListener('keydown', e => {
      if (e.key === 'h' || e.key === 'H') {
        this.visible = !this.visible;
        this.root.style.display = this.visible ? '' : 'none';
      }
    });
  }

  update(state: DisplayState): void {
    if (!this.visible)
      return;
    const link = state.linkStatus;
    const src = state.hello?.source ?? '—';
    this.line1.textContent = ` ${link} · ${src}`;
    this.line2.textContent =
      `${state.bpm > 0 ? state.bpm.toFixed(0) : '—'} BPM · ${state.chord} · ${state.key} · ` +
      `level ${(state.rms * 100).toFixed(0)}% · ${state.playing ? 'play' : 'idle'}`;
    this.beatDot.style.opacity = String(0.15 + 0.85 * state.beatPulse);
    for (let i = 0; i < this.barEls.length; i++)
      this.barEls[i].style.transform = `scaleY(${Math.max(0.03, state.roles[i])})`;
  }
}
