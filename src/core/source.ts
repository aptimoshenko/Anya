import type {HelloMessage, ScoreFrame} from './protocol';

export type LinkStatus = 'connecting' | 'online' | 'offline';

export interface SourceHandlers {
  onHello: (hello: HelloMessage) => void;
  onFrame: (frame: ScoreFrame) => void;
  onStatus: (status: LinkStatus) => void;
}

/**
 * Transport-agnostic feed of analysis frames into DisplayState.
 * Desktop implements it over Electron IPC, the web line over a Worker,
 * and the dev tooling over WebSocket — the scene never knows the difference.
 */
export interface FrameSource {
  readonly status: LinkStatus;
  start(handlers: SourceHandlers): void;
  stop(): void;
}
