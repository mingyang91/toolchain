"""Local CLI, schema, ID and replay regression tests."""

import json
from contextlib import contextmanager
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

import numpy as np
from PIL import Image
from jsonschema import Draft202012Validator

from mfp.catalog import Catalog
from mfp.common import Settings
from mfp.media import Frame, HardwareDecodeError, decode_local, indexed_frames, open_local
from mfp.visual import trim_matte


MODULE = Path(__file__).resolve().parents[1]


class CatalogTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        schema = json.loads((MODULE / "schemas" / "v1.schema.json").read_text())
        Draft202012Validator.check_schema(schema)
        cls.validator = Draft202012Validator(schema)

    def setUp(self):
        self.temp = TemporaryDirectory(prefix="mfp-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.media = self.root / "media"
        self.media.mkdir()
        self.catalog = self.root / "catalog"
        image(self.media / "first.png", 17)
        image(self.media / "next.png", 34)

    def cli(self, *args):
        command = [sys.executable, "-B", "-m", "mfp", "--catalog", self.catalog, *args]
        proc = subprocess.run(command, cwd=MODULE, text=True, capture_output=True, check=True)
        rows = [json.loads(line) for line in proc.stdout.splitlines()]
        for row in rows:
            self.validator.validate(row)
        return rows

    def apply(self, *items):
        manifest = self.root / "upserts.jsonl"
        manifest.write_text("".join(json.dumps({"schema_version": 1, **item}) + "\n" for item in items))
        metadata = self.root / "index-run.json"
        for item in items:
            self.validator.validate({"schema_version": 1, **item})
        result = self.cli("apply", "--root", self.media, "--input", manifest, "--metadata", metadata)
        self.validator.validate(json.loads(metadata.read_text()))
        return result

    def lookup(self, name):
        return self.cli("query", "--root", self.media, "--id", "probe", "--path", name)[0]

    def test_stable_ids_update_delete_and_repair(self):
        shutil.copyfile(self.media / "first.png", self.media / "same.png")
        a, b = "opaque-id α", "opaque-id b"
        self.assertEqual([r["status"] for r in self.apply(
            {"media_id": a, "op": "upsert", "path": "first.png"},
            {"media_id": b, "op": "upsert", "path": "same.png"},
        )], ["indexed", "indexed"])
        self.assertEqual(set(self.lookup("first.png")["accepted_media_ids"]), {a, b})
        (self.media / "same.png").rename(self.media / "renamed.png")
        self.assertEqual(self.apply({"media_id": b, "op": "upsert", "path": "renamed.png"})[0]["status"], "renamed")
        self.assertEqual(self.apply({"media_id": b, "op": "upsert", "path": "renamed.png"})[0]["status"], "unchanged")
        shutil.copyfile(self.media / "next.png", self.media / "renamed.png")
        self.assertEqual(self.apply({"media_id": b, "op": "upsert", "path": "renamed.png"})[0]["status"], "indexed")
        self.assertEqual(self.lookup("first.png")["accepted_media_ids"], [a])
        self.assertEqual(self.lookup("next.png")["accepted_media_ids"], [b])
        (self.catalog / "faiss.json").write_text("{invalid")
        self.cli("repair")
        self.assertEqual(self.lookup("next.png")["accepted_media_ids"], [b])
        self.apply({"media_id": a, "op": "delete"})
        self.assertNotIn(a, [c["media_id"] for c in self.lookup("first.png")["candidates"]])
        self.assertEqual(self.apply({"media_id": a, "op": "delete"})[0]["status"], "unchanged")

    def test_directory_rename_rebind_and_local_failure(self):
        bad = self.media / "broken.jpg"
        bad.write_bytes(b"not an image")
        meta = self.root / "directory-run.json"
        first = self.cli("index-dir", "--root", self.media, "--metadata", meta)
        self.validator.validate(json.loads(meta.read_text()))
        self.assertEqual(next(x["status"] for x in first if x["path"] == "broken.jpg"), "failed")
        row = next(x for x in first if x["path"] == "first.png")
        stable = row["media_id"]
        (self.media / "first.png").rename(self.media / "moved.png")
        self.assertEqual(self.apply({"media_id": stable, "op": "upsert", "path": "moved.png"})[0]["status"], "renamed")
        second = self.cli("index-dir", "--root", self.media, "--prune")
        self.assertEqual(next(x for x in second if x["path"] == "moved.png")["media_id"], stable)
        bad.unlink()
        self.assertTrue(any(x["status"] == "deleted" for x in self.cli("index-dir", "--root", self.media, "--prune")))

    def test_schema_rejects_wrong_fields_and_missing_failure_reason(self):
        for row in (
            {"schema_version": 1, "media_id": "x", "op": "upsert", "path": "../escape.jpg"},
            {"schema_version": 1, "media_id": "x", "status": "failed", "media_seconds": 0, "input_bytes": 0},
            {"schema_version": 2, "query_id": "x", "path": "x.jpg"},
            {"schema_version": 1, "query_id": "x", "path": "x.jpg", "expected_relation": "partial"},
        ):
            self.assertFalse(self.validator.is_valid(row), row)
        positive = self.lookup("first.png")
        positive["network"] = {"protocol": "range", "request_count": 0}
        self.assertFalse(self.validator.is_valid(positive))

    def test_video_pts_rotation_av1_and_jxl(self):
        plain, rotated, av1 = (self.media / name for name in ("plain.mp4", "rotated.mp4", "av1.mp4"))
        ff("-f", "lavfi", "-i", "testsrc2=s=256x144:r=25", "-t", "2",
           "-c:v", "libx264", "-threads", "2", plain)
        ff("-display_rotation", "90", "-i", plain, "-c", "copy", rotated)
        ff("-i", plain, "-c:v", "libsvtav1", "-preset", "10", "-svtav1-params", "lp=2", av1)
        video = decode_local(plain, Settings())
        turned = decode_local(rotated, Settings())
        decoded = decode_local(av1, Settings())
        self.assertEqual(video.duration, 2000)
        self.assertEqual([x.pts for x in video.frames], [0, 520, 1000, 1520])
        self.assertEqual(turned.frames[0].image.shape, (256, 144, 3))
        self.assertTrue(np.array_equal(np.rot90(video.frames[0].image), turned.frames[0].image))
        self.assertEqual(len(decoded.frames), 4)
        jpeg, jxl = self.media / "source.jpg", self.media / "source.jxl"
        Image.open(self.media / "first.png").save(jpeg, quality=93)
        subprocess.run(["cjxl", jpeg, jxl, "--num_threads=2"], capture_output=True, check=True)
        source = decode_local(jpeg, Settings())
        restored = decode_local(jxl, Settings())
        self.assertEqual(restored.duration, 0)
        self.assertTrue(np.array_equal(source.frames[0].image, restored.frames[0].image))

    def test_static_sample_keeps_time(self):
        media = self.media / "still.mp4"
        ff("-f", "lavfi", "-i", "color=blue:s=96x96:r=25", "-t", "3", "-threads", "2", media)
        decoded = decode_local(media, Settings())
        self.assertEqual([(frame.pts, frame.until) for frame in decoded.frames], [(0, 3000)])

    def test_reference_seek_keeps_exact_50fps_pts_in_a_long_gop(self):
        media = self.media / "long-gop.mp4"
        ff("-f", "lavfi", "-i", "testsrc2=s=160x96:r=50:d=10", "-c:v", "libx264",
           "-g", "500", "-x264-params", "scenecut=0", "-threads", "2", media)
        settings = Settings(query_decoder="software")
        original = {frame.pts: frame.image for frame in decode_local(media, settings).frames}
        seeks = []

        class Observed:
            def __init__(self, container):
                self.container = container

            def __getattr__(self, name):
                return getattr(self.container, name)

            def seek(self, time, **kwargs):
                seeks.append(time)
                return self.container.seek(time, **kwargs)

        @contextmanager
        def observe(*args):
            with open_local(*args) as container:
                yield Observed(container)

        with media.open("rb") as source, patch("mfp.media.open_local", observe):
            chosen = indexed_frames(source, media, "video", [5000, 8500], settings, nearby=[2000, 6000])
        self.assertEqual(len(seeks), 1)
        self.assertEqual(set(chosen), {2000, 5000, 6000, 8500})
        self.assertTrue(all(np.array_equal(image, original[pts]) for pts, image in chosen.items()))

    def test_reference_parallel_reads_keep_points_across_gops(self):
        media = self.media / "gops.mp4"
        ff("-f", "lavfi", "-i", "testsrc2=s=160x96:r=50:d=6", "-c:v", "libx264",
           "-g", "100", "-x264-params", "scenecut=0", "-threads", "2", media)
        settings = Settings(query_decoder="software")
        original = {frame.pts: frame.image for frame in decode_local(media, settings).frames}
        second = Mock(side_effect=lambda: media.open("rb"))
        with media.open("rb") as source:
            chosen = indexed_frames(source, media, "video", [500, 2500, 4500, 5500], settings, second_source=second)
        second.assert_called_once_with()
        self.assertEqual(set(chosen), {500, 2500, 4500, 5500})
        self.assertTrue(all(np.array_equal(image, original[pts]) for pts, image in chosen.items()))

    def test_fast_matte_keeps_original_pixel_threshold_and_extent(self):
        rng = np.random.default_rng(2704)
        image = rng.integers(4, 255, (360, 640, 3), dtype=np.uint8)
        image[:18] = image[-12:] = 23
        image[:, :8] = image[:, -11:] = 23
        image[17, 11:25] = 24
        dark = image.max(axis=2) < 24
        rows = np.flatnonzero(dark.mean(axis=1) < .985)
        cols = np.flatnonzero(dark.mean(axis=0) < .985)
        self.assertTrue(np.array_equal(trim_matte(image), image[rows[0]:rows[-1] + 1, cols[0]:cols[-1] + 1]))

    def test_hardware_failure_restarts_after_a_spooled_batch(self):
        video = self.media / "video.mp4"
        ff("-f", "lavfi", "-i", "testsrc2=s=160x96:r=25:d=2", "-threads", "2", video)
        cover = np.zeros((96, 160, 3), dtype=np.uint8)
        calls = []

        def crash(path, settings, *, consume, hardware=False):
            calls.append(hardware)
            if hardware:
                consume(Frame(100000, 100500, cover))
                raise HardwareDecodeError("videotoolbox_test_failure")
            return decode_local(path, settings, consume=consume)

        settings = Settings(index_decoder="videotoolbox_av1", model_batch=1)
        with Catalog(self.catalog, settings) as catalog, patch("mfp.catalog.decode_local", side_effect=crash):
            rows, meta = catalog.apply(self.media, [
                {"schema_version": 1, "op": "upsert", "media_id": "same-id", "path": video.name},
            ])
            self.validator.validate(rows[0])
            self.assertEqual(calls, [True, False])
            self.assertEqual(rows[0]["decoder"]["used"], "software")
            self.assertEqual(meta["decoder_fallbacks"], {"videotoolbox_test_failure": 1})
            self.assertEqual([r[0] for r in catalog.db.execute("SELECT pts FROM frames ORDER BY pts")],
                             [0, 520, 1000, 1520])
            self.assertFalse(list(catalog.staging.iterdir()))


def image(path, seed):
    pixels = np.random.default_rng(seed).integers(0, 256, size=(240, 320, 3), dtype=np.uint8)
    Image.fromarray(pixels).save(path)


def ff(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-hide_banner", "-v", "error", *args], capture_output=True, check=True)


if __name__ == "__main__":
    unittest.main()
