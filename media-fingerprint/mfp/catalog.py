"""SQLite authority, revision journal and recoverable batched FAISS indexes."""

from collections import Counter
from contextlib import ExitStack, contextmanager
import fcntl
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import tempfile
from threading import RLock
from time import perf_counter
from uuid import uuid4

import av
import cv2
import faiss
import numpy as np

from .audio import Audio, pcm_evidence
from . import aliases
from .common import atomic_json, atomic_write, digest_file, fsync_directory, local_output, relative_input
from .file_bytes import probe_file
from .jpeg import JPEG_SUFFIXES, PROOF_VERSION, reconstruct_jpeg
from .media import IMAGE_SUFFIXES, VIDEO_SUFFIXES, HardwareDecodeError, Media, decode_local, extract_audio
from .relations import Backcheck, initialize as initialize_relations
from .sources import SourceReader, identity
from .visual import EMBED_DIM, SSCD, Unavailable, pdq_dihedral, thumbnail, trim_matte


SCHEMA = """
CREATE TABLE IF NOT EXISTS state (
    name TEXT PRIMARY KEY, value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS assets (
    media_id TEXT PRIMARY KEY, path TEXT NOT NULL, digest TEXT, kind TEXT,
    duration INTEGER NOT NULL, input_bytes INTEGER NOT NULL, status TEXT NOT NULL,
    embedding_status TEXT NOT NULL, audio_status TEXT NOT NULL, revision INTEGER
);
CREATE INDEX IF NOT EXISTS asset_digest ON assets(digest, status);
CREATE TABLE IF NOT EXISTS discovered (
    collection TEXT NOT NULL, path TEXT NOT NULL, media_id TEXT NOT NULL UNIQUE,
    PRIMARY KEY(collection, path)
);
CREATE TABLE IF NOT EXISTS frames (
    id INTEGER PRIMARY KEY AUTOINCREMENT, media_id TEXT NOT NULL REFERENCES assets(media_id),
    pts INTEGER NOT NULL, until_ms INTEGER NOT NULL, exposure INTEGER NOT NULL,
    generation INTEGER NOT NULL, pdq BLOB NOT NULL, pdq_quality INTEGER NOT NULL,
    embedding BLOB, thumb BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS frames_media_pts ON frames(media_id, pts);
CREATE INDEX IF NOT EXISTS frames_generation ON frames(generation);
CREATE TABLE IF NOT EXISTS tombstones (id INTEGER PRIMARY KEY, generation INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS audio_revisions (
    revision INTEGER PRIMARY KEY AUTOINCREMENT, media_id TEXT NOT NULL,
    active INTEGER NOT NULL, olaf TEXT NOT NULL, panako TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audio_active ON audio_revisions(active);
CREATE TABLE IF NOT EXISTS jpeg_reconstruction (
    media_id TEXT PRIMARY KEY REFERENCES assets(media_id) ON DELETE CASCADE,
    source_digest TEXT NOT NULL, jpeg_digest TEXT, status TEXT NOT NULL, proof_version INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS jpeg_digest_lookup ON jpeg_reconstruction(jpeg_digest);
CREATE TABLE IF NOT EXISTS asset_decoder (
    media_id TEXT PRIMARY KEY REFERENCES assets(media_id) ON DELETE CASCADE,
    used TEXT NOT NULL, reason TEXT
);
CREATE TABLE IF NOT EXISTS asset_bytes (
    media_id TEXT PRIMARY KEY REFERENCES assets(media_id) ON DELETE CASCADE,
    size INTEGER NOT NULL, head_sha256 TEXT NOT NULL,
    md5 TEXT NOT NULL, sha1 TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS asset_coarse ON asset_bytes(size,head_sha256);
CREATE INDEX IF NOT EXISTS asset_prefix ON asset_bytes(head_sha256,size);
CREATE INDEX IF NOT EXISTS asset_md5 ON asset_bytes(md5,size);
CREATE INDEX IF NOT EXISTS asset_sha1 ON asset_bytes(sha1,size);
CREATE INDEX IF NOT EXISTS asset_audio_rev ON assets(revision);
CREATE INDEX IF NOT EXISTS asset_size ON assets(input_bytes);
"""


class FeatureStage:
    """Spool one asset to a disposable database in bounded frame batches."""

    def __init__(self, catalog):
        self.catalog = catalog
        self.batch = []
        self.embedding_status = "ready" if catalog.settings.sscd_weight else "sscd_not_configured"

    def __enter__(self):
        self.temp = tempfile.TemporaryDirectory(dir=self.catalog.staging, prefix="features-")
        try:
            self.db = sqlite3.connect(Path(self.temp.name) / "rows.sqlite3")
            self.db.execute("PRAGMA journal_mode=OFF")
            self.db.execute("PRAGMA synchronous=OFF")
            self.db.execute("PRAGMA cache_size=-4096")
            self.db.execute("CREATE TABLE staged(pts,end,exposure,pdq,quality,embedding,thumbnail,other_pdq,norm)")
        except BaseException:
            if hasattr(self, "db"):
                self.db.close()
            self.temp.cleanup()
            raise
        return self

    def __exit__(self, *_):
        self.db.close()
        self.temp.cleanup()

    def consume(self, frame):
        self.batch.append(frame)
        if len(self.batch) >= self.catalog.settings.model_batch:
            self.flush()

    def flush(self):
        if not self.batch:
            return
        self.catalog._feature_peak = max(self.catalog._feature_peak, len(self.batch))
        images = [trim_matte(frame.image) for frame in self.batch]
        vectors = None
        if self.embedding_status == "ready":
            try:
                vectors = self.catalog.vision.embed(images)
            except Unavailable as error:
                self.embedding_status = str(error)
        rows = []
        for i, (frame, image) in enumerate(zip(self.batch, images)):
            hashes, quality = pdq_dihedral(image)
            vector = vectors[i] if vectors is not None else None
            rows.append((frame.pts, frame.until, frame.exposure, hashes[0].tobytes(), quality,
                         vector.tobytes() if vector is not None else None,
                         thumbnail(image) if self.catalog.settings.retain_thumbnails or self.catalog.settings.build_relations else b"",
                         hashes[1:].tobytes(), float(np.linalg.norm(vector)) if vector is not None else 0.))
        self.db.executemany("INSERT INTO staged VALUES (?,?,?,?,?,?,?,?,?)", rows)
        self.batch.clear()

    def rows(self):
        return self.db.execute("SELECT * FROM staged ORDER BY rowid")


class Catalog:
    def __init__(self, directory, settings, *, sources=None):
        self.directory = local_output(directory)
        self.directory.mkdir(parents=True, mode=0o700, exist_ok=True)
        self.settings = settings
        self.staging = self.directory / ".staging"
        self.vision = SSCD(settings)
        self.audio = Audio(self.directory, settings)
        self.sources = SourceReader(self, sources)
        self._index_revision = None
        self._feature_peak = 0
        self._reused = 0
        self._pdq, self._sscd = None, None
        self._guard = RLock()
        for name in ("catalog.sqlite3", ".lock", "audio", "olaf", "panako", ".staging"):
            if (self.directory / name).is_symlink():
                raise ValueError("catalog paths cannot be symbolic links")
        self.db = sqlite3.connect(self.directory / "catalog.sqlite3", check_same_thread=False, timeout=60)
        self.db.row_factory = sqlite3.Row
        self.db.execute("PRAGMA foreign_keys=ON")
        cv2.setNumThreads(settings.threads)
        faiss.omp_set_num_threads(settings.threads)
        try:
            with self.lock():
                self.db.execute("PRAGMA journal_mode=WAL")
                self.db.execute("PRAGMA synchronous=FULL")
                self.db.executescript(SCHEMA)
                with self.db:
                    self.db.execute("INSERT OR IGNORE INTO state VALUES ('id', ?)", (uuid4().hex,))
                    self.db.execute("INSERT OR IGNORE INTO state VALUES ('format', '1')")
                    self.db.execute("INSERT OR IGNORE INTO state VALUES ('generation', '0')")
                    self.db.execute("INSERT OR IGNORE INTO state VALUES ('features', ?)", (settings.feature_key(),))
                if self.state("format") != "1" or self.state("features") != settings.feature_key():
                    raise ValueError("catalog format or sampling differs from configuration")
                initialize_relations(self)
                self.db.executescript(aliases.SCHEMA)
                if "aliases" not in {row[1] for row in self.db.execute("PRAGMA table_info(source_events)")}:
                    self.db.execute("ALTER TABLE source_events ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]'")
                (self.directory / "audio").mkdir(mode=0o700, exist_ok=True)
                self.staging.mkdir(mode=0o700, exist_ok=True)
                if self.staging.is_symlink():
                    raise ValueError("catalog staging directory cannot be a symbolic link")
                for pattern in ("features-*", "query-*", "jpeg-proof-*", "backcheck-*"):
                    for abandoned in self.staging.glob(pattern):
                        if abandoned.is_dir() and not abandoned.is_symlink():
                            shutil.rmtree(abandoned)
                for abandoned in self.staging.glob("audio-*.wav"):
                    abandoned.unlink()
                for abandoned in self.directory.glob(".audio-key-*"):
                    if abandoned.is_dir() and not abandoned.is_symlink():
                        shutil.rmtree(abandoned)
                for abandoned in (self.directory / "audio").glob("*.wav"):
                    if abandoned.stem.isdecimal() and self.db.execute(
                        "SELECT 1 FROM audio_revisions WHERE revision=?", (abandoned.stem,),
                    ).fetchone() is None:
                        abandoned.unlink()
        except BaseException:
            self.db.close()
            raise

    def __enter__(self):
        return self

    def __exit__(self, *_):
        try:
            self.vision.close()
        finally:
            self.db.close()

    @contextmanager
    def lock(self):
        with self._guard, (self.directory / ".lock").open("ab") as fd:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield

    def state(self, name):
        return self.db.execute("SELECT value FROM state WHERE name=?", (name,)).fetchone()[0]

    def _bump(self):
        generation = int(self.state("generation")) + 1
        self.db.execute("UPDATE state SET value=? WHERE name='generation'", (str(generation),))
        return generation

    def asset(self, media_id):
        return self.db.execute("SELECT * FROM assets WHERE media_id=?", (media_id,)).fetchone()

    def by_digest(self, digest, *, limit=5):
        return self.db.execute("SELECT * FROM assets WHERE digest=? AND status='ready' ORDER BY media_id LIMIT ?",
                               (digest, limit)).fetchall()

    def coarse_candidates(self, coarse, *, limit=-1):
        return self.db.execute("""SELECT a.* FROM assets a JOIN asset_bytes f USING(media_id)
                               WHERE f.size=? AND f.head_sha256=? AND a.status='ready'
                               ORDER BY a.media_id LIMIT ?""", (*coarse, limit)).fetchall()

    def has_legacy_size(self, size):
        return self.db.execute("""SELECT 1 FROM assets a LEFT JOIN asset_bytes f USING(media_id)
                               WHERE a.input_bytes=? AND a.status='ready' AND f.media_id IS NULL LIMIT 1""",
                               (size,)).fetchone() is not None

    def _put_byte_keys(self, media_id, keys):
        self.db.execute("INSERT OR REPLACE INTO asset_bytes VALUES (?,?,?,?,?)", (media_id, *keys))

    def has_jpeg_assets(self):
        return self.db.execute(
            """SELECT 1 FROM assets WHERE kind='image' AND status='ready'
               AND (lower(path) LIKE '%.jpg' OR lower(path) LIKE '%.jpeg') LIMIT 1"""
        ).fetchone() is not None

    def by_reconstructed_jpeg(self, digest, *, query_is_jxl, limit=5):
        if query_is_jxl:
            return self.db.execute(
                """SELECT * FROM assets WHERE digest=? AND status='ready' AND kind='image'
                   AND (lower(path) LIKE '%.jpg' OR lower(path) LIKE '%.jpeg')
                   ORDER BY media_id LIMIT ?""", (digest, limit),
            ).fetchall()
        return self.db.execute(
            """SELECT a.* FROM jpeg_reconstruction j JOIN assets a ON a.media_id=j.media_id
               WHERE j.jpeg_digest=? AND j.status='verified' AND j.proof_version=? AND a.digest=j.source_digest
                 AND a.status='ready' AND a.kind='image' AND lower(a.path) LIKE '%.jxl'
               ORDER BY a.media_id LIMIT ?""", (digest, PROOF_VERSION, limit),
        ).fetchall()

    def jpeg_identity(self, asset):
        if asset["kind"] != "image":
            return None
        suffix = Path(asset["path"]).suffix.lower()
        if suffix in JPEG_SUFFIXES:
            return asset["digest"]
        if suffix == ".jxl":
            proof = self.db.execute("""SELECT jpeg_digest FROM jpeg_reconstruction WHERE media_id=?
                                      AND source_digest=? AND status='verified' AND proof_version=?""",
                                    (asset["media_id"], asset["digest"], PROOF_VERSION)).fetchone()
            return proof[0] if proof else None
        return None

    def relation_asset(self, media_id):
        return self.db.execute("""SELECT a.*, r.revision AS relation_revision, r.legacy FROM assets a
                               JOIN relation_assets r USING(media_id) WHERE media_id=?""", (media_id,)).fetchone()

    def source_revision(self, media_id):
        row = self.db.execute("SELECT revision FROM source_events WHERE media_id=?", (media_id,)).fetchone()
        return row[0] if row else None

    def _record_event(self, media_id, ordered, failed=False, duration=0):
        if ordered is not None:
            revision, operation, path, digest, metadata = ordered
            self.db.execute("INSERT OR REPLACE INTO source_events VALUES (?,?,?,?,?,?,?)",
                            (media_id, revision, operation, path, digest, int(failed), metadata))
            if operation == "upsert" and not failed:
                asset = self.relation_asset(media_id)
                aliases.register(self.db, media_id, asset["relation_revision"], metadata, duration)

    def by_audio_revision(self, revision, backend):
        return self.db.execute(
            f"""SELECT a.* FROM assets a JOIN audio_revisions ar ON a.revision=ar.revision
            WHERE a.revision=? AND a.status='ready' AND ar.active=1 AND ar.{backend}='ready' ORDER BY a.media_id""",
            (revision,)
        ).fetchall()

    def active_paths(self):
        return self.db.execute("SELECT count(*) FROM assets WHERE status='ready'").fetchone()[0]

    def gaps(self):
        values = self.db.execute(
            """SELECT count(*) FILTER (WHERE status!='ready'),
                      count(*) FILTER (WHERE status='ready' AND embedding_status!='ready'),
                      count(*) FILTER (WHERE status='ready' AND audio_status='audio_decode_failed')
               FROM assets"""
        ).fetchone()
        return dict(zip(("visual_failures", "embedding_missing", "audio_decode_failures"), values))

    def _clear_asset(self, media_id, generation):
        existing = self.asset(media_id)
        self.db.execute("INSERT INTO tombstones SELECT id, ? FROM frames WHERE media_id=?", (generation, media_id))
        self.db.execute("DELETE FROM frames WHERE media_id=?", (media_id,))
        self.db.execute("DELETE FROM assets WHERE media_id=?", (media_id,))
        if existing is not None and existing["revision"] is not None:
            self.db.execute("""UPDATE audio_revisions SET active=0 WHERE revision=? AND NOT EXISTS
                            (SELECT 1 FROM assets WHERE revision=audio_revisions.revision)""", (existing["revision"],))

    def _delete(self, media_id, ordered=None):
        with self.db:
            existing = self.asset(media_id)
            if existing is not None:
                self._clear_asset(media_id, self._bump())
            self.db.execute("DELETE FROM discovered WHERE media_id=?", (media_id,))
            self._record_event(media_id, ordered)
        return "deleted" if existing is not None else "unchanged"

    def _move_discovered(self, media_id, relative):
        row = self.db.execute("SELECT collection,path FROM discovered WHERE media_id=?", (media_id,)).fetchone()
        if row and row["path"] != relative:
            self.db.execute("UPDATE discovered SET path=? WHERE media_id=?", (relative, media_id))

    def _replace(self, media_id, relative, digest, media, size, frames, embedding_status, wav, audio_status,
                 jpeg_proof=None, decoder=None, pcm=None, ordered=None, keys=None, reuse=None):
        try:
            with self.db:
                generation = self._bump()
                self._clear_asset(media_id, generation)
                revision = reuse["revision"] if reuse is not None else None
                if wav:
                    statuses = ["pending" if self.audio.configured(n) else "unconfigured" for n in ("olaf", "panako")]
                    revision = self.db.execute(
                        "INSERT INTO audio_revisions(media_id,active,olaf,panako) VALUES (?,1,?,?)",
                        (media_id, *statuses),
                    ).lastrowid
                    self.db.execute("INSERT INTO audio_inputs VALUES (?,?,?,?)",
                                    (revision, int(self.settings.retain_audio_wav), *pcm))
                    target = self.audio.asset_path(revision)
                    os.replace(wav, target)
                    fsync_directory(target.parent)
                kind, duration = (media.kind, media.duration) if media else (None, 0)
                self.db.execute("INSERT INTO assets VALUES (?,?,?,?,?,?,?,?,?,?)",
                                (media_id, relative, digest, kind, duration, size,
                                 "ready" if media else "failed", embedding_status, audio_status, revision))
                self.db.execute("INSERT INTO relation_assets(media_id,revision,status) VALUES (?,?,?)",
                                (media_id, generation, "pending"))
                self._record_event(media_id, ordered, failed=media is None, duration=duration)
                if keys is not None:
                    self._put_byte_keys(media_id, keys)
                if media:
                    self._move_discovered(media_id, relative)
                if jpeg_proof is not None:
                    self._put_jpeg_proof(media_id, digest, jpeg_proof)
                if decoder is not None:
                    self.db.execute("INSERT INTO asset_decoder VALUES (?,?,?)", (media_id, *decoder))
                if reuse is not None:
                    self._copy_frames(reuse["media_id"], media_id, generation)
                for pts, end, exposure, bits, quality, vector, thumb, other_pdq, norm in frames:
                    ident = self.db.execute(
                        """INSERT INTO frames(media_id,pts,until_ms,exposure,generation,pdq,pdq_quality,embedding,thumb)
                           VALUES (?,?,?,?,?,?,?,?,?)""",
                        (media_id, pts, end, exposure, generation, bits, quality, vector,
                         thumb if self.settings.retain_thumbnails else b""),
                    ).lastrowid
                    self.db.execute("INSERT INTO frame_dihedral VALUES (?,?,?)", (ident, other_pdq, norm))
                    self.sources.stage_picture(ident, thumb)
        finally:
            if wav:
                wav.unlink(missing_ok=True)

    def _copy_frames(self, original, media_id, generation):
        self.db.execute("""INSERT INTO frames(media_id,pts,until_ms,exposure,generation,pdq,pdq_quality,embedding,thumb)
                         SELECT ?,pts,until_ms,exposure,?,pdq,pdq_quality,embedding,CASE WHEN ? THEN thumb ELSE x'' END
                         FROM frames WHERE media_id=? ORDER BY pts,id""",
                        (media_id, generation, self.settings.retain_thumbnails, original))
        self.db.execute("""INSERT INTO frame_dihedral SELECT fresh.id,d.other_pdq,d.vector_norm
                         FROM frames prior JOIN frame_dihedral d ON d.frame_id=prior.id
                         JOIN frames fresh ON fresh.pts=prior.pts AND fresh.media_id=? WHERE prior.media_id=?""",
                        (media_id, original))
        if self.sources.transient is not None:
            for prior, fresh, thumb in self.db.execute("""SELECT prior.id,fresh.id,prior.thumb FROM frames prior
                    JOIN frames fresh ON fresh.pts=prior.pts WHERE prior.media_id=? AND fresh.media_id=?""",
                    (original, media_id)):
                self.sources.stage_picture(fresh, thumb or self.sources.staged_picture(prior))

    def _reusable(self, matches, media_id, digest, path):
        kind = "image" if path.suffix.lower() in IMAGE_SUFFIXES else "video" if path.suffix.lower() in VIDEO_SUFFIXES else None
        for row in matches:
            if (row["media_id"] != media_id and row["digest"] == digest and row["kind"] == kind
                    and row["audio_status"] != "audio_decode_failed"
                    and (not self.settings.sscd_weight or row["embedding_status"] == "ready")
                    and self.db.execute("""SELECT 1 FROM frames f LEFT JOIN frame_dihedral d ON d.frame_id=f.id
                        WHERE f.media_id=? AND (d.frame_id IS NULL OR (? AND length(f.thumb)=0)) LIMIT 1""",
                        (row["media_id"], self.settings.retain_thumbnails)).fetchone() is None):
                return row
        return None

    def _stage_audio(self, path, media):
        wav, status = None, "no_audio_stream"
        if media.audio:
            fd, name = tempfile.mkstemp(dir=self.staging, prefix="audio-", suffix=".wav")
            os.close(fd)
            wav = Path(name)
            try:
                status = "audio_available" if extract_audio(path, wav, media) else "no_audio_samples"
                if status == "audio_available":
                    with wav.open("rb") as out:
                        os.fsync(out.fileno())
                else:
                    wav.unlink()
                    wav = None
            except (OSError, ValueError, av.error.FFmpegError):
                wav.unlink(missing_ok=True)
                wav, status = None, "audio_decode_failed"
        return wav, status

    def _put_jpeg_proof(self, media_id, source_digest, proof):
        jpeg_digest, status = proof
        self.db.execute("INSERT OR REPLACE INTO jpeg_reconstruction VALUES (?,?,?,?,?)",
                        (media_id, source_digest, jpeg_digest, status, PROOF_VERSION))

    def _needs_jpeg_proof(self, media_id, digest):
        proof = self.db.execute(
            "SELECT status FROM jpeg_reconstruction WHERE media_id=? AND source_digest=? AND proof_version=?",
            (media_id, digest, PROOF_VERSION),
        ).fetchone()
        return proof is None or proof["status"] not in {"verified", "jpeg_reconstruction_not_available"}

    def _decode_features(self, files, path):
        settings = self.settings
        reason = None
        if path.suffix.lower() in VIDEO_SUFFIXES and settings.index_decoder == "videotoolbox_av1":
            attempt = files.enter_context(ExitStack())
            staged = attempt.enter_context(FeatureStage(self))
            try:
                media = decode_local(path, settings, consume=staged.consume, hardware=True)
            except HardwareDecodeError as error:
                attempt.close()
                reason = str(error)
            else:
                staged.flush()
                return media, staged, ("videotoolbox_av1", None)
        staged = files.enter_context(FeatureStage(self))
        media = decode_local(path, settings, consume=staged.consume)
        staged.flush()
        used = "software" if media.kind == "video" else "still"
        return media, staged, (used, reason)

    def _decoder_metadata(self, media_id):
        row = self.db.execute("SELECT used,reason FROM asset_decoder WHERE media_id=?", (media_id,)).fetchone()
        if row is None:
            return None
        return {"requested": self.settings.index_decoder, "used": row["used"], "reason": row["reason"]}

    def _upsert(self, root, media_id, relative, ordered=None):
        existing, digest, size = self.asset(media_id), None, 0
        discovered_owner = self.db.execute(
            """SELECT dst.media_id FROM discovered AS src JOIN discovered AS dst
               ON src.collection=dst.collection AND dst.path=? WHERE src.media_id=?""",
            (relative, media_id),
        ).fetchone()
        if discovered_owner and discovered_owner[0] != media_id:
            return "failed", 0, 0, "directory_path_assigned_to_another_id"
        wav = None
        with ExitStack() as files:
            try:
                path = relative_input(root, relative)
                before = file_identity(path)
                size = before[2]
                with probe_file(path) as probe:
                    matches = self.coarse_candidates(probe.coarse)
                    digest, md5, sha1 = probe.digests(all_algorithms=True)
                    keys = (*probe.coarse, md5, sha1)
                if ordered is not None and digest != ordered[3]:
                    raise ValueError("source_event_digest_mismatch")
                is_jxl = path.suffix.lower() == ".jxl"
                if before != file_identity(path):
                    raise ValueError("asset_changed_while_reading")
                if (existing is not None and existing["status"] == "ready" and digest == existing["digest"]
                        and (not self.settings.sscd_weight or existing["embedding_status"] == "ready")
                        and existing["audio_status"] != "audio_decode_failed"):
                    if ordered and not aliases.fits_duration(ordered[4], existing["duration"]):
                        return "failed", 0, size, "source_alias_mapping_out_of_bounds"
                    proof = (reconstruct_jpeg(root, path, digest, self.staging)
                             if is_jxl and self._needs_jpeg_proof(media_id, digest) else None)
                    old_jpeg = self.jpeg_identity(existing)
                    with self.db:
                        self.db.execute("UPDATE assets SET path=? WHERE media_id=?", (relative, media_id))
                        self._put_byte_keys(media_id, keys)
                        self._move_discovered(media_id, relative)
                        if proof is not None:
                            self._put_jpeg_proof(media_id, digest, proof)
                        elif not is_jxl:
                            self.db.execute("DELETE FROM jpeg_reconstruction WHERE media_id=?", (media_id,))
                        self._record_event(media_id, ordered, duration=existing["duration"])
                        if old_jpeg != self.jpeg_identity(self.asset(media_id)):
                            self.db.execute("DELETE FROM relation_edges WHERE a=? OR b=?", (media_id, media_id))
                            self.db.execute("UPDATE relation_assets SET status='pending' WHERE media_id=?", (media_id,))
                    self.sources.note_verified(digest, before)
                    status = "renamed" if relative != existing["path"] else "unchanged"
                    return status, existing["duration"], size, None
                reuse = self._reusable(matches, media_id, digest, path)
                if reuse is not None:
                    if ordered and not aliases.fits_duration(ordered[4], reuse["duration"]):
                        return "failed", 0, size, "source_alias_mapping_out_of_bounds"
                    original = self._decoder_metadata(reuse["media_id"])
                    decoder = (original["used"], original["reason"]) if original else None
                    jpeg_proof = None
                    if is_jxl:
                        equivalent = self.jpeg_identity(reuse) if Path(reuse["path"]).suffix.lower() == ".jxl" else None
                        jpeg_proof = (equivalent, "verified") if equivalent else reconstruct_jpeg(root, path, digest, self.staging)
                    if before != file_identity(path):
                        raise ValueError("asset_changed_while_reading")
                    brief = Media(reuse["kind"], reuse["duration"], [])
                    self._replace(media_id, relative, digest, brief, size, [], reuse["embedding_status"], None,
                                  reuse["audio_status"], jpeg_proof, decoder, ordered=ordered, keys=keys, reuse=reuse)
                    self.sources.note_verified(digest, before)
                    self._reused += 1
                    return "indexed", brief.duration, size, None
                media, staged, decoder = self._decode_features(files, path)
                if ordered and not aliases.fits_duration(ordered[4], media.duration):
                    return "failed", 0, size, "source_alias_mapping_out_of_bounds"
                wav, audio_status = self._stage_audio(path, media)
                pcm = pcm_evidence(wav) if wav else None
                jpeg_proof = reconstruct_jpeg(root, path, digest, self.staging) if is_jxl else None
                if before != file_identity(path):
                    raise ValueError("asset_changed_while_reading")
            except (OSError, ValueError, subprocess.SubprocessError, av.error.FFmpegError, cv2.error) as error:
                if wav:
                    wav.unlink(missing_ok=True)
                self._replace(media_id, relative, digest, None, size, [], "unavailable", None, "unavailable", ordered=ordered)
                reason = "source_event_digest_mismatch" if str(error) == "source_event_digest_mismatch" else type(error).__name__
                return "failed", 0, size, reason
            self._replace(media_id, relative, digest, media, size, staged.rows(), staged.embedding_status,
                          wav, audio_status, jpeg_proof, decoder, pcm, ordered, keys)
            self.sources.note_verified(digest, before)
            return "indexed", media.duration, size, None

    def _sync_audio(self):
        report = {}
        for name in ("olaf", "panako"):
            if not self.audio.configured(name):
                report[name] = {"status": "not_configured", "pending": 0}
                continue
            if not self.audio.has_index(name):
                with self.db:
                    self.db.execute(f"UPDATE audio_revisions SET {name}='pending' WHERE active=1 AND {name}='ready'")
            rows = self.db.execute(f"""SELECT ar.revision,active,{name},ai.keep_wav FROM audio_revisions ar
                LEFT JOIN audio_inputs ai USING(revision) WHERE (active=1 AND {name} IN ('pending','unconfigured','failed'))
                   OR (active=0 AND {name} NOT IN ('deleted','unconfigured','retired_filtered','no_fingerprints'))
                ORDER BY active,ar.revision""").fetchall()
            failures = []
            for row in rows:
                operation = "store" if row["active"] else "delete"
                try:
                    status = self.audio.update(name, operation, row["revision"], cache=row["keep_wav"] is not None)
                    if not row["active"] and status != "retired_filtered":
                        status = "deleted"
                    with self.db:
                        if name == "panako" and row["keep_wav"] is not None and row["active"] and status == "ready":
                            self._index_audio_marks(row["revision"])
                            self.db.execute("""UPDATE relation_assets SET status='pending' WHERE media_id IN
                                             (SELECT media_id FROM assets WHERE revision=?)""", (row["revision"],))
                        self.db.execute(f"UPDATE audio_revisions SET {name}=? WHERE revision=?", (status, row["revision"]))
                except (Unavailable, OSError, ValueError, KeyError) as error:
                    status = "failed"
                    failures.append(str(error) if isinstance(error, Unavailable) else f"{name}_invalid_output")
                    with self.db:
                        self.db.execute(f"UPDATE audio_revisions SET {name}=? WHERE revision=?", (status, row["revision"]))
            report[name] = {"status": "degraded" if failures else "ready",
                            "pending": len(failures), "reasons": sorted(set(failures))}
        retired = self.db.execute(
            """SELECT revision FROM audio_revisions WHERE active=0
               AND olaf IN ('deleted','unconfigured','retired_filtered','no_fingerprints')
               AND panako IN ('deleted','unconfigured','no_fingerprints')"""
        ).fetchall()
        for row in retired:
            self.audio.asset_path(row["revision"]).unlink(missing_ok=True)
            self.audio.remove_panako_cache(row["revision"])
        if retired:
            fsync_directory(self.directory / "audio")
            with self.db:
                filtered = self.db.execute("SELECT count(*) FROM audio_revisions WHERE olaf='retired_filtered' AND revision IN ("
                                           "SELECT revision FROM audio_revisions WHERE active=0 AND "
                                           "panako IN ('deleted','unconfigured','no_fingerprints'))").fetchone()[0]
                if filtered:
                    self.db.execute("""INSERT INTO state VALUES ('olaf_filtered_revisions',?) ON CONFLICT(name)
                                      DO UPDATE SET value=CAST(value AS INTEGER)+excluded.value""", (filtered,))
                self.db.executemany("DELETE FROM audio_revisions WHERE revision=?", retired)
        cleaned = False
        for row in self.db.execute("""SELECT revision FROM audio_inputs JOIN audio_revisions USING(revision)
                WHERE keep_wav=0 AND active=1 AND olaf IN ('ready','unconfigured','no_fingerprints')
                AND panako IN ('ready','unconfigured','no_fingerprints')"""):
            path = self.audio.asset_path(row["revision"])
            if path.exists():
                path.unlink()
                cleaned = True
        if cleaned:
            fsync_directory(self.directory / "audio")
        report["olaf"]["retired_filtered"] = self.olaf_filtered_revisions()
        return report

    def olaf_filtered_revisions(self):
        row = self.db.execute("SELECT value FROM state WHERE name='olaf_filtered_revisions'").fetchone()
        pending = self.db.execute("SELECT count(*) FROM audio_revisions WHERE olaf='retired_filtered'").fetchone()[0]
        return pending + (int(row[0]) if row else 0)

    def _index_audio_marks(self, revision):
        counts = Counter()
        self.db.execute("DELETE FROM audio_marks WHERE revision=?", (revision,))

        def subset():
            for key, tick in self.audio.panako_marks(revision):
                counts[key] += 1
                if counts[key] <= 32:
                    yield revision, key, tick

        self.db.executemany("INSERT OR IGNORE INTO audio_marks VALUES (?,?,?)", subset())

    def _apply_event(self, root, item, ordered):
        if not ordered and item.keys() & {"revision", "sha256", "source_aliases"}:
            if type(item.get("schema_version")) is not int or item["schema_version"] != 1:
                raise ValueError("apply revision extension requires schema_version 1")
            item, ordered = {**item, "schema_version": 2}, True
        media_id, op = ordered_event_identity(item) if ordered else event_identity(item)
        current = self.db.execute("SELECT * FROM source_events WHERE media_id=?", (media_id,)).fetchone()
        intent = None
        if ordered:
            intent = (item["revision"], op, item.get("path"), item.get("sha256"),
                      aliases.normalize(item.get("source_aliases", [])))
            if current and intent[0] < current["revision"]:
                return media_id, ("unchanged", 0, 0, "stale_source_revision")
            if current and intent[0] == current["revision"]:
                if intent[1:] != tuple(current[field] for field in ("operation", "path", "digest", "aliases")):
                    return media_id, ("failed", 0, 0, "source_revision_conflict")
                if not current["failed"]:
                    asset = self.asset(media_id)
                    return media_id, ("unchanged", asset["duration"] if asset else 0,
                                      asset["input_bytes"] if asset else 0, None)
        elif current:
            return media_id, ("failed", 0, 0, "source_revision_required")
        if op == "delete":
            return media_id, (self._delete(media_id, intent), 0, 0, None)
        relative_input(root, item["path"])
        return media_id, self._upsert(root, media_id, item["path"], intent)

    def _finish_batch(self, root, result, started):
        backends = self._sync_audio()
        checkpoint = self._sync_indexes()
        initial_reads = self.sources.frame_reads
        checked = Backcheck(self, root).run() if self.settings.build_relations else {"checked_assets": 0, "wall_ms": 0}
        checked["sparse_reference_frames"] = self.sources.frame_reads - initial_reads
        self.db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        fsync_directory(self.directory)
        return self._metadata(result, started, backends, checkpoint, checked)

    def apply(self, root, events, *, started=None, ordered=False):
        started = perf_counter() if started is None else started
        with self.lock(), self.sources.import_batch():
            self._feature_peak = 0
            self._reused = 0
            result = []
            for item in events:
                media_id, (status, duration, size, reason) = self._apply_event(root, item, ordered)
                result.append({"schema_version": 1, "media_id": media_id, "status": status,
                               "media_seconds": duration / 1000, "input_bytes": size, "reason": reason})
                if item["op"] == "upsert" and status != "failed" and reason is None:
                    result[-1]["decoder"] = self._decoder_metadata(media_id)
            metadata = self._finish_batch(root, result, started)
        return result, metadata

    def apply_directory(self, root, *, collection="default", prune=False):
        started = perf_counter()
        root = Path(root).resolve(strict=True)
        if not root.is_dir() or not collection:
            raise ValueError("directory input requires a root and a collection")
        if self.directory.is_relative_to(root):
            raise ValueError("catalog must be outside the imported media root")
        with self.lock(), self.sources.import_batch():
            self._feature_peak = 0
            self._reused = 0
            old = {row["path"]: row["media_id"] for row in self.db.execute(
                "SELECT * FROM discovered WHERE collection=?", (collection,)
            )}
            paths = []
            for source in sorted(root.rglob("*")):
                if source.is_file() and source.suffix.lower() in IMAGE_SUFFIXES | VIDEO_SUFFIXES:
                    relative = source.relative_to(root).as_posix()
                    relative_input(root, relative)
                    paths.append(relative)
            result = []
            for relative in paths:
                media_id = old.pop(relative, None)
                if media_id is None:
                    media_id = uuid4().hex
                    with self.db:
                        self.db.execute("INSERT INTO discovered VALUES (?,?,?)", (collection, relative, media_id))
                _, (status, duration, size, reason) = self._apply_event(
                    root, {"schema_version": 1, "op": "upsert", "media_id": media_id, "path": relative}, False)
                result.append({"schema_version": 1, "media_id": media_id, "path": relative, "status": status,
                               "media_seconds": duration / 1000, "input_bytes": size, "reason": reason,
                               "decoder": self._decoder_metadata(media_id)})
            if prune:
                for relative, media_id in old.items():
                    _, (status, _, _, reason) = self._apply_event(
                        root, {"schema_version": 1, "op": "delete", "media_id": media_id}, False)
                    result.append({"schema_version": 1, "media_id": media_id, "path": relative,
                                   "status": status, "media_seconds": 0, "input_bytes": 0, "reason": reason})
            return result, self._finish_batch(root, result, started)

    def _metadata(self, result, started, audio, checkpoint, backcheck):
        good = [row for row in result if row["status"] in ("indexed", "unchanged", "renamed")]
        decoded = [row["decoder"] for row in good if row["status"] == "indexed" and row.get("decoder")]
        changed = sum(row["status"] == "indexed" for row in good)
        return {
            "wall_ms": (perf_counter() - started) * 1000,
            "indexed_count": len(good),
            "changed_count": changed,
            "failed_count": sum(x["status"] == "failed" for x in result),
            "media_seconds": sum(x["media_seconds"] for x in good),
            "input_bytes": sum(x["input_bytes"] for x in good),
            "index_bytes": sum(p.stat().st_size for p in self.directory.rglob("*")
                               if p.is_file() and not p.is_relative_to(self.staging)),
            "audio": audio, "gaps": self.gaps(), "generation": int(self.state("generation")),
            "faiss_checkpoints_written": int(checkpoint), "peak_feature_batch": self._feature_peak,
            "fingerprints_reused": self._reused, "backcheck": backcheck,
            "successful_feature_extractions": changed - self._reused,
            "decoder_requested": self.settings.index_decoder,
            "decoders_used": dict(Counter(x["used"] for x in decoded)),
            "decoder_fallbacks": dict(Counter(x["reason"] for x in decoded if x["reason"])),
        }

    def _snapshot(self, state):
        if state["catalog"] != self.state("id"):
            raise ValueError("foreign FAISS checkpoint")
        generation = int(state["generation"])
        if generation < 0 or generation > int(self.state("generation")):
            raise ValueError("invalid FAISS checkpoint generation")
        pdq_path = self.directory / f"pdq-{generation}.faiss"
        sscd_path = self.directory / f"sscd-{generation}.faiss"
        if digest_file(pdq_path) != state["pdq_sha256"] or digest_file(sscd_path) != state["sscd_sha256"]:
            raise ValueError("FAISS checkpoint does not match manifest")
        self._pdq = faiss.read_index_binary(str(pdq_path))
        self._sscd = faiss.read_index(str(sscd_path))
        self._index_revision = generation

    def _sync_indexes(self):
        target = int(self.state("generation"))
        if self._index_revision == target:
            return False
        manifest = self.directory / "faiss.json"
        # Re-read the manifest on generation changes. Another writer may already have compacted the journal.
        try:
            self._snapshot(json.loads(manifest.read_text()))
        except (OSError, ValueError, KeyError, RuntimeError):
            self._index_revision = -1
            self._pdq = faiss.IndexBinaryIDMap2(faiss.IndexBinaryFlat(256))
            sq = faiss.IndexScalarQuantizer(EMBED_DIM, faiss.ScalarQuantizer.QT_8bit_direct_signed,
                                            faiss.METRIC_INNER_PRODUCT)
            self._sscd = faiss.IndexIDMap2(sq)
        last = self._index_revision
        if last == target:
            return False
        if last >= 0:
            removed = np.array([r[0] for r in self.db.execute(
                "SELECT id FROM tombstones WHERE generation>?", (last,)
            )], dtype=np.int64)
            if len(removed):
                self._pdq.remove_ids(removed)
                self._sscd.remove_ids(removed)
        rows = self.db.execute(
            "SELECT id,pdq,pdq_quality,embedding FROM frames WHERE generation>? ORDER BY id", (last,)
        )
        while batch := rows.fetchmany(1024):
            pdq_rows = [(r["id"], r["pdq"]) for r in batch if r["pdq_quality"] > 0]
            embed_rows = [(r["id"], r["embedding"]) for r in batch if r["embedding"] is not None]
            if pdq_rows:
                self._pdq.add_with_ids(np.frombuffer(b"".join(r[1] for r in pdq_rows), np.uint8).reshape(-1, 32),
                                       np.array([r[0] for r in pdq_rows], dtype=np.int64))
            if embed_rows:
                vec = np.frombuffer(b"".join(r[1] for r in embed_rows), np.int8).reshape(-1, EMBED_DIM)
                self._sscd.add_with_ids(vec.astype(np.float32), np.array([r[0] for r in embed_rows], np.int64))
        pdq_path = self.directory / f"pdq-{target}.faiss"
        sscd_path = self.directory / f"sscd-{target}.faiss"
        atomic_write(pdq_path, lambda path: faiss.write_index_binary(self._pdq, str(path)))
        atomic_write(sscd_path, lambda path: faiss.write_index(self._sscd, str(path)))
        atomic_json(manifest, {
            "catalog": self.state("id"), "generation": target, "pdq_sha256": digest_file(pdq_path),
            "sscd_sha256": digest_file(sscd_path),
        })
        self._index_revision = target
        with self.db:
            self.db.execute("DELETE FROM tombstones WHERE generation<=?", (target,))
        for pattern, current in (("pdq-*.faiss", pdq_path), ("sscd-*.faiss", sscd_path)):
            for f in self.directory.glob(pattern):
                if f != current:
                    f.unlink()
        fsync_directory(self.directory)
        return True

    def search(self, channel, descriptors, neighbors):
        self._sync_indexes()
        index = self._pdq if channel == "pdq" else self._sscd
        k = min(neighbors, index.ntotal)
        if not k or len(descriptors) == 0:
            return np.empty((len(descriptors), 0)), np.empty((len(descriptors), 0), dtype=np.int64)
        return index.search(np.ascontiguousarray(descriptors), k)

    def range_ids(self, channel, descriptors, radius):
        index = self._pdq if channel == "pdq" else self._sscd
        if index is None or index.ntotal == 0 or len(descriptors) == 0:
            return np.empty(0, dtype=np.int64)
        _, _, ids = index.range_search(np.ascontiguousarray(descriptors), radius)
        return ids

    def frames(self, ids, *, embedding=False, kind=None):
        found = {}
        wanted = sorted({int(ident) for ident in ids})
        columns = "id,media_id,pts,until_ms,exposure,pdq_quality"
        if embedding:
            columns += ",embedding"
        source = "frames f" if kind is None else "frames f JOIN assets a USING(media_id)"
        columns = ",".join(f"f.{name}" for name in columns.split(","))
        condition, tail = ("", ()) if kind is None else (" AND a.kind=?", (kind,))
        for start in range(0, len(wanted), 700):
            chunk = wanted[start:start + 700]
            marks = ",".join("?" for _ in chunk)
            for row in self.db.execute(f"SELECT {columns} FROM {source} WHERE f.id IN ({marks}){condition}", (*chunk, *tail)):
                found[row["id"]] = row
        return found

    def thumb(self, frame_id):
        return self.db.execute("SELECT thumb FROM frames WHERE id=?", (frame_id,)).fetchone()[0]

    def picture(self, frame_id, root=None):
        row = self.db.execute("""SELECT f.id,f.pts,f.thumb,a.* FROM frames f JOIN assets a USING(media_id)
                               WHERE f.id=? AND a.status='ready'""", (frame_id,)).fetchone()
        if row is None:
            raise Unavailable("reference_frame_unavailable")
        return self.sources.picture(row, root)

    def prefetch_pictures(self, ids, root=None):
        ids = sorted(set(ids))
        if len(ids) < 2:
            return
        marks = ",".join("?" for _ in ids)
        rows = self.db.execute(f"""SELECT f.id,f.pts,f.thumb,a.* FROM frames f JOIN assets a USING(media_id)
                               WHERE f.id IN ({marks}) AND length(f.thumb)=0 ORDER BY f.pts""", ids).fetchall()
        if len(rows) > 1:
            self.sources.prefetch(rows, root)

    def near(self, media_id, pts):
        rows = self.db.execute(
            """SELECT id,pts,until_ms,exposure,thumb FROM frames
               WHERE media_id=? AND pts BETWEEN ? AND ? ORDER BY ABS(pts-?) LIMIT 1""",
            (media_id, pts - 1000, pts + 1000, pts),
        ).fetchone()
        return rows


def file_identity(path):
    value = path.stat()
    if not path.is_file():
        raise ValueError("input is not a regular file")
    return identity(value)


def event_identity(row):
    if type(row.get("schema_version")) is not int or row["schema_version"] != 1:
        raise ValueError("catalog event requires schema_version 1")
    if row.keys() - {"schema_version", "media_id", "op", "path"}:
        raise ValueError("unrecognized catalog event field")
    media_id, operation = row.get("media_id"), row.get("op")
    if not isinstance(media_id, str) or not media_id or len(media_id) > 512 or "\x00" in media_id:
        raise ValueError("catalog event requires an opaque media_id")
    if operation not in ("upsert", "delete") or (operation == "upsert" and not isinstance(row.get("path"), str)):
        raise ValueError("catalog event requires upsert with path, or delete")
    return media_id, operation


def ordered_event_identity(row):
    if type(row.get("schema_version")) is not int or row["schema_version"] != 2:
        raise ValueError("ordered catalog event requires schema_version 2")
    if row.keys() - {"schema_version", "media_id", "op", "path", "revision", "sha256", "source_aliases"}:
        raise ValueError("unrecognized ordered catalog event field")
    if type(row.get("revision")) is not int or not 0 < row["revision"] < 2**63:
        raise ValueError("ordered catalog event requires a positive integer revision")
    media_id, op = event_identity({**{k: v for k, v in row.items() if k not in {"revision", "sha256", "source_aliases"}},
                                   "schema_version": 1})
    digest = row.get("sha256")
    if op == "upsert" and (not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest)):
        raise ValueError("ordered upsert requires full sha256")
    if op == "delete" and ({"path", "sha256", "source_aliases"} & row.keys()):
        raise ValueError("ordered delete accepts no path, digest or source aliases")
    if "source_aliases" in row:
        aliases.normalize(row["source_aliases"])
    return media_id, op


def apply_event_identity(row):
    if row.keys() & {"revision", "sha256", "source_aliases"}:
        if type(row.get("schema_version")) is not int or row["schema_version"] != 1:
            raise ValueError("apply revision extension requires schema_version 1")
        return ordered_event_identity({**row, "schema_version": 2})
    return event_identity(row)
