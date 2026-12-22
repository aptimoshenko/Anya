import {
  BAND_COUNT,
  ENGINE_WS_PORT,
  ROLE_COUNT,
  isFrameMessage,
  type HelloMessage,
  type ScoreFrame,
} from '../protocol';
import type {FrameSource, SourceHandlers} from '../source';

export type LinkStatus = 'connecting' | 'online' | 'offline';

export function resolveWsUrl(): string {
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get('ws');
  if (fromQuery)
    return fromQuery;
  const fromEnv = (import.meta as unknown as {env?: Record<string, string>}).env?.VITE_WS_URL;
  if (fromEnv)
    return fromEnv;
  const port = params.get('wsPort') ?? ENGINE_WS_PORT;
  return `ws://127.0.0.1:${port}`;
}

/**
 * Resilient loopback WebSocket client for the engine's score stream.
 * Reconnects automatically with a small backoff and never blocks rendering.
 */
export class ScoreClient {
  private ws: WebSocket | null = null;
  private url: string;
  private closed = false;
  private retryTimer: number | null = null;
  private retryDelay = 500;
  private readonly onHello: (hello: HelloMessage) => void;
  private readonly onFrame: (frame: ScoreFrame) => void;
  private readonly onStatus: (status: LinkStatus) => void;
  status: LinkStatus = 'connecting';

  constructor(
    handlers: {
      onHello: (hello: HelloMessage) => void;
      onFrame: (frame: ScoreFrame) => void;
      onStatus: (status: LinkStatus) => void;
    },
    url = resolveWsUrl(),
  ) {
    this.url = url;
    this.onHello = handlers.onHello;
    this.onFrame = handlers.onFrame;
    this.onStatus = handlers.onStatus;
  }

  connect(): void {
    if (this.closed)
      return;
    this.setStatus('connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws)
        return;
      this.retryDelay = 500;
      this.setStatus('online');
    };
    ws.onmessage = ev => {
      if (this.ws !== ws || typeof ev.data !== 'string')
        return;
      let msg: unknown;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object')
        return;
      const m = msg as {type?: string};
      if (m.type === 'hello') {
        const hello = msg as HelloMessage;
        if (hello.roleIds?.length === ROLE_COUNT && hello.bandCount === BAND_COUNT)
          this.onHello(hello);
      } else if (isFrameMessage(msg)) {
        const f = msg.frame;
        if (Array.isArray(f.bands) && f.bands.length === BAND_COUNT && Array.isArray(f.roles) && f.roles.length === ROLE_COUNT)
          this.onFrame(f);
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws)
        return;
      this.ws = null;
      this.setStatus('offline');
      this.scheduleRetry();
    };
    ws.onerror = () => {
      try { ws.close(); } catch { /* ignore */ }
    };
  }

  close(): void {
    this.closed = true;
    if (this.retryTimer !== null)
      window.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    try { this.ws?.close(); } catch { /* ignore */ }
    this.ws = null;
  }

  private setStatus(status: LinkStatus): void {
    if (this.status === status)
      return;
    this.status = status;
    this.onStatus(status);
  }

  private scheduleRetry(): void {
    if (this.closed || this.retryTimer !== null)
      return;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, this.retryDelay);
    this.retryDelay = Math.min(2500, this.retryDelay * 1.5);
  }
}

/** FrameSource adapter over the WebSocket client (dev tooling / remote engine). */
export class WsSource implements FrameSource {
  status: LinkStatus = 'connecting';
  private client: ScoreClient | null = null;

  constructor(private readonly url?: string) {}

  start(handlers: SourceHandlers): void {
    this.client = new ScoreClient({
      onHello: handlers.onHello,
      onFrame: handlers.onFrame,
      onStatus: s => {
        this.status = s;
        handlers.onStatus(s);
      },
    }, this.url);
    this.client.connect();
  }

  stop(): void {
    this.client?.close();
    this.client = null;
  }
}
