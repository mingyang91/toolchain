"""Version-checked local sources for sparse reference-frame verification."""

from collections import OrderedDict
from contextlib import ExitStack, contextmanager
from hashlib import file_digest
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
from tempfile import TemporaryDirectory

import av
import cv2

from .common import relative_input
from .jpeg import open_within
from .media import indexed_frames
from .visual import Unavailable, decode_thumb, thumbnail, trim_matte


DATALESS = 0x40000000  # Darwin SF_DATALESS, absent from Python's stat module.
SOURCE_STATES = {"materialized", "placeholder", "unavailable"}
REFERENCE_CACHE_BYTES = 24 * 1024 * 1024


def identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def source_manifest(path):
    if path is None:
        return None
    sources = {}
    with Path(path).open() as stream:
        for number, line in enumerate(stream, 1):
            if not line.strip():
                continue
            row = json.loads(line)
            if not isinstance(row, dict) or set(row) != {
                "schema_version", "media_id", "revision", "root", "path", "size_bytes", "sha256", "state",
            }:
                raise ValueError(f"invalid source manifest record on line {number}")
            ident = row["media_id"]
            rev = row["revision"]
            digest = row["sha256"]
            if (type(row["schema_version"]) is not int or row["schema_version"] != 1
                    or not isinstance(ident, str) or not ident or len(ident) > 512 or ident in sources
                    or not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest)
                    or not ((type(rev) is int and 0 < rev < 2**63) or rev == digest)
                    or type(row["size_bytes"]) is not int or row["size_bytes"] < 0
                    or not isinstance(row["state"], str) or row["state"] not in SOURCE_STATES
                    or not isinstance(row["root"], str) or not Path(row["root"]).is_absolute()
                    or not isinstance(row["path"], str) or not row["path"]
                    or Path(row["path"]).is_absolute() or ".." in Path(row["path"]).parts
                    or "\x00" in row["root"] + row["path"]):
                raise ValueError(f"invalid source manifest record on line {number}")
            sources[ident] = row
    return sources


class SourceReader:
    def __init__(self, catalog, manifest):
        self.catalog = catalog
        self.manifest = manifest
        self.manifest_version = None
        self.checked = OrderedDict()
        self.pixels = OrderedDict()
        self.pixel_bytes = 0
        self.opened = None
        self.frame_reads = 0
        self.transient = None

    def reload(self, path):
        if path is None:
            return
        version = identity(path.stat())
        if version != self.manifest_version:
            manifest = source_manifest(path)
            if version != identity(path.stat()):
                raise ValueError("source manifest changed during read")
            self.manifest = manifest
            self.manifest_version = version
            self.pixels.clear()
            self.pixel_bytes = 0

    @contextmanager
    def query_sources(self):
        self.opened = OrderedDict()
        try:
            yield
        finally:
            for stack, _ in self.opened.values():
                stack.close()
            self.opened = None

    @contextmanager
    def _open_source(self, root, path, version):
        if self.opened is None:
            with open_within(root, path) as source:
                yield source
            return
        key = path, version
        if key not in self.opened:
            with ExitStack() as stack:
                source = stack.enter_context(open_within(root, path))
                self.opened[key] = stack.pop_all(), source
            if len(self.opened) > 4:
                _, (stack, _) = self.opened.popitem(last=False)
                stack.close()
        self.opened.move_to_end(key)
        yield self.opened[key][1]

    @contextmanager
    def import_batch(self):
        if not self.catalog.settings.build_relations or self.catalog.settings.retain_thumbnails:
            yield
            return
        with TemporaryDirectory(dir=self.catalog.staging, prefix="backcheck-") as directory:
            self.transient = sqlite3.connect(Path(directory) / "pictures.sqlite3")
            try:
                self.transient.execute("PRAGMA journal_mode=OFF")
                self.transient.execute("PRAGMA synchronous=OFF")
                self.transient.execute("CREATE TABLE pictures(frame_id INTEGER PRIMARY KEY, jpeg BLOB NOT NULL)")
                yield
            finally:
                self.transient.close()
                self.transient = None

    def stage_picture(self, frame_id, thumb):
        if self.transient is not None and thumb:
            self.transient.execute("INSERT INTO pictures VALUES (?,?)", (frame_id, thumb))

    def staged_picture(self, frame_id):
        if self.transient is None:
            return None
        row = self.transient.execute("SELECT jpeg FROM pictures WHERE frame_id=?", (frame_id,)).fetchone()
        return row[0] if row else None

    def note_verified(self, digest, fingerprint):
        self._remember(self.checked, (digest, fingerprint), True, 256)

    def location(self, asset, root):
        ident, digest = asset["media_id"], asset["digest"]
        if self.manifest is not None:
            row = self.manifest.get(ident)
            if row is None:
                raise Unavailable("reference_source_unlisted")
            if row["state"] != "materialized":
                raise Unavailable("reference_source_" + row["state"])
            stamp = self.catalog.source_revision(ident) or digest
            if (row["revision"] != stamp or row["sha256"] != digest
                    or row["size_bytes"] != asset["input_bytes"]):
                raise Unavailable("reference_source_revision_mismatch")
            return row["root"], row["path"]
        if root is not None:
            return root, asset["path"]
        raise Unavailable("reference_source_unlisted")

    @staticmethod
    def _remember(cache, key, value, size):
        cache[key] = value
        cache.move_to_end(key)
        if len(cache) > size:
            cache.popitem(last=False)

    def _remember_pixels(self, key, value):
        previous = self.pixels.pop(key, b"")
        self.pixel_bytes += len(value) - len(previous)
        self.pixels[key] = value
        while self.pixel_bytes > REFERENCE_CACHE_BYTES or len(self.pixels) > 256:
            _, old = self.pixels.popitem(last=False)
            self.pixel_bytes -= len(old)

    def _pictures(self, frames, root):
        frame = frames[0]
        root, relative = self.location(frame, root)
        try:
            path = relative_input(root, relative)
            current = path.stat()
            if getattr(current, "st_flags", 0) & DATALESS:
                raise Unavailable("reference_source_placeholder")
            with self._open_source(root, path, identity(current)) as source:
                info = os.fstat(source.fileno())
                if getattr(info, "st_flags", 0) & DATALESS:
                    raise Unavailable("reference_source_placeholder")
                version = identity(info)
                if version != identity(current) or not stat.S_ISREG(info.st_mode) or info.st_size != frame["input_bytes"]:
                    raise Unavailable("reference_source_revision_mismatch")
                checked = frame["digest"], version
                if checked not in self.checked:
                    if file_digest(source, "sha256").hexdigest() != frame["digest"]:
                        raise Unavailable("reference_source_revision_mismatch")
                    self._remember(self.checked, checked, True, 256)
                missing = {row["pts"]: row["id"] for row in frames if (row["id"], version) not in self.pixels}
                if missing:
                    nearby = {}
                    if self.opened is not None and frame["kind"] == "video":
                        nearby = {pts: ident for pts, ident in self.catalog.db.execute(
                            "SELECT pts,id FROM frames WHERE media_id=? AND pts BETWEEN ? AND ?",
                            (frame["media_id"], min(missing) - 12000, max(missing)),
                        ) if (ident, version) not in self.pixels}
                    @contextmanager
                    def second_source():
                        with open_within(root, path) as other:
                            opened = os.fstat(other.fileno())
                            if getattr(opened, "st_flags", 0) & DATALESS:
                                raise Unavailable("reference_source_placeholder")
                            if identity(opened) != version:
                                raise Unavailable("reference_source_revision_mismatch")
                            yield other
                            if identity(os.fstat(other.fileno())) != version:
                                raise Unavailable("reference_source_revision_mismatch")

                    source.seek(0)
                    images = indexed_frames(source, path, frame["kind"], sorted(missing), self.catalog.settings, nearby,
                                            second_source=second_source if self.opened is not None else None)
                    self.frame_reads += len(images)
                    if (version != identity(os.fstat(source.fileno())) or version != identity(path.stat())):
                        raise Unavailable("reference_source_revision_mismatch")
                    for pts in sorted(images, key=lambda value: value in missing):
                        ident = missing.get(pts, nearby.get(pts))
                        self._remember_pixels((ident, version), thumbnail(trim_matte(images[pts])))
                return version
        except FileNotFoundError:
            raise Unavailable("reference_source_missing") from None
        except PermissionError:
            raise Unavailable("reference_source_denied") from None
        except (OSError, ValueError, av.error.FFmpegError, cv2.error):
            raise Unavailable("reference_frame_unavailable") from None

    def picture(self, frame, root=None):
        thumb = frame["thumb"] or self.staged_picture(frame["id"])
        if thumb:
            return decode_thumb(thumb)
        key = frame["id"], self._pictures([frame], root)
        if key not in self.pixels:
            raise Unavailable("reference_frame_unavailable")
        self.pixels.move_to_end(key)
        return decode_thumb(self.pixels[key])

    def prefetch(self, rows, root):
        rows = [row for row in rows if not self.staged_picture(row["id"])]
        if len(rows) < 2:
            return
        for ident in {row["media_id"] for row in rows}:
            try:
                self._pictures([row for row in rows if row["media_id"] == ident], root)
            except Unavailable:
                # The caller records individual frame availability during verification.
                pass
