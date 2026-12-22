import {app, BrowserWindow, ipcMain} from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import {Worker} from 'node:worker_threads';
import {Analyzer, HOP_MS} from '../core/dsp/analyzer';
import {makeDemoSong} from '../core/dsp/demo-song';
import {PipeWireCapture} from './capture';
import {makeHello, roundFrame, SAMPLE_RATE, type ScoreFrame} from '../core/protocol';

/**
 * Anya desktop shell. The analysis engine lives directly in the main
 * process: PipeWire monitor → Analyzer → IPC → renderer window.
 * No localhost server, no child engine, no audio round-trip.
 */

interface Args {
  synth: boolean;
  target?: string;
  screenshot?: string;
  screenshotDelay: number;
  width: number;
  height: number;
  windowed: boolean;
  software: boolean;
  raw: boolean;
  model?: string;
  devUrl?: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    synth: false,
    screenshotDelay: 6500,
    width: 1600,
    height: 900,
    windowed: false,
    software: false,
    raw: false,
  };
  for (const a of argv) {
    if (a === '--synth')
      args.synth = true;
    else if (a.startsWith('--target='))
      args.target = a.slice('--target='.length);
    else if (a.startsWith('--screenshot='))
      args.screenshot = a.slice('--screenshot='.length);
    else if (a.startsWith('--screenshot-delay='))
      args.screenshotDelay = Number(a.split('=')[1]) || 6500;
    else if (a.startsWith('--size=')) {
      const m = /^(\d+)x(\d+)$/.exec(a.slice('--size='.length));
      if (m) {
        args.width = Number(m[1]);
        args.height = Number(m[2]);
      }
    } else if (a === '--windowed')
      args.windowed = true;
    else if (a === '--software')
      args.software = true;
    else if (a === '--raw')
      args.raw = true;
    else if (a.startsWith('--model='))
      args.model = a.slice('--model='.length);
    else if (a.startsWith('--dev-url='))
      args.devUrl = a.slice('--dev-url='.length);
  }
  return args;
}

const args = parseArgs(process.argv.slice(1));

if (args.software) {
  app.commandLine.appendSwitch('use-angle', 'swiftshader');
  app.commandLine.appendSwitch('enable-unsafe-swiftshader');
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  app.commandLine.appendSwitch('enable-webgl');
}

let mainWindow: BrowserWindow | null = null;
let capture: PipeWireCapture | null = null;
let ticker: NodeJS.Timeout | null = null;
let demoTimer: NodeJS.Timeout | null = null;
let deepWorker: Worker | null = null;
let deepBusy = false;
let deepSeq = 0;
let lastDeepAt = 0;
let deepTimer: NodeJS.Timeout | null = null;
let lastSource = '';

const log = (message: string): void => console.log(`[anya] ${message}`);

const send = (channel: string, payload: unknown): void => {
  if (mainWindow && !mainWindow.isDestroyed())
    mainWindow.webContents.send(channel, payload);
};

const analyzer = new Analyzer({
  onFrame: (frame: ScoreFrame) => send('anya:frame', roundFrame(frame)),
});

function startDeepWorker(): void {
  const candidates = [
    path.join(__dirname, 'deep-worker.mjs'),
    path.resolve(process.cwd(), 'dist/deep-worker.mjs'),
  ];
  const workerPath = candidates.find(p => fs.existsSync(p));
  if (!workerPath) {
    log('глубокий MIR-воркер не найден — работаю на потоковом DSP');
    return;
  }
  try {
    deepWorker = new Worker(workerPath);
    deepWorker.on('message', (msg: any) => {
      deepBusy = false;
      if (!msg || typeof msg !== 'object')
        return;
      if (msg.error)
        console.error('[deep]', msg.error);
      analyzer.applyDeep({
        key: msg.key ?? '—',
        keyStrength: Number(msg.keyStrength) || 0,
        bpm: Number(msg.bpm) || 0,
        bpmConfidence: Number(msg.bpmConfidence) || 0,
        essBpm: Number(msg.essBpm) || 0,
        danceability: Number(msg.danceability) || 0,
        onsetRate: Number(msg.onsetRate) || 0,
        engine: msg.engine ?? 'none',
        audioMs: Number(msg.audioMs) || 0,
      });
    });
    deepWorker.on('error', err => {
      deepBusy = false;
      deepWorker = null;
      console.error('[deep] worker error:', err.message);
    });
    deepWorker.on('exit', () => { deepWorker = null; deepBusy = false; });
    deepWorker.unref();
    deepTimer = setInterval(() => {
      if (!deepWorker || deepBusy)
        return;
      const now = performance.now();
      if (now - lastDeepAt < 1700 || !analyzer.hasAudio() || !analyzer.isActive())
        return;
      const samples = analyzer.getRecentMono(8);
      let peak = 0;
      for (let i = 0; i < samples.length; i += 3)
        peak = Math.max(peak, Math.abs(samples[i]));
      if (peak < 1e-5)
        return;
      const scale = 0.9 / peak;
      for (let i = 0; i < samples.length; i++)
        samples[i] *= scale;
      lastDeepAt = now;
      deepBusy = true;
      deepWorker.postMessage({id: ++deepSeq, audioMs: analyzer.audioMs, samples}, [samples.buffer as ArrayBuffer]);
    }, 500);
    deepTimer.unref?.();
    log(`глубокий анализ: Essentia.js + @audio/beat`);
  } catch (error) {
    deepWorker = null;
    log(`не удалось запустить глубокий анализ: ${(error as Error).message}`);
  }
}

function startSynth(): void {
  const song = makeDemoSong();
  const totalFrames = song.left.length;
  let position = 0;
  const t0 = performance.now();
  demoTimer = setInterval(() => {
    const now = performance.now();
    const target = Math.floor(((now - t0) / 1000) * SAMPLE_RATE);
    let budget = target - position;
    if (budget <= 0)
      return;
    while (budget > 0) {
      const room = totalFrames - position;
      const n = Math.min(budget, room, 960);
      if (n <= 0) {
        position = 0;
        budget = Math.min(budget, 960);
        continue;
      }
      analyzer.pushStereo(
        song.left.subarray(position, position + n),
        song.right.subarray(position, position + n),
        now,
      );
      position += n;
      budget -= n;
      if (position >= totalFrames)
        position = 0;
    }
  }, 10);
  send('anya:hello', makeHello('демо-песня', 'synth'));
  log(`режим synth: демо-песня, ${song.seconds.toFixed(1)} с`);
}

function startCapture(): void {
  capture = new PipeWireCapture({
    onAudio: (interleaved, frames, nowMs) => {
      analyzer.pushInterleaved(interleaved, frames, nowMs);
    },
    onStatus: (status, source, error) => {
      send('anya:status', {status, source, error});
      if (status === 'capturing') {
        const label = `PipeWire monitor: ${source}`;
        if (label !== lastSource) {
          lastSource = label;
          send('anya:hello', makeHello(label, 'anya'));
          log(`захват monitor-выхода: ${source}`);
        }
      } else if (status === 'error') {
        log(`ошибка захвата: ${error ?? 'неизвестно'}; жду доступный выход`);
      }
    },
  }, args.target);
  capture.start();
  ticker = setInterval(() => analyzer.idleTick(performance.now()), HOP_MS);
  send('anya:hello', makeHello('PipeWire: поиск выхода…', 'anya'));
  log(`режим capture${args.target ? ` (target=${args.target})` : ' (выход по умолчанию)'}`);
}

async function createWindow(): Promise<void> {
  const fullscreen = !args.windowed && !args.screenshot;
  mainWindow = new BrowserWindow({
    width: args.width,
    height: args.height,
    fullscreen,
    frame: !fullscreen,
    show: false,
    backgroundColor: '#010102',
    title: 'Anya',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });
  mainWindow.removeMenu();
  mainWindow.setMenuBarVisibility(false);
  mainWindow.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  if (args.screenshot) {
    mainWindow.webContents.on('console-message', (_e, level, message) => {
      console.log(`[renderer:${level}] ${message}`);
    });
  }

  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown')
      return;
    if (input.key === 'Escape' && !args.screenshot) {
      event.preventDefault();
      app.quit();
    } else if (input.key === 'F11' && !args.screenshot && mainWindow) {
      event.preventDefault();
      mainWindow.setFullScreen(!mainWindow.isFullScreen());
    }
  });

  if (args.devUrl) {
    const pageName = process.argv.includes('--web') ? 'index.html' : 'desktop.html';
    await mainWindow.loadURL(`${args.devUrl}/${pageName}`);
  } else {
    const page = path.join(__dirname, 'web', 'desktop.html');
    const query: Record<string, string> = {};
    if (args.raw)
      query.raw = '1';
    if (args.model)
      query.model = args.model;
    await mainWindow.loadFile(page, {query});
  }

  mainWindow.once('ready-to-show', () => {
    if (!mainWindow)
      return;
    if (fullscreen)
      mainWindow.setFullScreen(true);
    if (!args.screenshot)
      mainWindow.show();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    app.quit();
  });
}

function shutdown(): void {
  if (ticker)
    clearInterval(ticker);
  if (demoTimer)
    clearInterval(demoTimer);
  if (deepTimer)
    clearInterval(deepTimer);
  deepWorker?.terminate().catch(() => {});
  deepWorker = null;
  capture?.stop();
}

app.whenReady().then(async () => {
  ipcMain.handle('anya:boot-info', () => ({
    mode: args.synth ? 'synth' : 'capture',
    version: app.getVersion(),
  }));
  await createWindow();
  startDeepWorker();
  if (args.synth)
    startSynth();
  else
    startCapture();

  if (args.screenshot) {
    const outPath = path.resolve(args.screenshot);
    const delay = Math.max(500, args.screenshotDelay);
    setTimeout(async () => {
      try {
        if (!mainWindow)
          throw new Error('window is gone');
        const image = await mainWindow.webContents.capturePage();
        fs.mkdirSync(path.dirname(outPath), {recursive: true});
        fs.writeFileSync(outPath, image.toPNG());
        log(`screenshot saved: ${outPath}`);
        app.exit(0);
      } catch (error) {
        console.error('[anya] screenshot failed:', error);
        app.exit(1);
      }
    }, delay);
    setTimeout(() => {
      console.error('[anya] screenshot timeout');
      app.exit(2);
    }, delay + 20000).unref();
  }
}).catch(error => {
  console.error('[anya] startup failed:', error);
  app.exit(1);
});

app.on('before-quit', shutdown);
app.on('window-all-closed', () => app.quit());
