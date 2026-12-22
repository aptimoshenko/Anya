#!/usr/bin/env python3
"""Download the AIST++ material Anya needs (research/non-commercial terms:
https://aistdancedb.ongaaccel.jp/terms_of_use/).

- keypoints3d.zip  : COCO-17 3D keypoints, 60 fps (GitHub release v1.0)
- ignore_list.txt  : poorly reconstructed sequences to exclude
- optionally one video per music track from the AIST Dance Video Database,
  audio extracted to mono wav to refine clip BPM. The motion-derived BPM is
  the primary source; the AIST video host is heavily throttled, so music is
  a nice-to-have, not a dependency.

Resumable: existing files are skipped.
"""
import concurrent.futures as cf
import pathlib
import re
import subprocess
import sys
import urllib.request
import zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA = ROOT / "data" / "aist"
RELEASE = "https://github.com/google/aistplusplus_dataset/releases/download/v1.0"
VIDEO_BASE = "https://aistdancedb.ongaaccel.jp/v1.0.0/video/10M/"
UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36"}


def fetch(url: str, dest: pathlib.Path) -> pathlib.Path:
    if dest.exists() and dest.stat().st_size > 0:
        return dest
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    print(f"[fetch] {url}", flush=True)
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=120) as r, open(tmp, "wb") as f:
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            f.write(chunk)
    tmp.rename(dest)
    return dest


def music_id(seq: str) -> str:
    m = re.search(r"_(m[A-Z]{2}\d+)_", seq)
    return m.group(1) if m else ""


def main() -> None:
    DATA.mkdir(parents=True, exist_ok=True)

    kp_zip = fetch(f"{RELEASE}/keypoints3d.zip", DATA / "keypoints3d.zip")
    fetch(f"{RELEASE}/ignore_list.txt", DATA / "ignore_list.txt")
    kp_dir = DATA / "keypoints3d"
    if not kp_dir.exists():
        print("[fetch] extracting keypoints3d.zip", flush=True)
        with zipfile.ZipFile(kp_zip) as z:
            z.extractall(DATA)

    # the public GCS video list is gone; the keypoints3d stems are the list
    names = sorted(p.stem for p in (DATA / "keypoints3d").glob("*.pkl"))
    by_music: dict[str, str] = {}
    for seq in sorted(names):
        mid = music_id(seq)
        if mid and mid not in by_music:
            # videos exist per camera; cAll is an annotation-only aggregate
            by_music[mid] = seq.replace("_cAll_", "_c01_")
    print(f"[fetch] {len(names)} sequences, {len(by_music)} music tracks", flush=True)

    videos = DATA / "videos"
    music = DATA / "music"
    music.mkdir(parents=True, exist_ok=True)

    def grab(seq: str) -> None:
        mp4 = videos / f"{seq}.mp4"
        wav = music / f"{music_id(seq)}.wav"
        if wav.exists():
            return
        fetch(VIDEO_BASE + seq + ".mp4", mp4)
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", str(mp4),
             "-ac", "1", "-ar", "24000", str(wav)],
            check=True,
        )
        mp4.unlink(missing_ok=True)
        print(f"[fetch] music {music_id(seq)} ready", flush=True)

    with cf.ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(grab, by_music.values()))

    print("[fetch] done", flush=True)


if __name__ == "__main__":
    sys.exit(main())
