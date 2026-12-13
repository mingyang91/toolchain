"""Recoverable backcheck of committed features and direct relationship export."""

from collections import Counter, OrderedDict, defaultdict
from dataclasses import dataclass
from hashlib import sha256
import json
from pathlib import PureWindowsPath
from time import perf_counter

import cv2
import numpy as np

from .audio import AudioHit
from .common import digest_file
from .matcher import Matcher
from .media import Frame, Media
from .timeline import Hit
from .visual import EMBED_DIM, Unavailable


SCHEMA = """
CREATE TABLE IF NOT EXISTS frame_dihedral (
    frame_id INTEGER PRIMARY KEY REFERENCES frames(id) ON DELETE CASCADE,
    other_pdq BLOB NOT NULL, vector_norm REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS relation_vector_norm ON frame_dihedral(vector_norm) WHERE vector_norm>0;
CREATE TABLE IF NOT EXISTS source_events (
    media_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, operation TEXT NOT NULL,
    path TEXT, digest TEXT, failed INTEGER NOT NULL, aliases TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS relation_assets (
    media_id TEXT PRIMARY KEY REFERENCES assets(media_id) ON DELETE CASCADE,
    revision INTEGER NOT NULL, status TEXT NOT NULL, reasons TEXT NOT NULL DEFAULT '[]',
    legacy INTEGER NOT NULL DEFAULT 0, UNIQUE(media_id,revision)
);
CREATE INDEX IF NOT EXISTS relation_pending ON relation_assets(media_id) WHERE status!='ready';
CREATE TABLE IF NOT EXISTS relation_edges (
    a TEXT NOT NULL, a_revision INTEGER NOT NULL, b TEXT NOT NULL, b_revision INTEGER NOT NULL,
    edge_id TEXT NOT NULL, relation TEXT NOT NULL, detail TEXT NOT NULL,
    PRIMARY KEY(a,b), CHECK(a<b),
    FOREIGN KEY(a,a_revision) REFERENCES relation_assets(media_id,revision) ON DELETE CASCADE,
    FOREIGN KEY(b,b_revision) REFERENCES relation_assets(media_id,revision) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS relations_reverse ON relation_edges(b);
CREATE INDEX IF NOT EXISTS relations_kind ON relation_edges(relation,a,b);
CREATE TABLE IF NOT EXISTS audio_inputs (
    revision INTEGER PRIMARY KEY REFERENCES audio_revisions(revision) ON DELETE CASCADE,
    keep_wav INTEGER NOT NULL, pcm_sha256 TEXT, duration INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS audio_pcm_lookup ON audio_inputs(pcm_sha256);
CREATE TABLE IF NOT EXISTS audio_marks (
    revision INTEGER NOT NULL REFERENCES audio_inputs(revision) ON DELETE CASCADE,
    hash INTEGER NOT NULL, tick INTEGER NOT NULL, PRIMARY KEY(revision,hash,tick)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS audio_mark_lookup ON audio_marks(hash,revision,tick);
"""

INVERSE_ANGLE = (0, 3, 2, 1, 4, 5, 6, 7)
PHOTO_EMBEDDING_ALONE = .90


def stable_id(parts):
    return sha256(json.dumps(parts, ensure_ascii=True, separators=(",", ":")).encode()).hexdigest()


def public_id(ident):
    if ident.startswith(("/", "\\", "file://", "redacted:")) or PureWindowsPath(ident).is_absolute():
        return "redacted:" + stable_id([ident])
    return ident


def profile(settings):
    keys = ("pdq_distance", "pdq_quality", "pdq_strong", "sscd_similarity", "sscd_strong",
            "min_visual_frames", "offset_tolerance_ms", "audio_min_hits")
    return stable_id([2, PHOTO_EMBEDDING_ALONE, *(getattr(settings, key) for key in keys)])


def initialize(catalog):
    db = catalog.db
    db.executescript(SCHEMA)
    if db.execute("SELECT 1 FROM state WHERE name='relations_format'").fetchone() is None:
        with db:
            db.execute("""INSERT INTO relation_assets(media_id,revision,status,legacy)
                          SELECT a.media_id, coalesce((SELECT max(f.generation) FROM frames f
                              WHERE f.media_id=a.media_id), CAST(? AS INTEGER)), 'pending', 1 FROM assets a""",
                       (catalog.state("generation"),))
            db.execute("INSERT INTO state VALUES ('relations_format','1')")
            db.execute("INSERT INTO state VALUES ('relations_profile',?)", (profile(catalog.settings),))


@dataclass
class Features:
    frames: list
    ids: np.ndarray
    pdq: np.ndarray
    quality: np.ndarray
    vectors: np.ndarray
    norms: np.ndarray


class StoredPictures:
    def __init__(self, catalog, features, root):
        self.catalog, self.features, self.root = catalog, features, root

    def __len__(self):
        return len(self.features.ids)

    def __getitem__(self, index):
        return self.catalog.picture(int(self.features.ids[index]), self.root)

    def prefetch(self, positions):
        self.catalog.prefetch_pictures([int(self.features.ids[i]) for i in positions], self.root)


class Backcheck:
    def __init__(self, catalog, root):
        self.catalog, self.root = catalog, root
        self.db, self.settings = catalog.db, catalog.settings
        self.matcher = Matcher(catalog)
        self.matcher.reference_root = root
        self.features = OrderedDict()
        self.seen = OrderedDict()
        self.norm_floor = self.db.execute("SELECT min(vector_norm) FROM frame_dihedral WHERE vector_norm>0").fetchone()[0]
        self.has_videos = self.db.execute("SELECT 1 FROM assets WHERE kind='video' AND status='ready' LIMIT 1").fetchone() is not None
        if self.db.execute("SELECT 1 FROM relation_assets WHERE legacy=1 LIMIT 1").fetchone():
            self.norm_floor = 1

    def load(self, media_id):
        if media_id not in self.features:
            rows = self.db.execute("""SELECT f.id, f.pts, f.until_ms, f.exposure, f.pdq_quality,
                                      f.pdq, f.embedding, d.other_pdq FROM frames f LEFT JOIN frame_dihedral d
                                      ON d.frame_id=f.id WHERE f.media_id=? ORDER BY f.pts,f.id""", (media_id,)).fetchall()
            hashes = np.zeros((len(rows), 8, 32), np.uint8)
            vectors = np.zeros((len(rows), EMBED_DIM), np.float32)
            quality = np.zeros(len(rows), dtype=np.int16)
            for i, row in enumerate(rows):
                base = np.frombuffer(row["pdq"], np.uint8)
                hashes[i] = base
                if row["other_pdq"]:
                    hashes[i, 1:] = np.frombuffer(row["other_pdq"], np.uint8).reshape(7, 32)
                quality[i] = row["pdq_quality"]
                if row["embedding"] is not None:
                    vectors[i] = np.frombuffer(row["embedding"], np.int8)
            self.features[media_id] = Features(
                [Frame(row["pts"], row["until_ms"], None, row["exposure"]) for row in rows],
                np.array([row["id"] for row in rows], dtype=np.int64), hashes, quality, vectors,
                np.linalg.norm(vectors, axis=1),
            )
            if len(self.features) > 6:
                self.features.popitem(last=False)
        self.features.move_to_end(media_id)
        return self.features[media_id]

    def visual_candidates(self, features, own, kind):
        result = set()
        for start in range(0, len(features.ids), self.settings.model_batch):
            selection = slice(start, start + self.settings.model_batch)
            quality = features.quality[selection] >= self.settings.pdq_quality
            hashes = features.pdq[selection][quality].reshape(-1, 32)
            binary_hits = self.catalog.range_ids("pdq", np.unique(hashes, axis=0), self.settings.pdq_distance + 1)
            norms = features.norms[selection]
            vectors = features.vectors[selection][norms > 0] / norms[norms > 0, None]
            similarity = self.settings.sscd_similarity
            floor = self.norm_floor or 1
            if kind == "image":
                if self.has_videos:
                    mixed = self.catalog.range_ids("sscd", vectors, similarity * floor - .001)
                    result.update(r["media_id"] for r in self.catalog.frames(np.unique(mixed), kind="video").values())
                similarity = max(similarity, PHOTO_EMBEDDING_ALONE)
            visual_hits = self.catalog.range_ids("sscd", vectors, similarity * floor - .001)
            result.update(row["media_id"] for row in self.catalog.frames(np.union1d(binary_hits, visual_hits)).values())
        result.discard(own)
        return result

    def audio_candidates(self, revision, min_hits):
        if revision is None:
            return set()
        return {row[0] for row in self.db.execute("""SELECT a.media_id FROM audio_inputs i JOIN audio_inputs j
                   ON i.pcm_sha256=j.pcm_sha256 JOIN assets a ON j.revision=a.revision WHERE i.revision=?
                   UNION SELECT a.media_id FROM audio_marks q JOIN audio_marks p ON p.hash=q.hash
                   JOIN assets a ON p.revision=a.revision WHERE q.revision=? AND p.revision!=?
                   GROUP BY a.media_id HAVING count(DISTINCT q.hash)>=?""", (revision, revision, revision, min_hits))}

    def audio_hits(self, q, s):
        if q["revision"] is None or s["revision"] is None:
            return []
        a, b = (self.db.execute("SELECT * FROM audio_inputs WHERE revision=?", (row["revision"],)).fetchone()
                for row in (q, s))
        if a and b and a["pcm_sha256"] and a["pcm_sha256"] == b["pcm_sha256"]:
            end = min(a["duration"], b["duration"], q["duration"], s["duration"])
            if end >= 1500:
                return [AudioHit("pcm_sha256", s["revision"], 0, end, 0, end, self.settings.audio_min_hits)]
        bins = defaultdict(list)
        for key, start, target in self.db.execute("""SELECT q.hash,q.tick,s.tick FROM audio_marks q
                JOIN audio_marks s ON s.hash=q.hash WHERE q.revision=? AND s.revision=? ORDER BY q.tick,s.tick""",
                (q["revision"], s["revision"])):
            bins[round((target - start) / 16)].append((key, start, target))
        hits = []
        for bucket, points in sorted(bins.items()):
            if not points:
                continue
            # Adjacent bins allow one-frame jitter across an offset bucket boundary.
            nearby = sorted(set(points + bins.get(bucket - 1, []) + bins.get(bucket + 1, [])), key=lambda p: p[1:])
            segments = [[]]
            for point in nearby:
                if segments[-1] and point[1] - segments[-1][-1][1] > 190:
                    segments.append([])
                segments[-1].append(point)
            for segment in segments:
                count = len({point[0] for point in segment})
                if count < self.settings.audio_min_hits:
                    continue
                offset = round(float(np.median([s_tick - q_tick for _, q_tick, s_tick in segment])) * 8)
                if round(offset / 128) != bucket:
                    continue
                qa, qb = max(0, -offset, segment[0][1] * 8 + 779), min(
                    q["duration"], s["duration"] - offset, segment[-1][1] * 8 + 787)
                if qb - qa >= 1500:
                    hits.append(AudioHit("panako_cached", s["revision"], qa + offset, qb + offset, qa, qb, count))
        return sorted(set(hits), key=lambda hit: (hit.query_start, hit.source_start, -hit.hits))

    def visual_hits(self, q, s, audio, *, photo):
        settings = self.settings
        hits = []
        qpts = np.array([frame.pts for frame in q.frames])
        spts = np.array([frame.pts for frame in s.frames])
        for start in range(0, len(q.ids), 16):
            end = min(start + 16, len(q.ids))
            for first in range(0, len(s.ids), 256):
                last = min(first + 256, len(s.ids))
                dist = np.bitwise_count(q.pdq[start:end, :, None, :] ^ s.pdq[None, None, first:last, 0, :]).sum(axis=3)
                reverse = np.bitwise_count(q.pdq[start:end, 0, None, None, :] ^
                                           s.pdq[None, first:last, :, :]).sum(axis=3).transpose(0, 2, 1)
                dist = np.minimum(dist, reverse[:, INVERSE_ANGLE, :])
                angle = np.argmin(dist, axis=1)
                d = np.min(dist, axis=1)
                pdq = ((d <= settings.pdq_distance) & (q.quality[start:end, None] >= settings.pdq_quality)
                       & (s.quality[None, first:last] >= settings.pdq_quality))
                dots = q.vectors[start:end] @ s.vectors[first:last].T
                norms = q.norms[start:end, None] * s.norms[None, first:last]
                np.divide(dots, norms, out=dots, where=norms != 0)
                embedding = dots >= settings.sscd_similarity
                if photo:
                    embedding &= pdq | (dots >= PHOTO_EMBEDDING_ALONE)
                if last - first > 32:
                    # Bound per-pair work while retaining audio-aligned and PDQ evidence.
                    top = np.argpartition(-dots, 31, axis=1)[:, :32]
                    keep = np.zeros(dots.shape, bool)
                    np.put_along_axis(keep, top, True, axis=1)
                    for sound in audio:
                        slope = (sound.source_end - sound.source_start) / (sound.query_end - sound.query_start)
                        predicted = sound.source_start + slope * (qpts[start:end, None] - sound.query_start)
                        keep |= np.abs(spts[None, first:last] - predicted) <= settings.offset_tolerance_ms
                    embedding &= keep | pdq
                for i, j in zip(*np.nonzero(pdq | embedding)):
                    bits = int(d[i, j]) if pdq[i, j] else None
                    cosine = float(np.clip(dots[i, j], -1, 1)) if embedding[i, j] else None
                    value = max(.99 - .0105 * bits if bits is not None else 0, cosine or 0)
                    frame = s.frames[first + j]
                    hits.append(Hit(start + int(i), int(s.ids[first + j]), frame.pts, frame.until,
                                    frame.exposure, value, int(angle[i, j]), bits, cosine))
        return hits

    def run(self):
        started = perf_counter()
        profile_key = profile(self.settings)
        if profile_key != self.catalog.state("relations_profile"):
            with self.db:
                self.db.execute("DELETE FROM relation_edges")
                self.db.execute("UPDATE relation_assets SET status='pending', reasons='[]'")
                self.db.execute("UPDATE state SET value=? WHERE name='relations_profile'", (profile_key,))
        after = ""
        processed = 0
        while rows := self.db.execute("""SELECT r.media_id FROM relation_assets r JOIN assets a USING(media_id)
                WHERE r.status!='ready' AND a.status='ready' AND r.media_id>? ORDER BY r.media_id LIMIT 128""",
                (after,)).fetchall():
            for row in rows:
                after = row[0]
                try:
                    self.check(after)
                except (ValueError, OSError, RuntimeError, cv2.error):
                    with self.db:
                        self.db.execute("UPDATE relation_assets SET status='error',reasons=? WHERE media_id=?",
                                        ('["relation_check_failed"]', after))
                processed += 1
        return {"checked_assets": processed, "wall_ms": round((perf_counter() - started) * 1000, 3)}

    def check(self, ident):
        item = self.catalog.relation_asset(ident)
        digest = item["digest"]
        exact = {row["media_id"]: "byte_identical" for row in self.catalog.by_digest(digest, limit=-1)}
        jpeg = self.catalog.jpeg_identity(item)
        if jpeg:
            for is_jxl in (True, False):
                for row in self.catalog.by_reconstructed_jpeg(jpeg, query_is_jxl=is_jxl, limit=-1):
                    exact.setdefault(row["media_id"], "jpeg_equivalent")
        audio = self.audio_candidates(item["revision"], self.settings.audio_min_hits)
        candidates = (set(exact) | audio | self.visual_candidates(self.load(ident), ident, item["kind"])) - {ident}
        reasons = set()
        if item["legacy"]:
            reasons.add("legacy_features_unverified")
        checked = []
        with self.db:
            for target in sorted(candidates):
                other = self.catalog.relation_asset(target)
                if other is None or other["status"] != "ready":
                    continue
                key = tuple(sorted((ident, target)))
                if key in self.seen:
                    continue
                self.matcher.reference_errors.clear()
                edge = self.evaluate(item, other, exact.get(target))
                if edge is not None:
                    previous = self.db.execute("SELECT relation FROM relation_edges WHERE a=? AND b=?", key).fetchone()
                    if (not self.matcher.reference_errors or previous is None
                            or previous[0].startswith("same_audio_")):
                        self.save(edge)
                elif not self.matcher.reference_errors:
                    self.db.execute("DELETE FROM relation_edges WHERE a=? AND b=?", key)
                reasons.update(self.matcher.reference_errors)
                if not self.matcher.reference_errors:
                    checked.append(key)
            self.db.execute("UPDATE relation_assets SET status=?,reasons=? WHERE media_id=?",
                            ("partial" if reasons else "ready", json.dumps(sorted(reasons)), ident))
        for key in checked:
            self.seen[key] = True
            if len(self.seen) > 8192:
                self.seen.popitem(last=False)

    def evaluate(self, first, second, exact):
        q, s = sorted((first, second), key=lambda row: (row["kind"] != "image", row["duration"], row["media_id"]))
        if exact:
            spans = [{"query_ms": [0, q["duration"]], "source_ms": [0, s["duration"]],
                      "source_per_query": 1.0, "audio_refinement": None}] if min(q["duration"], s["duration"]) > 0 else []
            evidence = {"byte_identical": {"content_sha256_equal": True},
                        "jpeg_equivalent": {"reconstructed_jpeg_sha256_equal": True}}[exact]
            return edge_row(q, s, exact, "symmetric", spans, evidence, "byte_proof")
        qf, sf = self.load(q["media_id"]), self.load(s["media_id"])
        pictures = StoredPictures(self.catalog, qf, self.root)
        media = Media(q["kind"], q["duration"], qf.frames)
        audio = self.audio_hits(q, s)
        hits = self.visual_hits(qf, sf, audio, photo=q["kind"] == s["kind"] == "image")
        candidate = self.matcher.evaluate_asset(media, pictures, s, hits, audio, False, {}, relation_mode=True)
        evidence = candidate["evidence"]
        if candidate["accepted"]:
            direction, spans = candidate["direction"], candidate["mappings"]
            evidence["visual_direction"] = direction
            if direction == "full_asset_in_catalog":
                support = evidence["video"]
                reliable = (support["strong_pdq_frames"] >= self.settings.min_visual_frames
                            or any(span.get("audio_refinement") for span in spans)
                            or support["distinctive_frames"] >= self.settings.min_visual_frames)
                if not reliable:
                    if not audio:
                        return None
                    candidate["accepted"] = False
                    evidence["audio_visual_check"] = self.matcher._inspect_audio_alignment(audio, media, s, pictures)
            if candidate["accepted"]:
                relation, side = {
                    "query_is_catalog_frame": ("screenshot", "query_in_source"),
                    "query_is_catalog_excerpt": ("contains", "query_in_source"),
                    "query_contains_catalog_excerpt": ("contains", "source_in_query"),
                    "overlapping_segments": ("overlap", "symmetric"),
                }.get(direction, ("content_equivalent", "symmetric"))
                return edge_row(q, s, relation, side, spans, evidence, "verified_visual")
        if audio:
            status = evidence["audio_visual_check"]["status"]
            spans = [{"query_ms": [h.query_start, h.query_end], "source_ms": [h.source_start, h.source_end],
                      "source_per_query": (h.source_end - h.source_start) / (h.query_end - h.query_start),
                      "audio_refinement": h.backend} for h in audio]
            name = "same_audio_different_visual" if status == "conflict" else "same_audio_visual_unverified"
            return edge_row(q, s, name, "symmetric", spans, evidence, "audio_only")
        return None

    def save(self, edge):
        a, b = edge["a"], edge["b"]
        self.db.execute("""INSERT INTO relation_edges VALUES (?,?,?,?,?,?,?) ON CONFLICT(a,b) DO UPDATE SET
                          a_revision=excluded.a_revision,b_revision=excluded.b_revision,edge_id=excluded.edge_id,
                          relation=excluded.relation,detail=excluded.detail""",
                        (a["media_id"], a["revision"], b["media_id"], b["revision"], edge["edge_id"],
                         edge["relation"], json.dumps(edge, ensure_ascii=True, sort_keys=True, allow_nan=False)))


def edge_row(q, s, relation, side, spans, evidence, confidence):
    flipped = q["media_id"] > s["media_id"]
    left, right = (s, q) if flipped else (q, s)
    a, b = ({"media_id": asset["media_id"], "revision": asset["relation_revision"], "kind": asset["kind"],
             "duration_ms": asset["duration"]} for asset in (left, right))
    query = "b" if flipped else "a"
    source = "a" if flipped else "b"
    mappings = [{f"{query}_ms": row["query_ms"], f"{source}_ms": row["source_ms"],
                 "b_per_a": (1 / row["source_per_query"] if flipped else row["source_per_query"])
                 if "source_per_query" in row else None, "audio_refinement": row.get("audio_refinement")}
                for row in spans]
    direction = {"query_in_source": f"{query}_in_{source}", "source_in_query": f"{source}_in_{query}"}.get(side, side)
    return {"schema_version": 1, "type": "relation", "a": a, "b": b, "relation": relation,
            "edge_id": stable_id([a["media_id"], a["revision"], b["media_id"], b["revision"]]),
            "direction": direction, "mappings": sorted(mappings, key=lambda m: (m["a_ms"] or [], m["b_ms"] or [])),
            "confidence": confidence, "evidence_query_side": query, "evidence": evidence}


def index_state(catalog, generation):
    manifest = catalog.directory / "faiss.json"
    if not manifest.is_file():
        return "empty" if generation == 0 else "missing"
    try:
        info = json.loads(manifest.read_text())
        if info["catalog"] != catalog.state("id") or info["generation"] != generation:
            return "stale"
        for name in ("pdq", "sscd"):
            if digest_file(catalog.directory / f"{name}-{generation}.faiss") != info[f"{name}_sha256"]:
                return "invalid"
        return "current"
    except (OSError, ValueError, KeyError, TypeError):
        return "invalid"


def report_status(catalog, *, groups):
    generation = int(catalog.state("generation"))
    current_profile = catalog.state("relations_profile") == profile(catalog.settings)
    health = index_state(catalog, generation)
    index_presence = {name: catalog.audio.has_index(name) for name in ("olaf", "panako")}
    counts = Counter()
    reasons = Counter()
    for row in catalog.db.execute("""SELECT r.status AS checked,r.legacy,r.reasons,a.status,a.embedding_status,
            a.audio_status,ar.olaf,ar.panako FROM assets a LEFT JOIN relation_assets r USING(media_id)
            LEFT JOIN audio_revisions ar ON ar.revision=a.revision"""):
        counts["assets"] += 1
        problems = set(json.loads(row["reasons"] or "[]"))
        if row["status"] != "ready":
            counts["failed_assets"] += 1
            problems.add("asset_index_failed")
        else:
            counts["indexed_assets"] += 1
            check = row["checked"] or "pending"
            counts[f"{check}_assets"] += 1
            if check != "ready":
                problems.add(f"relation_{check}")
            if row["legacy"]:
                counts["legacy_assets"] += 1
                problems.add("legacy_features_unverified")
            if catalog.settings.sscd_weight and row["embedding_status"] != "ready":
                problems.add("embedding_unavailable")
            if row["audio_status"] in ("audio_decode_failed", "no_audio_samples"):
                problems.add(row["audio_status"])
            if row["audio_status"] == "audio_available":
                for name in ("olaf", "panako"):
                    if catalog.audio.configured(name) and (
                        row[name] not in {"ready", "no_fingerprints"} or not index_presence[name]
                    ):
                        problems.add(name + "_incomplete")
        if problems or not current_profile or health not in {"current", "empty"}:
            counts["unfinished_assets"] += 1
        reasons.update(problems)
    if not current_profile:
        reasons["relation_profile_changed"] = counts["assets"]
    if health not in {"current", "empty"}:
        reasons["faiss_" + health] = counts["indexed_assets"]
    active_audio = catalog.db.execute("""SELECT count(*) FROM audio_revisions WHERE active=0 AND
        (panako='failed' OR olaf='failed')""").fetchone()[0]
    if active_audio:
        reasons["audio_retirement_incomplete"] = active_audio
    state = "ready"
    if not catalog.settings.build_relations:
        state = "disabled"
    elif counts["unfinished_assets"] or active_audio or health not in {"current", "empty"}:
        state = "incomplete"
    relation_count = catalog.db.execute("SELECT count(*) FROM relation_edges").fetchone()[0] if current_profile else 0
    return {"schema_version": 1, "type": "status", "export": "duplicate_groups" if groups else "relations",
            "status": state, "catalog_generation": generation, "faiss_status": health,
            "relation_count": relation_count, "reasons": dict(sorted(reasons.items())),
            "capabilities": {"embedding": bool(catalog.settings.sscd_weight),
                             "audio": "pcm_and_panako" if catalog.audio.configured("panako") else "pcm_exact"},
            "olaf_retired_filtered": catalog.olaf_filtered_revisions(),
            **{key: counts[key] for key in ("indexed_assets", "failed_assets", "ready_assets", "pending_assets",
                                           "partial_assets", "error_assets", "legacy_assets", "unfinished_assets")}}, current_profile


def duplicate_groups(db):
    parents = {}

    def root(ident):
        parents.setdefault(ident, ident)
        while parents[ident] != ident:
            parents[ident] = parents[parents[ident]]
            ident = parents[ident]
        return ident

    statement = """SELECT a,b,a_revision,b_revision,edge_id FROM relation_edges
                   WHERE relation IN ('byte_identical','jpeg_equivalent','content_equivalent') ORDER BY a,b"""
    for a, b, _, _, _ in db.execute(statement):
        left, right = sorted((root(a), root(b)))
        parents[right] = left
    grouped = defaultdict(lambda: (set(), []))
    for a, b, a_revision, b_revision, edge_id in db.execute(statement):
        members, edges = grouped[root(a)]
        members.update(((a, a_revision), (b, b_revision)))
        edges.append(edge_id)
    for _, (members, edges) in sorted(grouped.items()):
        ordered = sorted(members)
        yield {"schema_version": 1, "type": "duplicate_group", "group_id": stable_id([i for i, _ in ordered]),
               "members": [{"media_id": public_id(i), "revision": revision} for i, revision in ordered],
               "direct_edge_ids": edges}


def export(catalog, *, groups=False):
    with catalog.lock():
        header, current = report_status(catalog, groups=groups)
        yield header
        if not current:
            return
        if groups:
            yield from duplicate_groups(catalog.db)
            return
        for detail, in catalog.db.execute("SELECT detail FROM relation_edges ORDER BY a,b"):
            edge = json.loads(detail)
            for side in ("a", "b"):
                edge[side]["media_id"] = public_id(edge[side]["media_id"])
            yield edge
