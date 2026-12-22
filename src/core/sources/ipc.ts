import {BAND_COUNT, ROLE_COUNT, type HelloMessage, type ScoreFrame} from '../protocol';
import type {FrameSource, LinkStatus, SourceHandlers} from '../source';

interface AnyaBridge {
  onHello: (cb: (hello: unknown) => void) => void;
  onFrame: (cb: (frame: unknown) => void) => void;
  onStatus: (cb: (status: unknown) => void) => void;
  bootInfo: () => Promise<{mode: string; version: string}>;
}

declare global {
  interface Window {
    anya?: AnyaBridge;
  }
}

/** Desktop transport: Electron IPC from the main-process analyzer. */
export class IpcSource implements FrameSource {
  status: LinkStatus = 'connecting';
  private handlers: SourceHandlers | null = null;

  static available(): boolean {
    return typeof window !== 'undefined' && !!window.anya;
  }

  start(handlers: SourceHandlers): void {
    this.handlers = handlers;
    const bridge = window.anya;
    if (!bridge) {
      this.setStatus('offline');
      return;
    }
    bridge.onHello(hello => {
      const h = hello as HelloMessage;
      if (h?.bandCount === BAND_COUNT)
        handlers.onHello(h);
    });
    bridge.onFrame(frame => {
      const f = frame as ScoreFrame;
      if (Array.isArray(f?.bands) && f.bands.length === BAND_COUNT && Array.isArray(f.roles) && f.roles.length === ROLE_COUNT) {
        if (this.status !== 'online')
          this.setStatus('online');
        handlers.onFrame(f);
      }
    });
    bridge.onStatus(status => {
      const s = status as {status?: string};
      if (s?.status === 'error' && this.status !== 'online')
        this.setStatus('connecting');
    });
    this.setStatus('online');
  }

  stop(): void {
    this.handlers = null;
    this.setStatus('offline');
  }

  private setStatus(status: LinkStatus): void {
    if (this.status === status)
      return;
    this.status = status;
    this.handlers?.onStatus(status);
  }
}
