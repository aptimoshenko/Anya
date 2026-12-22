import {Analyzer, HOP_MS} from '../../src/core/dsp/analyzer';
import {PipeWireCapture} from '../../src/desktop/capture';
import {EngineServer, makeEngineHello} from './server';
import {makeDemoSong} from '../../src/core/dsp/demo-song';
import {Worker} from 'node:worker_threads';
import path from 'node:path';
import fs from 'node:fs';
import {
  ENGINE_WS_PORT,
  SAMPLE_RATE,
  makeHello,
  type ScoreFrame,
} from '../../src/core/protocol';

interface CliOptions {
  mode: 'capture' | 'synth';
  target?: string;
  wsPort: number;
  startAt: number;
  verbose: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    mode: 'capture',
    wsPort: Number(process.env.ANYA_WS_PORT ?? ENGINE_WS_PORT),
    startAt: 0,
    verbose: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--mode') {
      const v = argv[++i];
      if (v !== 'capture' && v !== 'synth')
        throw new Error(`Unknown mode: ${v}`);
      opts.mode = v;
    } else if (a === '--target') {
      opts.target = argv[++i];
    } else if (a === '--ws-port') {
      opts.wsPort = Number(argv[++i]);
    } else if (a === '--start-at') {
      opts.startAt = Number(argv[++i]);
    } else if (a === '--verbose' || a === '-v') {
      opts.verbose = true;
    } else if (a === '--help' || a === '-h') {
      opts.help = true;
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

const HELP = `anya audio daemon

Usage: anya-engine [options]

Options:
  --mode capture|synth   Capture the default PipeWire output sink (default)
                         or play the built-in demo song
  --target <id|name>     Capture a specific PipeWire sink instead of the default
  --ws-port <port>       WebSocket port for the browser stage (default ${ENGINE_WS_PORT})
  --start-at <seconds>   Start the demo song at this position (synth mode)
  --verbose, -v          Log analysis state periodically
  --help, -h             Show this help
`;

function main(): void {
  let opts: CliOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[anya] ${(error as Error).message}`);
    process.exit(2);
  }
  if (opts.help) {
    console.log(HELP);
    return;
  }

  let server: EngineServer | null = null;
  let capture: PipeWireCapture | null = null;
  let ticker: NodeJS.Timeout | null = null;
  let demoTimer: NodeJS.Timeout | null = null;
  let deepWorker: Worker | null = null;
  let deepBusy = false;
  let deepSeq = 0;
  let lastDeepAt = 0;
  let deepStartedAt = 0;
  let deepTimer: NodeJS.Timeout | null = null;
  const startedAt = Date.now();
  let frameCount = 0;
  let lastLogWall = 0;
  let lastSource = '';

  const log = (message: string): void => {
    console.log(`[anya] ${message}`);
  };

  const onFrame = (frame: ScoreFrame): void => {
    frameCount++;
    server?.broadcast(frame);
    if (opts.verbose && frame.t - lastLogWall > 4000) {
      lastLogWall = frame.t;
      log(
        `playing=${frame.playing} level=${frame.level.toFixed(2)} chord=${frame.chord}(${frame.chordConfidence.toFixed(2)}) ` +
        `bpm=${frame.bpm.toFixed(0)}(${frame.tempoConfidence.toFixed(2)}) key=${frame.key} move=${frame.movement}`,
      );
    }
  };
  const analyzer = new Analyzer({onFrame});

  const initialSource = opts.mode === 'synth' ? 'демо-песня' : 'PipeWire: поиск выхода…';
  const hello = opts.mode === 'synth' ? makeHello(initialSource, 'synth') : makeEngineHello(initialSource);

  const shutdown = (signal: string): void => {
    log(`получен ${signal}, останавливаюсь`);
    if (ticker)
      clearInterval(ticker);
    if (demoTimer)
      clearInterval(demoTimer);
    if (deepTimer)
      clearInterval(deepTimer);
    deepWorker?.terminate().catch(() => {});
    deepWorker = null;
    capture?.stop();
    const finish = (): void => process.exit(0);
    if (server) {
      Promise.race([
        server.stop(),
        new Promise<void>(r => setTimeout(r, 500)),
      ]).then(finish, finish);
    } else {
      finish();
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('uncaughtException', err => {
    console.error('[anya] uncaught error:', err);
    shutdown('uncaughtException');
  });

  server = new EngineServer({wsPort: opts.wsPort, hello});

  const startDeepWorker = (): void => {
    const candidates: string[] = [];
    try {
      if (typeof __dirname !== 'undefined')
        candidates.push(path.join(__dirname, 'deep-worker.mjs'));
    } catch { /* ESM dev mode */ }
    candidates.push(path.resolve(process.cwd(), 'dist/deep-worker.mjs'));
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
        if (deepBusy && now - deepStartedAt > 12000)
          deepBusy = false;
        if (now - lastDeepAt < 1700 || !analyzer.hasAudio())
          return;
        if (!analyzer.isActive())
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
        deepStartedAt = now;
        deepBusy = true;
        deepWorker.postMessage({id: ++deepSeq, audioMs: analyzer.audioMs, samples}, [samples.buffer as ArrayBuffer]);
      }, 500);
      deepTimer.unref?.();
      log(`глубокий анализ: Essentia.js + @audio/beat (${path.basename(workerPath)})`);
    } catch (error) {
      deepWorker = null;
      log(`не удалось запустить глубокий анализ: ${(error as Error).message}`);
    }
  };

  const startSynth = (): void => {
    const song = makeDemoSong();
    const totalFrames = song.left.length;
    let position = Math.max(0, opts.startAt) * SAMPLE_RATE;
    const t0 = performance.now() - position / SAMPLE_RATE * 1000;

    if (position > 0) {
      const preL = song.left.subarray(0, Math.floor(position));
      const preR = song.right.subarray(0, Math.floor(position));
      const warmChunk = 1024;
      for (let off = 0; off < preL.length; off += warmChunk) {
        const n = Math.min(warmChunk, preL.length - off);
        analyzer.pushStereo(
          preL.subarray(off, off + n),
          preR.subarray(off, off + n),
          t0 + ((off + n) / SAMPLE_RATE) * 1000,
        );
      }
    }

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
        const l = song.left.subarray(position, position + n);
        const r = song.right.subarray(position, position + n);
        analyzer.pushStereo(l, r, now);
        position += n;
        budget -= n;
        if (position >= totalFrames)
          position = 0;
      }
    }, 10);
    log(`режим synth: демо-песня, ${song.seconds.toFixed(1)} с, старт с ${opts.startAt.toFixed(1)} с`);
  };

  const startCapture = (): void => {
    capture = new PipeWireCapture({
      onAudio: (interleaved, frames, nowMs) => {
        analyzer.pushInterleaved(interleaved, frames, nowMs);
      },
      onStatus: (status, source, error) => {
        if (status === 'capturing') {
          const label = `PipeWire monitor: ${source}`;
          if (label !== lastSource) {
            lastSource = label;
            server?.setHello(makeEngineHello(label));
            log(`захват monitor-выхода: ${source}`);
          }
        } else if (status === 'reconnecting') {
          log(`pw-record переподключается: ${error ?? ''}`);
        } else if (status === 'error') {
          log(`ошибка захвата: ${error ?? 'неизвестно'}; жду доступный выход`);
        }
      },
    }, opts.target);
    capture.start();
    ticker = setInterval(() => analyzer.idleTick(performance.now()), HOP_MS);
    log(`режим capture${opts.target ? ` (target=${opts.target})` : ' (выход по умолчанию)'}`);
  };

  server.start().then(() => {
    log(`WS  ws://127.0.0.1:${server!.port}`);
    startDeepWorker();
    if (opts.mode === 'synth')
      startSynth();
    else
      startCapture();
    setInterval(() => {
      if (opts.verbose)
        log(`frames=${frameCount} uptime=${((Date.now() - startedAt) / 1000).toFixed(0)}s clients=${server?.clientCount ?? 0}`);
    }, 10000).unref();
  }).catch((error: Error) => {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EADDRINUSE') {
      console.error('[anya] порт уже занят — похоже, демон уже запущен.');
    } else {
      console.error(`[anya] не удалось запустить сервер: ${error.message}`);
    }
    process.exit(1);
  });
}

main();
