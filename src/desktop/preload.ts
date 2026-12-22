import {contextBridge, ipcRenderer} from 'electron';

/** Minimal, receive-only bridge: analysis frames flow main → renderer. */
contextBridge.exposeInMainWorld('anya', {
  onHello: (cb: (hello: unknown) => void) => {
    ipcRenderer.on('anya:hello', (_e, hello) => cb(hello));
  },
  onFrame: (cb: (frame: unknown) => void) => {
    ipcRenderer.on('anya:frame', (_e, frame) => cb(frame));
  },
  onStatus: (cb: (status: unknown) => void) => {
    ipcRenderer.on('anya:status', (_e, status) => cb(status));
  },
  bootInfo: () => ipcRenderer.invoke('anya:boot-info'),
});
