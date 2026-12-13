"""Synthetic long-asset memory, batched commit and crash-recovery acceptance."""

import argparse
import json
import os
from pathlib import Path
import resource
import subprocess
import sys

import faiss
import numpy as np
from PIL import Image

MODULE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MODULE))
from mfp.catalog import Catalog
from mfp.common import Settings, atomic_json, local_output
from mfp.matcher import Matcher


def ff(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", *args], check=True, capture_output=True)


def event(ident, path):
    return {"schema_version": 1, "op": "upsert", "media_id": ident, "path": path}


def synthetic(directory, seconds):
    ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=25", "-t", str(seconds),
       "-vf", "drawbox=x=40:y=25:w=44:h=65:color=orange:t=fill:enable='between(t,17,26)'",
       "-c:v", "libx264", "-g", "50", "-preset", "veryfast", "-crf", "24", "-threads", "2",
       directory / "long.mp4")
    ff("-ss", "18", "-i", directory / "long.mp4", "-t", "7", "-c:v", "libx264", "-threads", "2",
       directory / "clip.mp4")
    for name, seed in (("a", 7133), ("b", 3257), ("replacement", 317)):
        pixels = np.random.default_rng(seed).integers(0, 256, (210, 280, 3), dtype=np.uint8)
        Image.fromarray(pixels).save(directory / f"{name}.png")


def abrupt(root, catalog, config):
    script = """
import json, os, sys
from mfp.catalog import Catalog
from mfp.common import Settings
with Catalog(sys.argv[1], Settings.load(sys.argv[2])) as catalog:
    catalog._sync_indexes = lambda: os._exit(78)
    catalog.apply(sys.argv[3], [json.loads(sys.argv[4])])
"""
    child = subprocess.run([sys.executable, "-B", "-c", script, catalog, config, root,
                            json.dumps(event("A", "replacement.png"))], cwd=MODULE, capture_output=True)
    if child.returncode != 78:
        raise RuntimeError(f"interrupted process did not reach the checkpoint boundary: {child.returncode}")


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--seconds", type=int, default=180)
    args = parser.parse_args()
    if args.seconds < 30:
        parser.error("use at least 30 seconds")
    output = local_output(args.output)
    output.mkdir(mode=0o700, parents=True)
    media = output / "synth"
    media.mkdir()
    synthetic(media, args.seconds)
    config = args.config.resolve()
    settings = Settings.load(config)
    directory = output / "catalog"
    items = [event("LONG", "long.mp4"), event("A", "a.png"), event("B", "b.png")]
    with Catalog(directory, settings) as catalog:
        changes, stats = catalog.apply(media, items)
        assert all(row["status"] == "indexed" for row in changes)
        assert stats["faiss_checkpoints_written"] == 1 and stats["generation"] == 3
        assert 0 < stats["peak_feature_batch"] <= settings.model_batch
        count = catalog.db.execute("SELECT count(*) FROM frames WHERE media_id='LONG'").fetchone()[0]
        assert count == args.seconds * settings.fps
        before = int(catalog.state("generation"))
        old_id = catalog.db.execute("SELECT id FROM frames WHERE media_id='A'").fetchone()[0]
        query = Matcher(catalog).query(media, "clip", "clip.mp4")
        assert query["accepted_media_ids"] == ["LONG"], query["decision"]
    abrupt(media, directory, config)
    manifest = directory / "faiss.json"
    assert json.loads(manifest.read_text())["generation"] == before
    with Catalog(directory, settings) as catalog:
        assert int(catalog.state("generation")) == before + 1
        _, repaired = catalog.apply(media, [])
        remaining = set(map(int, faiss.vector_to_array(catalog._pdq.id_map)))
        assert old_id not in remaining
        replacement = catalog.db.execute("SELECT id FROM frames WHERE media_id='A'").fetchone()[0]
        assert replacement in remaining
        if settings.sscd_weight:
            embeddings = set(map(int, faiss.vector_to_array(catalog._sscd.id_map)))
            assert replacement in embeddings and old_id not in embeddings
        same, replay = catalog.apply(media, [items[0], event("A", "replacement.png"), items[2]])
        assert all(row["status"] == "unchanged" for row in same)
        assert replay["generation"] == before + 1 and replay["faiss_checkpoints_written"] == 0
    meta = {
        "schema_version": 1, "device": settings.device, "threads": settings.threads,
        "synthetic_seconds": args.seconds, "retained_long_frames": count, "model_batch": settings.model_batch,
        "index": stats, "query_clip": query, "repair": repaired, "idempotent": replay,
        "host_and_model_peak_rss_raw": {
            "host": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
            "child": resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss,
            "unit": "bytes" if sys.platform == "darwin" else "KiB",
        },
    }
    atomic_json(output / "summary.json", meta)
    print(f"{args.seconds}s, {count} frames, peak batch {stats['peak_feature_batch']}, one checkpoint; replay verified")


if __name__ == "__main__":
    main()
