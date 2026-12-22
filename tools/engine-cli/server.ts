import {WebSocketServer, WebSocket} from 'ws';
import {
  ENGINE_WS_PORT,
  makeHello,
  roundFrame,
  type HelloMessage,
  type ScoreFrame,
  type ServerMessage,
} from '../../src/core/protocol';

export interface EngineServerOptions {
  wsPort?: number;
  hello: HelloMessage;
}

/** Loopback-only WebSocket fan-out of score frames to the browser stage. */
export class EngineServer {
  private readonly wsPort: number;
  private hello: HelloMessage;
  private wss: WebSocketServer | null = null;
  private readonly wsClients = new Set<WebSocket>();

  constructor(options: EngineServerOptions) {
    this.wsPort = options.wsPort ?? ENGINE_WS_PORT;
    this.hello = options.hello;
  }

  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: '127.0.0.1',
        port: this.wsPort,
        perMessageDeflate: false,
        clientTracking: false,
      });
      let settled = false;
      wss.once('listening', () => {
        settled = true;
        this.wss = wss;
        resolve();
      });
      wss.once('error', err => {
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          console.error('[server] websocket error:', err.message);
        }
      });
      wss.on('connection', ws => {
        this.wsClients.add(ws);
        this.sendSafe(ws, JSON.stringify(this.hello));
        ws.on('close', () => this.wsClients.delete(ws));
        ws.on('error', () => {
          this.wsClients.delete(ws);
          try { ws.terminate(); } catch { /* ignore */ }
        });
        ws.on('message', () => {});
      });
    });
  }

  setHello(hello: HelloMessage): void {
    this.hello = hello;
    const payload = JSON.stringify(hello);
    for (const ws of this.wsClients)
      this.sendSafe(ws, payload);
  }

  broadcast(frame: ScoreFrame): void {
    const payload = JSON.stringify({type: 'frame', frame: roundFrame(frame)} satisfies ServerMessage);
    for (const ws of this.wsClients) {
      if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount < 256 * 1024)
        this.sendSafe(ws, payload);
    }
  }

  get clientCount(): number {
    return this.wsClients.size;
  }

  get port(): number {
    const addr = this.wss?.address();
    return typeof addr === 'object' && addr ? addr.port : this.wsPort;
  }

  private sendSafe(ws: WebSocket, payload: string): void {
    try {
      ws.send(payload);
    } catch {
      this.wsClients.delete(ws);
    }
  }

  async stop(): Promise<void> {
    for (const ws of this.wsClients) {
      try { ws.terminate(); } catch { /* ignore */ }
    }
    this.wsClients.clear();
    await new Promise<void>(resolve => {
      if (!this.wss) return resolve();
      this.wss.close(() => resolve());
    });
    this.wss = null;
  }
}

export function makeEngineHello(source: string): HelloMessage {
  return makeHello(source, 'anya');
}
