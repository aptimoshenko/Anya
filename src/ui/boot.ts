import {DisplayState} from '../core/state';
import type {FrameSource} from '../core/source';
import {IpcSource} from '../core/sources/ipc';
import {WsSource} from '../core/sources/ws';
import {StageApp} from '../core/scene/app';
import {Hud} from './hud';

export interface BootResult {
  state: DisplayState;
  app: StageApp;
  source: FrameSource;
}

/**
 * Shared renderer bootstrap: pick the transport (Electron IPC in the desktop
 * window, WebSocket when served by the dev engine), run the state loop, the
 * stage and the HUD. Tab toggles raw 3D / ASCII, H toggles the HUD.
 */
export function boot(sourceOverride?: FrameSource): BootResult {
  const canvas = document.createElement('canvas');
  canvas.className = 'stage';
  document.body.appendChild(canvas);

  const state = new DisplayState();
  const source: FrameSource = sourceOverride
    ?? (IpcSource.available() ? new IpcSource() : new WsSource());
  source.start({
    onHello: h => state.onHello(h),
    onFrame: f => state.onFrame(f),
    onStatus: s => state.setLinkStatus(s),
  });

  const app = new StageApp(canvas);
  const hud = new Hud();
  const resize = (): void => app.resize(window.innerWidth, window.innerHeight);
  window.addEventListener('resize', resize);
  resize();

  let last = performance.now();
  const loop = (now: number): void => {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    state.update(dt);
    app.frame(dt, state);
    hud.update(state);
    requestAnimationFrame(loop);
  };

  void app.init().then(() => requestAnimationFrame(loop));

  return {state, app, source};
}
