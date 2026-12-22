/**
 * Rig contract shared with the offline pipeline (tools/build_motions.py
 * writes public/motions/rig.json). Mixamo bone names, Y-up, metres,
 * facing +Z in rest. A future glTF/VRM body plugs into the same names.
 */
export interface RigBone {
  name: string;
  parent: string | null;
  rest: [number, number, number];
  /** Median bone length in metres, measured from the mocap library. */
  len: number;
}

export interface RigDef {
  fps: number;
  floatsPerFrame: number;
  leftSign: number;
  bones: RigBone[];
}

export const ROOT_FLOATS = 7; // pos(3) + quat(4)

export class Rig {
  readonly index = new Map<string, number>();
  readonly parents: number[];

  constructor(readonly def: RigDef) {
    def.bones.forEach((b, i) => this.index.set(b.name, i));
    this.parents = def.bones.map(b => (b.parent ? this.index.get(b.parent)! : -1));
  }

  get boneCount(): number {
    return this.def.bones.length;
  }

  quatOffset(bone: number): number {
    return ROOT_FLOATS + bone * 4;
  }

  static async load(base = 'motions/'): Promise<Rig> {
    const res = await fetch(`${base}rig.json`);
    if (!res.ok)
      throw new Error(`rig.json: ${res.status}`);
    return new Rig(await res.json() as RigDef);
  }
}
