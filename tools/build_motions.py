#!/usr/bin/env python3
"""Offline motion pipeline: AIST++ keypoints3d → Anya motion library.

Reads data/aist/keypoints3d/*.pkl (COCO-17, 60 fps), retargets onto the Anya
rig (Mixamo bone names, Y-up, metres, facing +Z), annotates each clip with a
beat grid, tempo, energy and entry/exit poses, precomputes a transition graph
and exports public/motions/{rig.json,index.json,clips/*.bin}.

The runtime never sees AIST++ formats: rig.json is the single source of truth
shared with src/core/physics/rig.ts.
"""
import json
import pathlib
import pickle
import re
import sys
import wave

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "aist"
OUT = ROOT / "public" / "motions"
FPS = 60
TARGET_HEIGHT = 1.62
MAX_SECONDS = 16.0
WINDOW_SECONDS = 12.0
PER_GENRE = 20

COCO = ["nose", "left_eye", "right_eye", "left_ear", "right_ear",
        "left_shoulder", "right_shoulder", "left_elbow", "right_elbow",
        "left_wrist", "right_wrist", "left_hip", "right_hip",
        "left_knee", "right_knee", "left_ankle", "right_ankle"]
IDX = {n: i for i, n in enumerate(COCO)}

# name, parent, rest direction (subject frame: Y up, facing +Z; left sign fixed later)
BONE_DEFS = [
    ("mixamorig:Hips", None, (0, 1, 0)),
    ("mixamorig:Spine", "mixamorig:Hips", (0, 1, 0)),
    ("mixamorig:Spine1", "mixamorig:Spine", (0, 1, 0)),
    ("mixamorig:Neck", "mixamorig:Spine1", (0, 1, 0)),
    ("mixamorig:Head", "mixamorig:Neck", (0, 1, 0)),
    ("mixamorig:LeftShoulder", "mixamorig:Spine1", "L"),
    ("mixamorig:LeftArm", "mixamorig:LeftShoulder", "L"),
    ("mixamorig:LeftForeArm", "mixamorig:LeftArm", "L"),
    ("mixamorig:LeftHand", "mixamorig:LeftForeArm", "L"),
    ("mixamorig:RightShoulder", "mixamorig:Spine1", "R"),
    ("mixamorig:RightArm", "mixamorig:RightShoulder", "R"),
    ("mixamorig:RightForeArm", "mixamorig:RightArm", "R"),
    ("mixamorig:RightHand", "mixamorig:RightForeArm", "R"),
    ("mixamorig:LeftUpLeg", "mixamorig:Hips", (-0.16, -1, 0)),
    ("mixamorig:LeftLeg", "mixamorig:LeftUpLeg", (0, -1, 0)),
    ("mixamorig:LeftFoot", "mixamorig:LeftLeg", (0, -0.35, 1)),
    ("mixamorig:LeftToeBase", "mixamorig:LeftFoot", (0, 0, 1)),
    ("mixamorig:RightUpLeg", "mixamorig:Hips", (0.16, -1, 0)),
    ("mixamorig:RightLeg", "mixamorig:RightUpLeg", (0, -1, 0)),
    ("mixamorig:RightFoot", "mixamorig:RightLeg", (0, -0.35, 1)),
    ("mixamorig:RightToeBase", "mixamorig:RightFoot", (0, 0, 1)),
]
NB = len(BONE_DEFS)
FLOATS_PER_FRAME = 7 + NB * 4


# ---------------------------- quaternion math ----------------------------

def q_norm(q):
    return q / np.maximum(np.linalg.norm(q, axis=-1, keepdims=True), 1e-12)


def q_mul(a, b):
    ax, ay, az, aw = a[..., 0], a[..., 1], a[..., 2], a[..., 3]
    bx, by, bz, bw = b[..., 0], b[..., 1], b[..., 2], b[..., 3]
    return np.stack([
        aw * bx + ax * bw + ay * bz - az * by,
        aw * by - ax * bz + ay * bw + az * bx,
        aw * bz + ax * by - ay * bx + az * bw,
        aw * bw - ax * bx - ay * by - az * bz,
    ], axis=-1)


def q_inv(q):
    return q * np.array([-1, -1, -1, 1], dtype=q.dtype)


def q_swing(a, b):
    """Shortest-arc rotation mapping unit vector a to unit vector b."""
    a = a / np.maximum(np.linalg.norm(a, axis=-1, keepdims=True), 1e-9)
    b = b / np.maximum(np.linalg.norm(b, axis=-1, keepdims=True), 1e-9)
    d = np.sum(a * b, axis=-1, keepdims=True)
    c = np.cross(a, b)
    q = np.concatenate([c, 1.0 + d], axis=-1)
    # antiparallel fallback: rotate pi around any perpendicular axis
    bad = (d < -1 + 1e-6)[..., 0]
    if np.any(bad):
        perp = np.cross(a[bad], np.tile([0, 1, 0], (bad.sum(), 1)))
        low = np.linalg.norm(perp, axis=-1) < 1e-6
        perp[low] = np.cross(a[bad][low], np.tile([1, 0, 0], (low.sum(), 1)))
        q[bad] = np.concatenate([perp, np.zeros((bad.sum(), 1))], axis=-1)
    return q_norm(q)


def q_angle(a, b):
    d = np.abs(np.sum(a * b, axis=-1))
    return 2 * np.arccos(np.clip(d, 0, 1))


def yaw_quat(yaw):
    h = yaw / 2
    return np.stack([np.zeros_like(h), np.sin(h), np.zeros_like(h), np.cos(h)], axis=-1)


# ------------------------------ retarget ---------------------------------

def joint_positions(kp, left_sign):
    """COCO-17 (N,17,3) in subject frame → dict of bone start/end (N,3)."""
    g = lambda n: kp[:, IDX[n], :]
    up = np.array([0, 1, 0])
    hips = (g("left_hip") + g("right_hip")) / 2
    chest_top = (g("left_shoulder") + g("right_shoulder")) / 2
    ears = (g("left_ear") + g("right_ear")) / 2
    head = (ears + g("nose")) / 2 + up * 0.02
    spine = hips + 0.4 * (chest_top - hips)
    chest = hips + 0.8 * (chest_top - hips)
    facing = g("nose") - ears
    facing[:, 1] = 0
    facing = facing / np.maximum(np.linalg.norm(facing, axis=-1, keepdims=True), 1e-9)
    toe_dir = facing * 0.14 - up * 0.05

    seg = {}
    seg["mixamorig:Hips"] = (hips, hips + up * 0.1)
    seg["mixamorig:Spine"] = (hips, spine)
    seg["mixamorig:Spine1"] = (spine, chest)
    seg["mixamorig:Neck"] = (chest, chest_top)
    seg["mixamorig:Head"] = (chest_top, head)
    for side, s in (("Left", "left"), ("Right", "right")):
        sh, el, wr = g(f"{s}_shoulder"), g(f"{s}_elbow"), g(f"{s}_wrist")
        hand = wr + 0.09 * (wr - el) / np.maximum(np.linalg.norm(wr - el, axis=-1, keepdims=True), 1e-9)
        seg[f"mixamorig:{side}Shoulder"] = (chest, sh)
        seg[f"mixamorig:{side}Arm"] = (sh, el)
        seg[f"mixamorig:{side}ForeArm"] = (el, wr)
        seg[f"mixamorig:{side}Hand"] = (wr, hand)
        hip, knee, ankle = g(f"{s}_hip"), g(f"{s}_knee"), g(f"{s}_ankle")
        toe = ankle + toe_dir
        seg[f"mixamorig:{side}UpLeg"] = (hips, knee)
        seg[f"mixamorig:{side}Leg"] = (knee, ankle)
        seg[f"mixamorig:{side}Foot"] = (ankle, toe)
        seg[f"mixamorig:{side}ToeBase"] = (toe, toe + facing * 0.06)
    return seg, hips, facing


def retarget(kp, left_sign):
    seg, hips, facing = joint_positions(kp, left_sign)
    n = kp.shape[0]
    yaw = np.arctan2(facing[:, 0], facing[:, 2])
    root_q = yaw_quat(yaw)

    rest = []
    for name, parent, r in BONE_DEFS:
        if r == "L":
            r = (left_sign, 0, 0)
        elif r == "R":
            r = (-left_sign, 0, 0)
        rest.append(np.array(r, dtype=np.float64))
    rest = np.stack(rest)
    rest = rest / np.linalg.norm(rest, axis=-1, keepdims=True)

    world_q = np.zeros((n, NB, 4))
    local_q = np.zeros((n, NB, 4))
    parent_idx = []
    for name, parent, r in BONE_DEFS:
        parent_idx.append(-1 if parent is None else [b[0] for b in BONE_DEFS].index(parent))
    for bi, (name, parent, r) in enumerate(BONE_DEFS):
        a, b = seg[name]
        d = b - a
        swing = q_swing(np.tile(rest[bi], (n, 1)), d)
        if parent_idx[bi] < 0:
            world_q[:, bi] = root_q
            local_q[:, bi] = np.tile([0, 0, 0, 1], (n, 1))
        else:
            pi = parent_idx[bi]
            world_q[:, bi] = swing
            local_q[:, bi] = q_mul(q_inv(world_q[:, pi]), swing)
    out = np.concatenate([hips, root_q, local_q.reshape(n, NB * 4)], axis=1)
    lens = [float(np.median(np.linalg.norm(seg[name][1] - seg[name][0], axis=1)))
            for name, _, _ in BONE_DEFS]
    return out.astype(np.float32), yaw, lens


def align_frame(kp, up_axis):
    """Permute axes so the body's up axis becomes +Y, then face +Z."""
    horiz = [i for i in range(3) if i != up_axis]
    order = [horiz[0], up_axis, horiz[1]]
    inv = sum(1 for i in range(3) for j in range(i + 1, 3) if order[i] > order[j])
    kp = kp[:, :, order]
    # keep the frame right-handed: an odd permutation flips the new X
    if inv % 2:
        kp[:, :, 0] *= -1
    ears = (kp[:, IDX["left_ear"], :] + kp[:, IDX["right_ear"], :]) / 2
    f = kp[:, IDX["nose"], :] - ears
    f[:, 1] = 0
    f = f / np.maximum(np.linalg.norm(f, axis=-1, keepdims=True), 1e-9)
    med = np.median(f, axis=0)
    ang = -np.arctan2(med[0], med[2])
    c, s = np.cos(ang), np.sin(ang)
    rot = np.array([[c, 0, s], [0, 1, 0], [-s, 0, c]])
    return kp @ rot.T


# ------------------------------ annotation -------------------------------

def motion_beats(kp):
    """Beat grid from landing accents.

    Octave-safe scoring: for each candidate period the best-phase grid is
    scored by MEAN accent strength at its nodes. The true period lands on an
    accent at every node; double period misses half of them, half period
    lands between accents — both score lower than raw autocorrelation would
    suggest.
    """
    aL = kp[:, IDX["left_ankle"], 1]
    aR = kp[:, IDX["right_ankle"], 1]
    hips = (kp[:, IDX["left_hip"], 1] + kp[:, IDX["right_hip"], 1]) / 2
    sig = (np.maximum(0, -np.diff(aL, prepend=aL[0]))
           + np.maximum(0, -np.diff(aR, prepend=aR[0]))
           + 0.5 * np.maximum(0, -np.diff(hips, prepend=hips[0])))
    sig = np.convolve(sig, np.ones(3) / 3, mode="same")
    # high-pass: keep transient accents, drop slow plié/drift hills
    sig = np.maximum(0, sig - np.convolve(sig, np.ones(61) / 61, mode="same"))
    n = len(sig)
    scores = []
    for bpm in np.arange(70, 181, 1.0):
        period = int(round(FPS * 60 / bpm))
        if period < 8 or period >= n // 3:
            continue
        usable = (n // period) * period
        grid = sig[:usable].reshape(-1, period).mean(axis=0)
        off = int(np.argmax(grid))
        scores.append((float(grid[off]), period, off, float(bpm)))
    if not scores:
        return 0.0, []
    top = max(s[0] for s in scores)
    # a double-period grid is a subset of the true grid and scores the same;
    # among near-equal scores prefer the faster tempo (true beat, not half)
    near = [s for s in scores if s[0] >= 0.90 * top]
    score, period, off, bpm = max(near, key=lambda s: s[3])
    beats = [off / FPS + k * period / FPS for k in range((n - off) // period + 1)]
    return float(bpm), beats


def music_tempo(wav_path):
    if not wav_path.exists():
        return 0.0, 0.0
    with wave.open(str(wav_path)) as w:
        sr = w.getframerate()
        x = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float64) / 32768
    hop, win = 512, 1024
    if len(x) < win * 4:
        return 0.0, 0.0
    frames = np.lib.stride_tricks.sliding_window_view(x, win)[::hop]
    mag = np.abs(np.fft.rfft(frames * np.hanning(win), axis=1))
    log = np.log1p(8 * mag)
    flux = np.maximum(0, np.diff(log, axis=0, prepend=log[:1])).sum(axis=1)
    flux = flux - flux.mean()
    n = len(flux)
    best = (0.0, 0.0)
    for bpm in np.arange(60, 181, 0.5):
        lag = int(round(sr / hop * 60 / bpm))
        if lag < 4 or lag >= n // 2:
            continue
        ac = float(np.sum(flux[:-lag] * flux[lag:]))
        if ac > best[0]:
            best = (ac, bpm)
    ac, bpm = best
    conf = ac / (float(np.sum(flux * flux)) / n * n / 2 + 1e-9)
    return float(bpm), float(min(1.0, conf))


def energy_curve(kp):
    v = np.linalg.norm(np.diff(kp, axis=0, prepend=kp[:1]), axis=2).mean(axis=1)
    parts = np.array_split(v, 32)
    curve = np.array([p.mean() if len(p) else 0.0 for p in parts])
    return float(v.mean()), curve


# --------------------------------- main ----------------------------------

def main():
    kp_dir = DATA / "keypoints3d"
    if not kp_dir.exists():
        print("keypoints3d not downloaded yet — run tools/fetch_aist.py first")
        return 1
    ignore = set()
    il = DATA / "ignore_list.txt"
    if il.exists():
        ignore = {l.strip() for l in il.read_text().splitlines() if l.strip()}

    files = sorted(kp_dir.glob("*.pkl"))
    print(f"[motions] {len(files)} sequences, {len(ignore)} ignored")

    candidates = []
    for f in files:
        seq = f.stem
        if seq in ignore:
            continue
        genre = seq.split("_")[0]
        with open(f, "rb") as fh:
            d = pickle.load(fh)
        kp = np.asarray(d["keypoints3d"], dtype=np.float64) / 100.0  # cm → m
        if kp.ndim != 3 or kp.shape[1] != 17 or len(kp) < FPS * 4:
            continue
        if not np.isfinite(kp).all():
            continue
        # world frame differs per sequence: find this clip's up axis
        up_axis = int(np.argmax((kp[:, IDX["nose"], :] - kp[:, IDX["left_ankle"], :]).mean(axis=0)))
        kp = align_frame(kp, up_axis)
        jitter = float(np.linalg.norm(np.diff(kp, n=2, axis=0), axis=2).mean())
        if jitter > 0.05:
            continue
        candidates.append((seq, genre, kp, jitter))
    print(f"[motions] {len(candidates)} usable sequences")

    left_sign = 1
    signs = []
    for seq, genre, kp, jitter in candidates[:40]:
        d = kp[:, IDX["left_shoulder"], 0] - kp[:, IDX["right_shoulder"], 0]
        signs.append(np.median(d))
    left_sign = 1 if np.median(signs) > 0 else -1
    print(f"[motions] left sign = {left_sign}")

    by_genre = {}
    for seq, genre, kp, jitter in sorted(candidates, key=lambda c: c[3]):
        by_genre.setdefault(genre, []).append((seq, kp, jitter))
    chosen = []
    for genre, items in by_genre.items():
        chosen.extend(items[:PER_GENRE])
    print(f"[motions] chosen {len(chosen)} clips across {len(by_genre)} genres")

    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "clips").mkdir(exist_ok=True)

    clips = []
    raw = []
    all_lens = []
    for seq, kp, jitter in chosen:
        n = len(kp)
        if n > MAX_SECONDS * FPS:
            v = np.linalg.norm(np.diff(kp, axis=0, prepend=kp[:1]), axis=2).mean(axis=1)
            w = int(WINDOW_SECONDS * FPS)
            cs = np.convolve(v, np.ones(w) / w, mode="valid")
            start = int(np.argmax(cs))
            kp = kp[start:start + w]
        # scale to Anya height, then put feet on the ground
        ears = (kp[:, IDX["left_ear"], :] + kp[:, IDX["right_ear"], :]) / 2
        head_top = ears[:, 1] + 0.14
        ankle_min = np.minimum(kp[:, IDX["left_ankle"], 1], kp[:, IDX["right_ankle"], 1])
        height = np.median(head_top - ankle_min)
        scale = TARGET_HEIGHT / max(height, 0.5)
        kp = kp * scale
        ground = float(np.minimum(kp[:, IDX["left_ankle"], 1], kp[:, IDX["right_ankle"], 1]).min())
        kp[:, :, 1] -= ground - 0.02

        frames, yaw, lens = retarget(kp, left_sign)
        all_lens.append(lens)
        bpm_m, beats = motion_beats(kp)
        mid = re.search(r"_(m[A-Z]{2}\d+)_", seq)
        bpm_mu, conf = music_tempo(DATA / "music" / f"{mid.group(1)}.wav") if mid else (0.0, 0.0)
        energy, curve = energy_curve(kp)
        cid = seq
        frames.tofile(OUT / "clips" / f"{cid}.bin")
        clips.append({
            "id": cid,
            "genre": seq.split("_")[0],
            "bpm": round(bpm_mu if conf > 0.25 and bpm_mu > 0 else bpm_m, 2),
            "bpmMotion": round(bpm_m, 2),
            "bpmMusic": round(bpm_mu, 2),
            "energy": round(energy, 4),
            "duration": round(len(kp) / FPS, 3),
            "frames": len(kp),
            "beatTimes": [round(b, 4) for b in beats],
            "entryYaw": round(float(yaw[0]), 4),
            "exitYaw": round(float(yaw[-1]), 4),
            "file": f"clips/{cid}.bin",
        })
        raw.append(frames)
        print(f"[motions] {cid}: {len(kp)}f bpm={clips[-1]['bpm']} energy={energy:.3f}")

    # energy normalization across the library
    es = np.array([c["energy"] for c in clips])
    lo, hi = np.percentile(es, 10), np.percentile(es, 90)
    for c in clips:
        c["energy"] = round(float(np.clip((c["energy"] - lo) / max(hi - lo, 1e-6), 0, 1)), 3)

    # transition graph: exit pose of i → entry pose of j
    entry_q = np.stack([r[0, 7:].reshape(NB, 4) for r in raw])
    exit_q = np.stack([r[-1, 7:].reshape(NB, 4) for r in raw])
    weights = np.ones(NB)
    for i, (name, _, _) in enumerate(BONE_DEFS):
        if "Hips" in name or "UpLeg" in name or "Leg" in name or "Spine" in name:
            weights[i] = 1.6
    nC = len(clips)
    edges = [[] for _ in range(nC)]
    for i in range(nC):
        costs = []
        for j in range(nC):
            if i == j:
                continue
            d = float(np.sum(q_angle(exit_q[i], entry_q[j]) * weights))
            dy = abs(clips[i]["exitYaw"] - clips[j]["entryYaw"])
            dy = min(dy, 2 * np.pi - dy)
            costs.append((d + 0.35 * dy, j))
        costs.sort()
        edges[i] = [{"to": clips[j]["id"], "cost": round(c, 3)} for c, j in costs[:6]]
    for c, e in zip(clips, edges):
        c["edges"] = e

    med_lens = np.median(np.array(all_lens), axis=0)
    rig = {
        "fps": FPS,
        "floatsPerFrame": FLOATS_PER_FRAME,
        "leftSign": left_sign,
        "bones": [
            {"name": name, "parent": parent,
             "len": round(float(med_lens[i]), 4),
             "rest": list(map(float, (left_sign, 0, 0) if r == "L" else (-left_sign, 0, 0) if r == "R" else r))}
            for i, (name, parent, r) in enumerate(BONE_DEFS)
        ],
    }
    (OUT / "rig.json").write_text(json.dumps(rig, indent=1))
    (OUT / "index.json").write_text(json.dumps({"clips": clips}, indent=1))
    print(f"[motions] library ready: {nC} clips, {sum(c['frames'] for c in clips)} frames")
    return 0


if __name__ == "__main__":
    sys.exit(main())
