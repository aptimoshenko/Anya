import {makeHello, type ScoreFrame} from '../core/protocol';
import type {FrameSource, LinkStatus, SourceHandlers} from '../core/source';
import {TabCapture} from './capture';

/** Web transport: tab capture → AudioWorklet → analysis Worker → frames. */
export class WorkerSource implements FrameSource {
  status: LinkStatus = 'connecting';
  private worker: Worker | null = null;
  private capture: TabCapture | null = null;
  private handlers: SourceHandlers | null = null;
  private idleTimer: number | null = null;

  start(handlers: SourceHandlers): void {
    this.handlers = handlers;
    this.setStatus('connecting');
  }

  /** Requires a user gesture (the overlay button). */
  async begin(): Promise<void> {
    const worker = new Worker(new URL('./worker.ts', import.meta.url), {type: 'module'});
    this.worker = worker;
    worker.onmessage = ev => {
      const msg = ev.data;
      if (msg?.type === 'frame') {
        if (this.status !== 'online') {
          this.setStatus('online');
          this.handlers?.onHello(makeHello('захват вкладки', 'web'));
        }
        this.handlers?.onFrame(msg.frame as ScoreFrame);
      }
    };
    const capture = new TabCapture();
    this.capture = capture;
    await capture.start(samples => {
      if (samples.length === 0) {
        worker.postMessage({type: 'idle'});
        return;
      }
      worker.postMessage({type: 'pcm', samples}, [samples.buffer]);
    });
    this.idleTimer = window.setInterval(() => worker.postMessage({type: 'idle'}), 100);
  }

  stop(): void {
    if (this.idleTimer !== null)
      window.clearInterval(this.idleTimer);
    this.idleTimer = null;
    this.capture?.stop();
    this.capture = null;
    this.worker?.terminate();
    this.worker = null;
    this.setStatus('offline');
  }

  private setStatus(status: LinkStatus): void {
    if (this.status === status)
      return;
    this.status = status;
    this.handlers?.onStatus(status);
  }
}
