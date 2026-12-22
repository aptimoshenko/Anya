import {Analyzer} from '../core/dsp/analyzer';
import type {ScoreFrame} from '../core/protocol';

/**
 * Web-line analysis worker: the same streaming DSP as the desktop main
 * process, fed by PCM chunks from the tab-capture AudioWorklet.
 */
const analyzer = new Analyzer({
  onFrame: (frame: ScoreFrame) => {
    (self as unknown as Worker).postMessage({type: 'frame', frame});
  },
});

let clock = 0;
self.onmessage = (ev: MessageEvent) => {
  const msg = ev.data;
  if (msg?.type === 'pcm') {
    const mono = msg.samples as Float32Array;
    clock += (mono.length / 48000) * 1000;
    analyzer.pushStereo(mono, mono, clock);
  } else if (msg?.type === 'idle') {
    analyzer.idleTick(performance.now());
  }
};
