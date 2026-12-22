"""Build the Anya contract armature inside Blender — no accounts, no Mixamo.

Run inside Blender (Scripting tab or background):
    blender --background --python tools/blender_armature.py -- /abs/path/to/public/motions/rig.json

Creates an armature with the 21 Mixamo-named bones in T-pose, metric scale,
Blender conventions (-Y forward, Z up) that export to glTF Y-up / +Z facing.
Then: model/import your mesh, select mesh then armature, Ctrl+P →
"Armature Deform → With Automatic Weights" (hair/dress can be rigid-parented
to Head / Hips instead), export glb with skins.
"""
import json
import sys

import bpy


def rig_path() -> str:
    argv = sys.argv
    if "--" in argv:
        args = argv[argv.index("--") + 1:]
        if args:
            return args[0]
    return bpy.path.abspath("//../public/motions/rig.json")


def to_blender(v):
    # rig is Y-up / +Z facing; Blender is Z-up / -Y forward
    return (v[0], -v[2], v[1])


def main() -> None:
    with open(rig_path()) as f:
        rig = json.load(f)
    bones = rig["bones"]

    starts = {}
    ends = {}
    root_rest = (0.0, 0.98, 0.0)
    for b in bones:
        parent = b["parent"]
        start = root_rest if parent is None else ends[parent]
        rest = b["rest"]
        n = sum(c * c for c in rest) ** 0.5 or 1.0
        end = tuple(start[i] + rest[i] / n * b["len"] for i in range(3))
        starts[b["name"]] = start
        ends[b["name"]] = end

    bpy.ops.object.select_all(action="DESELECT")
    arm = bpy.data.armatures.new("AnyaRig")
    obj = bpy.data.objects.new("AnyaRig", arm)
    bpy.context.collection.objects.link(obj)
    bpy.context.view_layer.objects.active = obj
    obj.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")
    for b in bones:
        eb = arm.edit_bones.new(b["name"])
        eb.head = to_blender(starts[b["name"]])
        eb.tail = to_blender(ends[b["name"]])
        eb.use_connect = False
        if b["parent"]:
            eb.parent = arm.edit_bones[b["parent"]]
    bpy.ops.object.mode_set(mode="OBJECT")
    bpy.context.scene.unit_settings.system = "METRIC"
    bpy.context.scene.unit_settings.scale_length = 1.0
    print(f"[anya] armature ready: {len(bones)} bones, T-pose, metric. "
          f"Parent your mesh with automatic weights, then export glb.")


main()
