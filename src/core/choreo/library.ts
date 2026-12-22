import {Rig} from '../physics/rig';

export interface ClipEdge {
  to: string;
  cost: number;
}

export interface ClipMeta {
  id: string;
  genre: string;
  bpm: number;
  bpmMotion: number;
  bpmMusic: number;
  energy: number;
  duration: number;
  frames: number;
  beatTimes: number[];
  entryYaw: number;
  exitYaw: number;
  file: string;
  edges: ClipEdge[];
}

/** Lazy-loading library of retargeted AIST++ clips + the shared rig. */
export class MotionLibrary {
  private readonly cache = new Map<string, Float32Array>();
  private readonly pending = new Map<string, Promise<Float32Array>>();

  private constructor(
    readonly rig: Rig,
    readonly clips: ClipMeta[],
    private readonly base: string,
  ) {}

  static async load(base = 'motions/'): Promise<MotionLibrary> {
    const [rig, idx] = await Promise.all([
      Rig.load(base),
      fetch(`${base}index.json`).then(r => {
        if (!r.ok)
          throw new Error(`index.json: ${r.status}`);
        return r.json() as Promise<{clips: ClipMeta[]}>;
      }),
    ]);
    return new MotionLibrary(rig, idx.clips, base);
  }

  meta(id: string): ClipMeta | undefined {
    return this.clips.find(c => c.id === id);
  }

  async data(id: string): Promise<Float32Array> {
    const hit = this.cache.get(id);
    if (hit)
      return hit;
    let p = this.pending.get(id);
    if (!p) {
      const meta = this.meta(id);
      if (!meta)
        throw new Error(`unknown clip ${id}`);
      p = fetch(`${this.base}${meta.file}`)
        .then(r => r.arrayBuffer())
        .then(buf => {
          const arr = new Float32Array(buf);
          this.cache.set(id, arr);
          this.pending.delete(id);
          return arr;
        });
      this.pending.set(id, p);
    }
    return p;
  }

  /** Warm the cache for a clip and its best transition targets. */
  prefetch(id: string): void {
    const meta = this.meta(id);
    if (!meta)
      return;
    void this.data(id).catch(() => {});
    for (const e of meta.edges.slice(0, 3))
      void this.data(e.to).catch(() => {});
  }
}
