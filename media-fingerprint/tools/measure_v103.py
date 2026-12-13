"""Compare known v1 query results and measure durable storage with the original scale generators."""

import argparse
from collections import Counter, defaultdict
from contextlib import ExitStack
from dataclasses import replace
import json
import math
import os
from pathlib import Path
import shutil
from statistics import median
import subprocess
from threading import Lock
from time import perf_counter
from unittest.mock import patch
import wave

import numpy as np
from PIL import Image, ImageDraw

from evaluate import jsonl, rows
from mfp.catalog import Catalog
from mfp.common import Settings, atomic_json, local_output
from mfp.matcher import Matcher


def event(name, path=None):
    return {"schema_version": 1, "op": "upsert", "media_id": name, "path": path or name}


def disk(directory):
    totals = defaultdict(lambda: [0, 0])
    for path in directory.rglob("*"):
        if not path.is_file() or path.is_relative_to(directory / ".staging"):
            continue
        name = path.relative_to(directory).parts[0]
        category = ("sqlite" if name.startswith("catalog.sqlite3") else "faiss" if name.endswith((".faiss", "faiss.json"))
                    else name if name in {"olaf", "panako", "audio"} else "other")
        size = path.stat()
        totals[category][0] += size.st_size
        totals[category][1] += size.st_blocks * 512
    return dict(sorted(totals.items()))


def build(directory, root, events, settings):
    with Catalog(directory, settings) as catalog:
        receipts, stats = catalog.apply(root, events)
        assert stats["failed_count"] == 0 and len(receipts) == len(events), stats
        counts = dict(catalog.db.execute("""SELECT 'frames', count(*) FROM frames UNION ALL
            SELECT 'thumbnail_payload',coalesce(sum(length(thumb)),0) FROM frames UNION ALL
            SELECT 'direct_edges',count(*) FROM relation_edges UNION ALL
            SELECT 'panako_marks',count(*) FROM audio_marks""").fetchall())
        counts["reference_sparse_frames"] = catalog.sources.frame_reads
        model = catalog.vision.info if counts["frames"] and settings.sscd_weight else None
    return {"stats": stats, "counts": counts, "model": model, "disk_bytes": disk(directory)}


class Timings:
    def __init__(self):
        self.entries = []
        self.guard = Lock()

    def wrap(self, origin, name, label):
        original = getattr(origin, name)

        def measured(*args, **kwargs):
            start = perf_counter()
            try:
                return original(*args, **kwargs)
            finally:
                end = perf_counter()
                key = args[1] if label == "audio_backend" else label
                with self.guard:
                    self.entries.append((start, end, key))

        return patch.object(origin, name, measured)

    def exclusive(self, start, end):
        points = sorted({start, end, *(x for a, b, _ in self.entries for x in (a, b))})
        stages = Counter()
        for a, b in zip(points, points[1:]):
            active = {name for s, t, name in self.entries if s < b and t > a}
            if "reference" in active:
                active.discard("fusion")
                if "reference_sha" in active:
                    active.discard("reference")
            stages[" + ".join(sorted(active)) or "other"] += (b - a) * 1000
        return {k: round(v, 3) for k, v in sorted(stages.items())}


def compare(previous, current):
    fields = ("decision", "accepted_media_ids")
    changed = [field for field in fields if previous[field] != current[field]]
    old = {r["media_id"]: r for r in previous["candidates"]}
    new = {r["media_id"]: r for r in current["candidates"]}
    if list(old) != list(new):
        changed.append("ordered_candidates")
    evidence = {}
    for ident in old.keys() & new.keys():
        for field in ("relation", "direction", "mappings", "accepted", "rejection"):
            if old[ident].get(field) != new[ident].get(field) and field not in changed:
                changed.append(field)
        left, right = old[ident]["evidence"], new[ident]["evidence"]
        keys = sorted(k for k in left.keys() | right.keys() if left.get(k) != right.get(k))
        if keys:
            evidence[ident] = keys
    return {"changed": changed, "changed_evidence_channels": evidence}


def query(directory, root, requests, settings, original, output):
    import mfp.matcher as matcher_module
    import mfp.sources as source_module

    result, metrics = [], []
    timers = Timings()
    with ExitStack() as stack:
        catalog = stack.enter_context(Catalog(directory, settings))
        matcher = Matcher(catalog)
        for owner, name, label in ((Matcher, "_decode_query", "query_decode"), (matcher_module, "extract_audio", "audio_extract"),
                                   (Matcher, "_audio", "audio_backend"), (Matcher, "_collect_pdq", "pdq"),
                                   (Matcher, "_collect_sscd", "sscd"), (Matcher, "_evaluate", "fusion"),
                                   (type(catalog.sources), "_pictures", "reference"),
                                   (matcher_module, "pdq_dihedral", "pdq_hash"),
                                   (source_module, "file_digest", "reference_sha")):
            stack.enter_context(timers.wrap(owner, name, label))
        for request, old in zip(requests, original, strict=True):
            assert request["query_id"] == old["query_id"]
            timers.entries.clear()
            start = perf_counter()
            answer = matcher.query(root, request["query_id"], request["path"])
            end = perf_counter()
            result.append(answer)
            metrics.append({"query_id": request["query_id"], "ms": (end - start) * 1000,
                            "baseline_ms": old["wall_ms"], "exclusive_ms": timers.exclusive(start, end),
                            "reference_sha_reads": sum(name == "reference_sha" for _, _, name in timers.entries),
                            "decode": answer["stages"].get("decode"), "reference": answer["stages"].get("reference_frames"),
                            **compare(old, answer)})
        model = catalog.vision.info if catalog.vision.process is not None else None
    jsonl(output / "warm.jsonl", result)
    jsonl(output / "per-query.jsonl", metrics)
    times = sorted(r["ms"] for r in metrics)
    old_tail = sorted(metrics, key=lambda r: r["baseline_ms"])
    new_tail = sorted(metrics, key=lambda r: r["ms"])
    rank = math.ceil(.95 * len(times)) - 1
    return {"p50_ms": median(times), "p95_ms": times[rank], "max_ms": times[-1], "count": len(times),
            "new_p95": new_tail[rank], "new_max": new_tail[-1], "original_p95": old_tail[rank],
            "model": model, "reference_sha_reads": sum(row["reference_sha_reads"] for row in metrics),
            "changed_signatures": [r["query_id"] for r in metrics if r["changed"]],
            "changed_evidence_queries": sum(bool(r["changed_evidence_channels"]) for r in metrics)}


def synthetic_videos(media):
    result = []
    for i in range(12):
        rng = np.random.default_rng(8300 + i)
        rate = 16000
        wav = media / f"input-{i:02}.wav"
        with wave.open(str(wav), "wb") as writer:
            writer.setparams((1, 2, rate, 0, "NONE", ""))
            for _ in range(30):
                pcm = np.zeros(10 * rate)
                for start in range(0, 148000, 1600):
                    length = int(rng.integers(3200, 7200))
                    hz = rng.uniform(200, 4200)
                    t = np.arange(length) / rate
                    pcm[start:start + length] += np.sin(2 * np.pi * (hz * t + rng.uniform(-250, 250) * t*t)) * np.hanning(length)
                writer.writeframes((pcm * 23000 / max(1, np.max(np.abs(pcm)))).astype("<i2").tobytes())
        name = f"video{i:02}.mp4"
        result.append(event(name))
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-filter_threads", "2", "-f", "lavfi", "-i",
                        "testsrc2=s=320x180:r=2:d=300", "-i", wav, "-vf",
                        f"hue=h={i*27}+12*t:s=1,drawbox=x={i*11}:y=14:w=21:h=41:color=orange:t=fill",
                        "-threads", "2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "24", "-c:a", "aac",
                        "-b:a", "40k", media / name], check=True)
    return result


def synthetic_images(media):
    result = []
    for i in range(1000):
        rng = np.random.default_rng(29200 + i)
        grid = rng.integers(0, 256, (18, 24, 3), dtype=np.uint8)
        image = Image.fromarray(grid).resize((640, 480), Image.Resampling.BICUBIC)
        draw = ImageDraw.Draw(image)
        for _ in range(20):
            x, y = (int(k) for k in rng.integers([0, 0], [580, 420]))
            color = tuple(int(k) for k in rng.integers(0, 256, 3))
            draw.ellipse((x, y, x+40, y+55), fill=color)
        name = f"image{i:04}.jpg"
        image.save(media / name, quality=91)
        result.append(event(name))
    return result


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("known", "scale", "retained"))
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--fixtures", type=Path)
    parser.add_argument("--baseline", type=Path)
    parser.add_argument("--reuse-indexes", type=Path, help="query writable copies of a prior known run's catalogs")
    parser.add_argument("--query-decoder", choices=("auto", "software", "videotoolbox"))
    parser.add_argument("--synthetic-root", type=Path, help="reuse the generated 12 videos and 1,000 images read-only")
    args = parser.parse_args()
    output = local_output(args.output)
    output.mkdir(mode=0o700, parents=True)
    settings = Settings.load(args.config)
    if args.query_decoder:
        settings = replace(settings, query_decoder=args.query_decoder)
    summary = {}

    def save(name, result):
        summary[name] = result
        atomic_json(output / "summary.json", summary)
        print(name, flush=True)

    if args.action == "scale":
        media = args.synthetic_root or output / "synthetic"
        if args.synthetic_root is None:
            media.mkdir()
            videos, images = synthetic_videos(media), synthetic_images(media)
        else:
            videos = [event(f"video{i:02}.mp4") for i in range(12)]
            images = [event(f"image{i:04}.jpg") for i in range(1000)]
        save("empty", build(output / "empty", media, [], settings))
        save("video", build(output / "video", media, videos, settings))
        save("image", build(output / "image", media, images, settings))
        assert summary["video"]["stats"]["media_seconds"] == 3600
        assert summary["image"]["stats"]["indexed_count"] == 1000
        return

    if args.fixtures is None or args.baseline is None:
        parser.error("known and retained runs require fixtures and baseline paths")
    root = args.fixtures / "private"
    if args.action == "retained":
        settings = replace(settings, retain_thumbnails=True, retain_audio_wav=True)
    for split in ("calibration", "holdout"):
        references = [r for r in rows(root / "truth.jsonl") if r["split"] == split and r["role"] == "reference"]
        previous = args.baseline / split
        directory = output / split
        directory.mkdir()
        events = [event(r["id"], r["path"]) for r in references]
        if args.reuse_indexes:
            shutil.copytree(args.reuse_indexes / split / "catalog", directory / "catalog")
            indexed = {"reused": True, "disk_bytes": disk(directory / "catalog")}
        else:
            indexed = build(directory / "catalog", root, events, settings)
        inspected = query(directory / "catalog", root, rows(previous / "queries.jsonl"), settings,
                          rows(previous / "warm.jsonl"), directory)
        save(split, {"index": indexed, "warm": inspected})
        if args.action == "known" and not args.reuse_indexes:
            for kind in ("video", "image"):
                only_kind = [event(r["id"], r["path"]) for r in references if r["kind"] == kind]
                save(f"{split}_{kind}", build(directory / kind, root, only_kind, settings))
            save(f"{split}_backcheck_off", build(directory / "backcheck-off", root, events,
                                                  replace(settings, build_relations=False)))


if __name__ == "__main__":
    main()
