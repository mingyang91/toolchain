"""Catalog revision, independent reports, source manifests and local request entry points."""

from dataclasses import replace
from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from jsonschema import Draft202012Validator
import numpy as np
from PIL import Image

from mfp.catalog import Catalog
from mfp.common import Settings, digest_file
from mfp.file_bytes import CHUNK
from mfp.matcher import Matcher
from mfp.probes import execute
from mfp.relations import Backcheck, edge_row, export
from mfp.visual import Unavailable


MODULE = Path(__file__).resolve().parents[1]


def event(ident, path=None, *, revision=None, digest=None):
    row = {"schema_version": 2 if revision else 1, "media_id": ident, "op": "upsert" if path else "delete"}
    if path:
        row["path"] = path
    if revision:
        row["revision"] = revision
        if path:
            row["sha256"] = digest
    return row


class RelationTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory(prefix="mfp-rel-tests-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.media = self.root / "media"
        self.media.mkdir()
        self.catalog = self.root / "catalog"
        self.settings = Settings(query_decoder="software")
        self.a, self.b = self.media / "a.png", self.media / "b.png"
        for seed, path in enumerate((self.a, self.b)):
            rng = np.random.default_rng(9182 + seed)
            Image.fromarray(rng.integers(0, 256, (300, 400, 3), np.uint8)).save(path)

    def cli(self, *args, data=None, expected=0):
        cli = [sys.executable, "-B", "-m", "mfp", "--catalog", self.catalog]
        run = subprocess.run([*cli, *args], cwd=MODULE, text=True, capture_output=True, input=data, timeout=30)
        self.assertEqual(run.returncode, expected, run.stderr)
        return [json.loads(line) for line in run.stdout.splitlines()]

    def manifest(self, name, rows):
        path = self.root / name
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))
        return path

    def validate(self, name, rows):
        schema = json.loads((MODULE / "schemas" / name).read_text())
        Draft202012Validator.check_schema(schema)
        validator = Draft202012Validator(schema)
        for row in rows:
            validator.validate(row)

    def test_many_exact_aliases_ordering_revisions_and_separate_stdout(self):
        digests = [digest_file(path) for path in (self.a, self.b)]
        events = [event(f"item-{i}", "a.png", revision=1, digest=digests[0]) for i in range(8)]
        self.validate("catalog-events.v2.schema.json", events)
        self.manifest("initial", events)
        receipts = self.cli("apply-revisions", "--root", self.media, "--input", self.root / "initial")
        self.validate("v1.schema.json", receipts)
        self.assertEqual([r["status"] for r in receipts], ["indexed"] * 8)
        header, *edges = self.cli("relations")
        self.validate("relations.v1.schema.json", [header, *edges])
        self.assertEqual((header["status"], header["unfinished_assets"], len(edges)), ("ready", 0, 28))
        self.assertTrue(all(r["relation"] == "byte_identical" and r["direction"] == "symmetric" and
                            r["evidence"] == {"content_sha256_equal": True} and r["mappings"] == [] for r in edges))
        _, group = self.cli("duplicate-groups")
        self.validate("relations.v1.schema.json", [group])
        self.assertEqual([m["media_id"] for m in group["members"]], [f"item-{i}" for i in range(8)])
        self.assertEqual(group["direct_edge_ids"], [r["edge_id"] for r in edges])
        with Catalog(self.catalog, self.settings) as catalog, patch("mfp.catalog.decode_local", side_effect=AssertionError):
            redo, meta = catalog.apply(self.media, events, ordered=True)
            self.assertEqual({r["status"] for r in redo}, {"unchanged"})
            self.assertEqual(meta["faiss_checkpoints_written"], 0)
        renamed = self.media / "renamed.png"
        shutil.copyfile(self.a, renamed)
        updates = [event("item-0", renamed.name, revision=2, digest=digests[0]),
                   event("item-1", "b.png", revision=2, digest=digests[1]),
                   event("item-1", revision=3), events[0], events[1], event("item-2")]
        with Catalog(self.catalog, self.settings) as catalog:
            changed, _ = catalog.apply(self.media, updates[:-1], ordered=True)
            guarded, _ = catalog.apply(self.media, updates[-1:])
            self.assertEqual([r["status"] for r in changed], ["renamed", "indexed", "deleted", "unchanged", "unchanged"])
            self.assertEqual(guarded[0]["reason"], "source_revision_required")
            self.assertIsNone(catalog.asset("item-1"))
            remaining = list(export(catalog))[1:]
            self.assertEqual(len(remaining), 21)
            self.assertEqual({r["edge_id"] for r in remaining},
                             {r["edge_id"] for r in edges if "item-1" not in (r["a"]["media_id"], r["b"]["media_id"])})

    def test_crash_and_repair_preserve_current_evidence(self):
        first = event("a", "a.png")
        with Catalog(self.catalog, self.settings) as catalog:
            catalog.apply(self.media, [first])
            with patch.object(catalog, "_sync_indexes", side_effect=InterruptedError):
                with self.assertRaises(InterruptedError):
                    catalog.apply(self.media, [event("b", "a.png")])
            header, = list(export(catalog))
            self.assertEqual((header["status"], header["faiss_status"], header["pending_assets"]), ("incomplete", "stale", 1))
        with Catalog(self.catalog, self.settings) as catalog, patch("mfp.catalog.decode_local", side_effect=AssertionError):
            _, meta = catalog.apply(None, [])
            self.assertEqual(meta["backcheck"]["checked_assets"], 1)
            header, edge = list(export(catalog))
            self.assertEqual((header["status"], edge["relation"]), ("ready", "byte_identical"))
            with patch.object(Backcheck, "check", side_effect=ValueError):
                catalog.apply(self.media, [event("b")])
            self.assertEqual(list(export(catalog))[0]["relation_count"], 0)
            self.assertFalse(list(catalog.staging.iterdir()))

    def test_group_keeps_only_direct_edges(self):
        settings = replace(self.settings, build_relations=False)
        with Catalog(self.catalog, settings) as catalog:
            catalog.apply(self.media, [event(ident, "a.png") for ident in ("A", "B", "C", "D")])
            checker = Backcheck(catalog, self.media)
            a, b, c, d = [catalog.relation_asset(ident) for ident in ("A", "B", "C", "D")]
            with catalog.db:
                checker.save(edge_row(a, b, "content_equivalent", "symmetric", [], {"pdq": {}}, "verified_visual"))
                checker.save(edge_row(b, c, "content_equivalent", "symmetric", [], {"pdq": {}}, "verified_visual"))
                checker.save(edge_row(c, d, "same_audio_visual_unverified", "symmetric", [], {"pcm_sha256": True}, "audio_only"))
            header, group = list(export(catalog, groups=True))
            self.assertEqual(header["status"], "disabled")
            self.assertEqual([m["media_id"] for m in group["members"]], ["A", "B", "C"])
            self.assertEqual(len(group["direct_edge_ids"]), 2)
            self.assertEqual([(r["a"]["media_id"], r["b"]["media_id"]) for r in list(export(catalog))[1:]],
                             [("A", "B"), ("B", "C"), ("C", "D")])

    def test_prefix_collision_and_query_stdio_sees_another_writer(self):
        # A valid still can have trailing application data. Same prefix and size do not prove equality.
        small = self.media / "small.png"
        Image.new("RGB", (50, 50), (185, 59, 38)).save(small)
        origin = small.read_bytes() + bytes(CHUNK)
        first, second = self.media / "app-1.png", self.media / "app-2.png"
        first.write_bytes(origin + b"first")
        second.write_bytes(origin + b"later")
        with Catalog(self.catalog, self.settings) as catalog:
            _, meta = catalog.apply(self.media, [event("one", first.name)])
            self.assertEqual(meta["fingerprints_reused"], 0)
            row = Matcher(catalog).query(self.media, "pending", second.name)
            self.assertEqual(row["stages"]["byte_probe"]["coarse_candidates"], 1)
            self.assertFalse(any("content_sha256" in candidate["evidence"] for candidate in row["candidates"]))
        cmd = [sys.executable, "-B", "-m", "mfp", "--catalog", self.catalog, "query-stdio"]
        with subprocess.Popen(cmd, cwd=MODULE, text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as stream:
            def request(**conditions):
                row = {"schema_version": 1, "request_id": "probe", "op": "shallow", **conditions}
                stream.stdin.write(json.dumps(row) + "\n")
                stream.stdin.flush()
                answer = json.loads(stream.stdout.readline())
                self.validate("probes.v1.schema.json", [row, answer])
                return [c["media_id"] for c in answer["candidates"]]

            self.assertEqual(request(size_bytes=first.stat().st_size), ["one"])
            self.cli("apply", "--root", self.media, "--input", self.manifest("second", [event("two", second.name)]))
            prefix = sha256(origin[:CHUNK]).hexdigest()
            self.assertEqual(request(prefix_sha256=prefix), ["one", "two"])
            self.assertEqual(request(prefix_sha256=prefix, size_bytes=second.stat().st_size), ["one", "two"])
            self.assertEqual(request(sha256=digest_file(second)), ["two"])
            self.assertEqual(request(sha256=digest_file(second), size_bytes=second.stat().st_size + 1), [])
            stream.stdin.close()
            self.assertEqual(stream.wait(timeout=5), 0)

    def test_source_manifest_keeps_distinct_roots_and_wrong_revision_closed(self):
        original = self.root / "archive"
        original.mkdir()
        shutil.copyfile(self.a, original / "renamed.png")
        query = self.media / "query.png"
        Image.open(self.a).transpose(Image.Transpose.FLIP_LEFT_RIGHT).save(query)
        digest = digest_file(self.a)
        source = {"schema_version": 1, "media_id": "img", "revision": 1, "root": str(original),
                  "path": "renamed.png", "size_bytes": self.a.stat().st_size, "sha256": digest, "state": "materialized"}
        self.validate("sources.v1.schema.json", [source])
        with Catalog(self.catalog, self.settings) as catalog:
            catalog.apply(self.media, [event("img", "a.png", revision=1, digest=digest)], ordered=True)
            self.assertEqual(catalog.db.execute("SELECT length(thumb) FROM frames").fetchone()[0], 0)
        absent_root = self.root / "new-staging"
        absent_root.mkdir()
        shutil.copyfile(query, absent_root / "query.png")
        for changes, accepted, reason in (({}, ["img"], None), ({"revision": 2}, [], "reference_source_revision_mismatch"),
                                          ({"state": "placeholder"}, [], "reference_source_placeholder"),
                                          ({"path": "absent.png"}, [], "reference_source_missing"),
                                          ({"path": "foreign.png"}, [], "reference_source_revision_mismatch")):
            if changes.get("path") == "foreign.png":
                (original / "foreign.png").write_bytes(bytes(self.a.stat().st_size))
            with Catalog(self.catalog, self.settings, sources={"img": {**source, **changes}}) as catalog:
                row = Matcher(catalog).query(absent_root, "source-test", query.name)
                self.assertEqual(row["accepted_media_ids"], accepted, row)
                if reason:
                    self.assertIn(reason, row["reasons"])
                    self.assertEqual(row["decision"], "uncertain")
                    self.assertEqual([c["media_id"] for c in row["candidates"]], ["img"])

    def test_reference_cache_rechecks_the_file_after_replacement(self):
        indexed = self.media / "original.bmp"
        replacement = self.media / "replacement.bmp"
        Image.open(self.a).save(indexed)
        Image.open(self.b).save(replacement)
        self.assertEqual(indexed.stat().st_size, replacement.stat().st_size)
        with Catalog(self.catalog, self.settings) as catalog:
            catalog.apply(self.media, [event("image", indexed.name)])
            frame_id, = catalog.db.execute("SELECT id FROM frames").fetchone()
            with catalog.sources.query_sources():
                original = catalog.picture(frame_id, self.media)
                self.assertTrue(np.array_equal(original, catalog.picture(frame_id, self.media)))
                self.assertEqual(len(catalog.sources.opened), 1)
                self.assertEqual(catalog.sources.frame_reads, 1)
                replacement.replace(indexed)
                with self.assertRaisesRegex(Unavailable, "reference_source_revision_mismatch"):
                    catalog.picture(frame_id, self.media)
            self.assertIsNone(catalog.sources.opened)

    def test_source_aliases_are_ordered_and_roles_are_isolated(self):
        archive = self.media / "archive.mp4"
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x100:r=10:d=5",
                        "-threads", "2", "-c:v", "libx264", archive], check=True)
        digest = digest_file(archive)
        digest_key = sha256(b"test opaque upstream identifier").hexdigest()
        key = {"provider": "telegram", "namespace": "file_unique_id", "scope": "global", "id_sha256": digest_key}
        server_key = {**key, "provider": "archive", "namespace": "server_etag_multipart"}
        source_digest = sha256(b"not the archive bytes; synthetic provenance").hexdigest()
        spans = [{"source_ms": [500, 1500], "archive_ms": [0, 1000]},
                 {"source_ms": [3000, 4500], "archive_ms": [1000, 2500]}]
        alias = {"size_bytes": 987654, "sha256": source_digest, "prefix_sha256": "0" * 64,
                 "coverage": "partial", "mappings": spans, "source_keys": [key, server_key]}
        unknown = {"coverage": "unknown", "source_keys": [{**key, "namespace": "camera_sequence"}]}
        first = {**event("arc", archive.name, revision=1, digest=digest), "schema_version": 1,
                 "source_aliases": [alias, unknown]}
        self.validate("catalog-events.v2.schema.json", [first])
        second = {**first, "media_id": "arc2", "source_aliases": [alias]}
        data = self.manifest("alias-in", [first, second])
        output = self.cli("apply", "--root", self.media, "--input", data)
        self.validate("v1.schema.json", output)
        self.assertEqual([r["status"] for r in output], ["indexed", "indexed"])

        def req(**conditions):
            row = {"schema_version": 1, "request_id": "alias", "op": "shallow", **conditions}
            with Catalog(self.catalog, self.settings) as catalog:
                answer = execute(Matcher(catalog), None, row)
            self.validate("probes.v1.schema.json", [row, answer])
            return answer

        hit = req(sha256=source_digest)
        self.assertEqual([(c["media_id"], c["match_role"], c["coverage"], c["mappings"]) for c in hit["candidates"]],
                         [(ident, "source_alias", "partial", spans) for ident in ("arc", "arc2")])
        self.assertEqual(req(source_key=key)["candidates"], hit["candidates"])
        self.assertEqual(req(source_key=server_key)["candidates"], hit["candidates"])
        self.assertNotIn(digest_key, json.dumps(req(source_key=key)))
        self.assertEqual(req(source_key={**key, "scope": "elsewhere"})["total_candidates"], 0)
        self.assertEqual(req(source_key={**key, "provider": "other"})["total_candidates"], 0)
        self.assertEqual(req(source_key={**key, "namespace": "camera_sequence"})["candidates"][0]["coverage"], "unknown")
        self.assertEqual(req(sha256=digest_key)["total_candidates"], 0)
        self.assertEqual([c["match_role"] for c in req(sha256=digest)["candidates"]], ["archive_object", "archive_object"])
        page = req(prefix_sha256="0" * 64, size_bytes=987654, offset=1, limit=1)
        self.assertEqual((page["total_candidates"], page["truncated"], page["candidates"][0]["media_id"]), (2, False, "arc2"))
        with Catalog(self.catalog, self.settings) as catalog:
            before = list(export(catalog))
            replay = {**first, "source_aliases": [unknown, {**alias, "mappings": spans[::-1], "source_keys": [server_key, key]}]}
            self.assertEqual(catalog.apply(self.media, [replay])[0][0]["status"], "unchanged")
            self.assertEqual(catalog.apply(self.media, [{**first, "source_aliases": []}])[0][0]["reason"], "source_revision_conflict")
            update = {**first, "revision": 2, "source_aliases": []}
            self.assertEqual(catalog.apply(self.media, [update])[0][0]["status"], "unchanged")
            self.assertEqual(catalog.apply(self.media, [first])[0][0]["reason"], "stale_source_revision")
            self.assertEqual(list(export(catalog)), before)
            catalog.apply(self.media, [event("arc2", revision=2)], ordered=True)
        self.assertEqual(req(source_key=key)["total_candidates"], 0)

    def test_deep_time_and_byte_axes_with_fresh_faiss_across_processes(self):
        clip = self.media / "clip.mp4"
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=160x100:r=10:d=5",
                        "-threads", "2", "-c:v", "libx264", clip], check=True)
        config = self.root / "cache.toml"
        config.write_text('retain_thumbnails=true\nquery_decoder="software"\n')
        cli = [sys.executable, "-B", "-m", "mfp", "--config", config, "--catalog", self.catalog]

        def ingest(ident):
            data = self.manifest(f"{ident}.jsonl", [event(ident, clip.name)])
            subprocess.run([*cli, "apply", "--root", self.media, "--input", data], check=True, capture_output=True)

        ingest("A")
        with subprocess.Popen([*cli, "query-stdio", "--root", self.media], cwd=MODULE, text=True,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
            def request(item):
                row = {"schema_version": 1, "op": "deep", "request_id": "deep", "fragments": [item]}
                process.stdin.write(json.dumps(row) + "\n")
                process.stdin.flush()
                answer = json.loads(process.stdout.readline())
                self.validate("probes.v1.schema.json", [answer])
                return answer

            a, = request({"path": clip.name, "original_start_ms": 23000})["fragments"]
            self.assertEqual(a["axis"], "original_ms")
            self.assertEqual(a["result"]["accepted_media_ids"], ["A"])
            self.assertEqual(a["result"]["candidates"][0]["mappings"][0]["query_ms"], [23000, 28000])
            ingest("B")
            span = [1024, 1024 + clip.stat().st_size]
            b, = request({"path": clip.name, "byte_span": span})["fragments"]
            self.assertEqual((b["axis"], b["byte_span"], b["original_start_ms"]), ("fragment_ms", span, None))
            self.assertEqual(set(b["result"]["accepted_media_ids"]), {"A", "B"})
            self.assertEqual(b["result"]["candidates"][0]["relation"], "partial")
            self.assertEqual(b["result"]["candidates"][0]["mappings"][0]["query_ms"], [0, 5000])
            self.assertEqual(request({"path": clip.name})["status"], "error")
            broken = self.media / "broken.mp4"
            broken.write_bytes(clip.read_bytes()[-250:])
            self.assertEqual(request({"path": broken.name, "byte_span": [12, 262]})["status"], "error")
            process.stdin.close()
            self.assertEqual(process.wait(timeout=5), 0)


if __name__ == "__main__":
    unittest.main()
