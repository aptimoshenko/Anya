import {spawn, execFileSync, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {SAMPLE_RATE} from '../core/protocol';

export interface SinkInfo {
  id: number;
  name: string;
}

export interface CaptureCallbacks {
  onAudio: (interleaved: Float32Array, frames: number, nowMs: number) => void;
  onStatus?: (status: string, source: string, error?: string) => void;
}

/**
 * Read WirePlumber's default audio sink from `pw-dump`. Only sinks are
 * considered; this class never falls back to a microphone/source.
 */
export function readPipeWireDefaultSink(): SinkInfo | null {
  let raw: string;
  try {
    raw = execFileSync('pw-dump', [], {
      encoding: 'utf8',
      timeout: 4000,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    throw new Error(`pw-dump failed: ${(error as Error).message}`);
  }
  let data: any[];
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('pw-dump returned invalid JSON');
  }

  let sinkName: string | null = null;
  for (const obj of data) {
    if (!Array.isArray(obj?.metadata))
      continue;
    for (const entry of obj.metadata) {
      if (entry?.key === 'default.audio.sink') {
        const value = entry.value;
        if (value && typeof value.name === 'string')
          sinkName = value.name;
        else if (typeof value === 'string') {
          try {
            sinkName = JSON.parse(value).name ?? null;
          } catch { /* ignore */ }
        }
      }
    }
  }

  const findSink = (name: string | null): SinkInfo | null => {
    for (const obj of data) {
      if (obj?.type !== 'PipeWire:Interface:Node')
        continue;
      const props = obj.info?.props ?? obj.props ?? {};
      const cls = props['media.class'];
      if (cls !== 'Audio/Sink')
        continue;
      if (name === null || props['node.name'] === name)
        return {id: Number(obj.id), name: String(props['node.name'] ?? obj.id)};
    }
    return null;
  };

  return findSink(sinkName) ?? null;
}

/**
 * Captures the monitor of the default PipeWire output sink through a
 * `pw-record` child process and feeds float32 stereo PCM to the analyzer.
 */
export class PipeWireCapture {
  private readonly callbacks: CaptureCallbacks;
  private readonly explicitTarget?: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private currentTargetId: number | null = null;
  private currentName = '';
  private pollTimer: NodeJS.Timeout | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private starting = false;
  private leftover = Buffer.alloc(0);
  private stderrTail = '';

  constructor(callbacks: CaptureCallbacks, explicitTarget?: string) {
    this.callbacks = callbacks;
    this.explicitTarget = explicitTarget;
  }

  start(): void {
    this.stopping = false;
    this.checkTarget(true);
    this.pollTimer = setInterval(() => this.checkTarget(false), 1500);
    this.pollTimer.unref?.();
  }

  stop(): void {
    this.stopping = true;
    if (this.pollTimer)
      clearInterval(this.pollTimer);
    if (this.restartTimer)
      clearTimeout(this.restartTimer);
    this.pollTimer = null;
    this.restartTimer = null;
    this.killChild();
  }

  private resolveTarget(): SinkInfo | null {
    if (this.explicitTarget !== undefined) {
      if (/^\d+$/.test(this.explicitTarget))
        return {id: Number(this.explicitTarget), name: `node-${this.explicitTarget}`};
      try {
        const raw = execFileSync('pw-dump', [], {encoding: 'utf8', timeout: 4000, maxBuffer: 64 * 1024 * 1024});
        const data = JSON.parse(raw) as any[];
        for (const obj of data) {
          const props = obj?.info?.props ?? obj?.props ?? {};
          if (obj?.type === 'PipeWire:Interface:Node' && props['media.class'] === 'Audio/Sink' && props['node.name'] === this.explicitTarget)
            return {id: Number(obj.id), name: String(props['node.name'])};
        }
      } catch { /* handled below */ }
      return null;
    }
    return readPipeWireDefaultSink();
  }

  private checkTarget(force: boolean): void {
    if (this.stopping || this.starting)
      return;
    let sink: SinkInfo | null = null;
    try {
      sink = this.resolveTarget();
    } catch (error) {
      if (!this.child) {
        this.callbacks.onStatus?.('error', '', (error as Error).message);
        this.scheduleRestart(2000);
      }
      return;
    }
    if (!sink) {
      // Never fall back to a capture source: wait until a sink exists.
      if (!this.child) {
        this.callbacks.onStatus?.('error', '', 'Источник вывода PipeWire не найден');
        this.scheduleRestart(2000);
      }
      return;
    }
    if (this.child && this.currentTargetId === sink.id && this.currentName === sink.name)
      return;
    if (!this.child && !force && this.currentTargetId === sink.id && this.currentName === sink.name && this.restartTimer)
      return;
    this.spawnRecorder(sink);
  }

  private spawnRecorder(sink: SinkInfo): void {
    this.starting = true;
    this.killChild();
    this.currentTargetId = sink.id;
    this.currentName = sink.name;
    this.leftover = Buffer.alloc(0);
    this.stderrTail = '';

    const args = [
      '--raw',
      '--format', 'f32',
      '--rate', String(SAMPLE_RATE),
      '--channels', '2',
      '--latency', '30ms',
      '--target', String(sink.id),
      '-',
    ];
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn('pw-record', args, {stdio: ['ignore', 'pipe', 'pipe']}) as unknown as ChildProcessWithoutNullStreams;
    } catch (error) {
      this.starting = false;
      this.callbacks.onStatus?.('error', sink.name, (error as Error).message);
      this.scheduleRestart(2000);
      return;
    }
    this.child = child;
    this.starting = false;
    this.callbacks.onStatus?.('capturing', sink.name);

    child.stdout.on('data', (chunk: Buffer) => {
      if (this.stopping || this.child !== child)
        return;
      this.consume(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-600);
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (this.child === child)
        this.child = null;
      const msg = error.code === 'ENOENT'
        ? 'Не найдена команда pw-record (пакет pipewire-bin)'
        : error.message;
      this.callbacks.onStatus?.('error', sink.name, msg);
      if (!this.stopping)
        this.scheduleRestart(2000);
    });
    child.on('exit', (code, signal) => {
      if (this.child === child)
        this.child = null;
      if (this.stopping)
        return;
      const tail = this.stderrTail.trim().split('\n').filter(Boolean).slice(-2).join(' | ');
      this.callbacks.onStatus?.('reconnecting', sink.name, tail || `pw-record завершился (${signal ?? code})`);
      this.currentTargetId = null;
      this.scheduleRestart(800);
    });
  }

  private consume(chunk: Buffer): void {
    const data = this.leftover.length ? Buffer.concat([this.leftover, chunk]) : chunk;
    const frameBytes = 8; // stereo float32
    const frames = Math.floor(data.length / frameBytes);
    if (frames === 0) {
      this.leftover = Buffer.from(data);
      return;
    }
    const usable = frames * frameBytes;
    this.leftover = usable < data.length ? Buffer.from(data.subarray(usable)) : Buffer.alloc(0);
    const out = new Float32Array(frames * 2);
    for (let i = 0; i < frames * 2; i++)
      out[i] = data.readFloatLE(i * 4);
    this.callbacks.onAudio(out, frames, performance.now());
  }

  private scheduleRestart(delayMs: number): void {
    if (this.stopping || this.restartTimer)
      return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.checkTarget(true);
    }, delayMs);
    this.restartTimer.unref?.();
  }

  private killChild(): void {
    if (!this.child)
      return;
    const child = this.child;
    this.child = null;
    try {
      child.kill('SIGTERM');
    } catch { /* already gone */ }
  }
}
