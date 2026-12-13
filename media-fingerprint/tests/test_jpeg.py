"""JPEG XL byte equivalence, two directions, proof limits and safe fallbacks."""

from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

from mfp.catalog import Catalog
from mfp.common import Settings, digest_file
from mfp.jpeg import reconstruct_jpeg
from mfp.matcher import Matcher


class JPEGTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory(prefix="mfp-jxl-case-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.media = self.root / "media"
        self.media.mkdir()
        for name, seed in (("a", 392), ("b", 992)):
            rng = np.random.default_rng(seed)
            base = rng.integers(20, 235, (180, 240, 3), dtype=np.uint8)
            Image.fromarray(base).save(self.media / f"{name}.jpg", quality=93)
            self.encode(f"{name}.jpg", f"{name}.jxl")
            if name == "a":
                Image.fromarray(base).save(self.media / "pixel.png")
                base[22:105, 48:165] = rng.integers(0, 255, (83, 117, 3), dtype=np.uint8)
                Image.fromarray(base).save(self.media / "burst.jpg", quality=92)
                self.encode("burst.jpg", "burst.jxl")
                self.encode("pixel.png", "pixels.jxl")
        jxl = self.media / "a.jxl"
        (self.media / "damaged.jxl").write_bytes(jxl.read_bytes()[:100])
        (self.media / "bad_data.jxl").write_bytes(b"Not JPEG XL")

    def encode(self, src, dst):
        subprocess.run(
            ["cjxl", self.media / src, self.media / dst, "-d", "0", "-e", "3", "--num_threads=2"],
            check=True, capture_output=True,
        )

    def test_two_directions_multiple_sources_and_opaque_ids(self):
        with Catalog(self.root / "catalog", Settings()) as catalog:
            catalog.apply(self.media, [event("jpeg-A", "a.jpg"), event("jxl-B", "b.jxl")])
            matcher = Matcher(catalog)
            for query, ident, src, dest in (("a.jxl", "jpeg-A", "jpeg", "jxl"),
                                            ("b.jpg", "jxl-B", "jxl", "jpeg")):
                result = matcher.query(self.media, "query", query)
                self.assertEqual(result["accepted_media_ids"], [ident])
                c, = result["candidates"]
                proof = c["evidence"]["jpeg_reconstruction"]
                self.assertEqual((proof["source_format"], proof["query_format"]), (src, dest))
                self.assertTrue(proof["jpeg_sha256_equal"])
                self.assertEqual((c["relation"], c["direction"], c["mappings"]), ("same_asset", "same_image", []))
            (self.media / "b.jxl").rename(self.media / "renamed.jxl")
            change, _ = catalog.apply(self.media, [event("jxl-B", "renamed.jxl")])
            self.assertEqual(change[0]["status"], "renamed")
            self.assertEqual(matcher.query(self.media, "proof", "b.jpg")["accepted_media_ids"], ["jxl-B"])
            shutil.copyfile(self.media / "a.jxl", self.media / "renamed.jxl")
            catalog.apply(self.media, [event("jxl-B", "renamed.jxl")])
            stale = matcher.query(self.media, "old", "b.jpg")
            self.assertEqual(stale["stages"]["jpeg_reconstruction"]["status"], "no_exact_cross_format_match")
            self.assertNotIn("jxl-B", stale["accepted_media_ids"])

    def test_damaged_pixels_burst_different_and_backfill(self):
        with Catalog(self.root / "catalog", Settings()) as catalog:
            catalog.apply(self.media, [event("jpeg-A", "a.jpg"), event("jxl-B", "b.jxl")])
            matcher = Matcher(catalog)
            for name in ("pixels.jxl", "burst.jxl", "damaged.jxl", "bad_data.jxl"):
                result = matcher.query(self.media, "negative", name)
                self.assertFalse(any("jpeg_reconstruction" in x["evidence"] for x in result["candidates"]), name)
                if name != "pixels.jxl":
                    self.assertNotIn("jpeg-A", result["accepted_media_ids"], name)
            self.assertEqual(matcher.query(self.media, "ordinary", "pixels.jxl")["stages"]["jpeg_reconstruction"]
                             ["status"], "jpeg_reconstruction_not_available")
            with catalog.db:
                catalog.db.execute("DELETE FROM jpeg_reconstruction WHERE media_id='jxl-B'")
            rows, run = catalog.apply(self.media, [event("jxl-B", "b.jxl")])
            self.assertEqual(rows[0]["status"], "unchanged")
            self.assertEqual(run["faiss_checkpoints_written"], 0)
            self.assertEqual(matcher.query(self.media, "migration", "b.jpg")["accepted_media_ids"], ["jxl-B"])

    def test_proof_not_taken_when_source_version_or_resource_limits_fail(self):
        jxl = self.media / "a.jxl"
        expected = digest_file(jxl)
        self.assertEqual(reconstruct_jpeg(self.media, jxl, "0" * 64, self.root)[1],
                         "jpeg_reconstruction_source_changed")
        self.assertEqual(reconstruct_jpeg(self.media, jxl, expected, self.root)[0], digest_file(self.media / "a.jpg"))
        with patch("mfp.jpeg.MAX_BYTES", 12):
            self.assertEqual(reconstruct_jpeg(self.media, jxl, expected, self.root)[1],
                             "jpeg_reconstruction_input_limit")
        with patch("mfp.jpeg.shutil.which", return_value=None):
            self.assertEqual(reconstruct_jpeg(self.media, jxl, expected, self.root)[1],
                             "jpeg_reconstruction_tool_unavailable")
        external = self.root / "external.jxl"
        shutil.copyfile(jxl, external)
        (self.media / "escape.jxl").symlink_to(external)
        self.assertIsNone(reconstruct_jpeg(self.media, self.media / "escape.jxl", expected, self.root)[0])
        self.assertEqual(list(self.root.glob("jpeg-proof-*")), [])


def event(ident, path):
    return {"schema_version": 1, "op": "upsert", "media_id": ident, "path": path}


if __name__ == "__main__":
    unittest.main()
