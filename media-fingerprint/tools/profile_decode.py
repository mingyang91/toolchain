"""Compare an isolated VideoToolbox extraction with software and profile frozen ingest."""

import argparse
from collections import defaultdict
from contextlib import ExitStack
from dataclasses import replace
from functools import wraps
from hashlib import sha256
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import sys
from time import perf_counter
from unittest.mock import patch

import numpy as np


class Timings:
    def __init__(self):
        self.stack = []
        self.seconds = defaultdict(float)
        self.last = perf_counter()

    def instrument(self, owner, name, category):
        target = getattr(owner, name)

        @wraps(target)
        def timed(*args, **kwargs):
            label = category(*args, **kwargs) if callable(category) else category
            now = perf_counter()
            if self.stack:
                self.seconds[self.stack[-1]] += now - self.last
            self.stack.append(label)
            self.last = now
            try:
                return target(*args, **kwargs)
            finally:
                now = perf_counter()
                self.seconds[self.stack.pop()] += now - self.last
                self.last = now

        return patch.object(owner, name, timed)


def references(fixtures):
    root = fixtures / "private"
    truth = [json.loads(line) for line in (root / "truth.jsonl").read_text().splitlines()]
    selected = [item for item in truth if item["split"] == "calibration" and item["role"] == "reference"]
    return root, selected


def probe(path):
    out = subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0",
                                  "-show_entries", "stream=codec_name,pix_fmt,width,height,duration:stream_side_data=rotation",
                                  "-of", "json", path], text=True, timeout=10)
    return json.loads(out)["streams"][0]


def extraction(path, duration, fps, edge, threads, repeats):
    info = probe(path)
    angle = next((row["rotation"] for row in info.get("side_data_list", []) if "rotation" in row), 0)
    if angle % 90:
        raise ValueError("unsupported non-right-angle display matrix in profiling input")
    quarter = (angle // 90) % 4
    width, height = info["width"], info["height"]
    if quarter % 2:
        width, height = height, width
    shrink = min(1, edge / max(width, height))
    w, h = round(width * shrink), round(height * shrink)
    rotate = ("", "transpose=cclock,", "hflip,vflip,", "transpose=clock,")[quarter]
    hardware_fmt = {"yuv420p": "nv12", "yuv420p10le": "p010le"}[info["pix_fmt"]]
    software_codec = "libdav1d" if info["codec_name"] == "av1" else info["codec_name"]
    seconds = min(duration, int(float(info.get("duration", "0"))) or duration)
    output = {"source": info, "rate": fps, "edge": edge, "scaled_shape": [h, w, 3], "seconds": seconds}
    samples = defaultdict(list)
    first = {}
    for i in range(repeats):
        for hw in ((False, True) if i % 2 == 0 else (True, False)):
            key = "videotoolbox" if hw else "software"
            flags = (["-hwaccel", "videotoolbox", "-hwaccel_output_format", "videotoolbox_vld"] if hw
                     else ["-hwaccel", "none", "-c:v", software_codec])
            download = f"hwdownload,format={hardware_fmt}," if hw else ""
            filters = f"fps=fps={fps}:round=near,{download}{rotate}scale={w}:{h}"
            args = ["ffmpeg", "-v", "error", "-nostdin", "-threads", str(threads), "-filter_threads", str(threads),
                    "-noautorotate", *flags, "-i", path, "-map", "0:v:0", "-an", "-t", str(seconds),
                    "-vf", filters, "-threads:v", str(threads), "-fps_mode", "passthrough",
                    "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"]
            started = perf_counter()
            result = subprocess.run(args, capture_output=True, timeout=50)
            elapsed = (perf_counter() - started) * 1000
            if result.returncode:
                samples[key].append({"exit_code": result.returncode})
                continue
            expected = w * h * 3 * fps * seconds
            assert len(result.stdout) == expected, (key, len(result.stdout), expected)
            digest = sha256(result.stdout).hexdigest()
            samples[key].append({"wall_ms": elapsed, "frames": fps * seconds, "rgb_bytes": expected,
                                 "rgb_sha256": digest, "exit_code": 0})
            first.setdefault(key, result.stdout)
    for mode, observed in samples.items():
        values = [row["wall_ms"] for row in observed if row["exit_code"] == 0]
        output[mode] = {"trials": observed, "p50_ms": median(values) if values else None}
    if len(first) == 2:
        a, b = (np.frombuffer(first[k], np.uint8)[::19].astype(np.int16) for k in ("software", "videotoolbox"))
        # A sparse comparison keeps the profile process independent of the media size.
        diff = np.abs(a - b)
        output["rgb_sparse_abs_error"] = {"mean": float(diff.mean()), "max": int(diff.max()),
                                          "sample_stride": 19}
    return output


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--module", type=Path, required=True, help="frozen source snapshot module directory")
    parser.add_argument("--freeze", type=Path, required=True)
    parser.add_argument("--fixtures", type=Path, required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--long-synthetic", type=Path, required=True)
    parser.add_argument("--seconds", type=int, default=15)
    parser.add_argument("--repeats", type=int, default=3)
    args = parser.parse_args()
    if not 2 <= args.seconds <= 20 or not 1 <= args.repeats <= 4:
        parser.error("supported bounded profiles are 2–20 seconds and 1–4 trials per route")
    source = args.module.resolve(strict=True)
    sys.path.insert(0, str(source))
    from mfp import catalog as impl
    from mfp.common import Settings, atomic_json, digest_file, local_output, relative_input
    from mfp.media import VIDEO_SUFFIXES
    from mfp.visual import SSCD

    frozen = json.loads(args.freeze.read_text())["profile"]
    assert {name: digest_file(source / name) for name in frozen["source_files"]} == frozen["source_files"]
    settings = Settings.load(args.config)
    assert settings.digest() == frozen["settings_sha256"]
    root, media = references(args.fixtures)
    clips = []
    for row in media:
        if row["kind"] == "video":
            path = relative_input(root, row["path"])
            clips.append(extraction(path, args.seconds, settings.fps, settings.image_edge, settings.threads, args.repeats))
    output = local_output(args.output)
    output.mkdir(mode=0o700, parents=True)
    timers = Timings()
    with impl.Catalog(output / "catalog", settings) as catalog, ExitStack() as stack:
        for owner, attr, category in (
            (impl, "decode_local", lambda path, *_a, **_k: "video_decode_sample_rgb"
             if path.suffix.lower() in VIDEO_SUFFIXES else "image_decode_rgb"),
            (impl, "digest_file", "digest_input_and_faiss"),
            (impl.FeatureStage, "flush", "pdq_thumbnail_stage_sqlite"),
            (SSCD, "embed", "sscd_worker"),
            (impl.Catalog, "_stage_audio", "audio_decode_wav_flush"),
            (impl.Catalog, "_sync_audio", "audio_backend_index"),
            (impl.Catalog, "_replace", "catalog_writes"),
            (impl.Catalog, "_sync_indexes", "faiss_compute_checkpoint"),
        ):
            stack.enter_context(timers.instrument(owner, attr, category))
        events = [{"schema_version": 1, "op": "upsert", "media_id": row["id"], "path": row["path"]}
                  for row in media]
        _, index = catalog.apply(root, events)
    components = {k: v * 1000 for k, v in sorted(timers.seconds.items())}
    components["other_and_final_flush"] = index["wall_ms"] - sum(components.values())
    long = args.long_synthetic.resolve(strict=True)
    event = {"schema_version": 1, "op": "upsert", "media_id": "synthetic-long", "path": long.name}
    bound = output / "duration-bound"
    with impl.Catalog(bound, replace(settings, max_asset_seconds=60)) as catalog:
        failed, _ = catalog.apply(long.parent, [event])
    with impl.Catalog(bound, replace(settings, max_asset_seconds=210)) as catalog:
        recovered, _ = catalog.apply(long.parent, [event])
    assert failed[0]["status"] == "failed" and recovered[0]["status"] == "indexed"
    report = {"schema_version": 1, "source_sha256": frozen["source_sha256"], "index": index,
              "exclusive_stages_ms": components, "ffmpeg_extract": clips,
              "synthetic_duration_override": {"default_seconds": settings.max_asset_seconds,
                                               "60_seconds": failed[0], "210_seconds": recovered[0]}}
    atomic_json(output / "summary.json", report)
    assert all(x["software"]["p50_ms"] and x["videotoolbox"]["p50_ms"] for x in clips)
    print(f"{len(clips)} inputs, {args.repeats} trials per route; frozen ingest stage and duration checks passed")


if __name__ == "__main__":
    main()
