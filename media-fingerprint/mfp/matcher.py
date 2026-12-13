"""Rank file and time hypotheses, then require independent visual evidence."""

from bisect import bisect_right
from collections import OrderedDict, defaultdict
from concurrent.futures import ThreadPoolExecutor
from itertools import islice
from dataclasses import asdict
from pathlib import Path
from tempfile import TemporaryDirectory, TemporaryFile
from time import perf_counter

import av
import cv2
import numpy as np

from .common import merged_intervals, relative_input
from .file_bytes import probe_file
from .jpeg import JPEG_SUFFIXES, reconstruct_jpeg
from .media import Frame, VIDEO_SUFFIXES, HardwareDecodeError, decode_local, extract_audio
from .sources import identity
from .timeline import Hit, describe_mapping, find_tracks, time_mapping
from .visual import (
    Unavailable, direct_agreement, geometric_verify, oriented, pdq, pdq_dihedral, trim_matte,
)


class FrameSpool:
    """Keep exact query pixels on disk with an LRU of recent working images."""

    def __init__(self, file, batch_size, *, hash_worker=None):
        self.file = file
        self.records, self.frames = [], []
        self.cache = OrderedDict()
        self.cache_size = max(2, batch_size)
        self.hash_worker = hash_worker
        self.hashes = []
        self.harvested = 0

    def consume(self, frame):
        image = trim_matte(frame.image)
        raw = memoryview(np.ascontiguousarray(image)).cast("B")
        self.records.append((self.file.tell(), raw.nbytes, image.shape))
        self.file.write(raw)
        self.frames.append(Frame(frame.pts, frame.until, None, frame.exposure))
        if self.hash_worker is not None:
            if len(self.hashes) - self.harvested >= min(24, self.cache_size * 2):
                self.hashes[self.harvested] = self.hashes[self.harvested].result()
                self.harvested += 1
            self.hashes.append(self.hash_worker.submit(pdq_dihedral, image))

    def native_hashes(self, index):
        if not self.hashes:
            return pdq_dihedral(self[index])
        item = self.hashes[index]
        return item if index < self.harvested else item.result()

    def reset(self):
        self.file.seek(0)
        self.file.truncate()
        self.records.clear()
        self.frames.clear()
        self.cache.clear()
        for task in self.hashes[self.harvested:]:
            task.cancel()
        self.hashes.clear()
        self.harvested = 0

    def __len__(self):
        return len(self.records)

    def __getitem__(self, index):
        if index not in self.cache:
            offset, size, shape = self.records[index]
            self.file.seek(offset)
            self.cache[index] = np.frombuffer(self.file.read(size), np.uint8).reshape(shape)
            if len(self.cache) > self.cache_size:
                self.cache.popitem(last=False)
        self.cache.move_to_end(index)
        return self.cache[index]


class Matcher:
    def __init__(self, catalog):
        self.catalog = catalog
        self.settings = catalog.settings
        self.reference_root = None
        self.reference_errors = set()

    def query(self, root, query_id, relative, *, started=None):
        started = perf_counter() if started is None else started
        path = relative_input(root, relative)
        with (self.catalog.lock(), self.catalog.sources.query_sources(),
              TemporaryDirectory(dir=self.catalog.staging, prefix="query-") as temp,
              TemporaryFile(dir=temp) as pixels, ThreadPoolExecutor(max_workers=1) as audio_worker):
            self.reference_root = root
            self.reference_errors.clear()
            background_hash = (audio_worker if path.suffix.lower() in VIDEO_SUFFIXES
                               and self.settings.query_pdq == "native" else None)
            frames = FrameSpool(pixels, self.settings.model_batch, hash_worker=background_hash)
            jpeg_stage = None
            probe_started = perf_counter()
            wav = Path(temp) / "query.wav"
            audio_future = audio_clock = None

            def start_audio(header):
                nonlocal audio_future, audio_clock
                if audio_future is None:
                    audio_clock = header.duration, header.origin_seconds
                    audio_future = audio_worker.submit(self._local_audio, path, wav, header)

            def prepared_audio():
                if audio_future is not None:
                    prepared = audio_future.result()
                    if audio_clock == (media.duration, media.origin_seconds):
                        return prepared
                return self._local_audio(path, wav, media)

            try:
                with probe_file(path) as probe:
                    source_version = identity(probe.stat)
                    coarse = self.catalog.coarse_candidates(probe.coarse)
                    need_digest = (bool(coarse) or self.catalog.has_legacy_size(probe.size)
                                   or path.suffix.lower() in JPEG_SUFFIXES | {".jxl"})
                    digest = probe.digests()[0] if need_digest else None
                    if source_version != identity(path.stat()):
                        raise ValueError("query_source_changed")
                exact = self.catalog.by_digest(digest) if digest else []
                jpeg, jpeg_stage, query_is_jxl = self._jpeg_equivalents(root, path, digest)
                bytes_stage = stage(probe_started, "ready", coarse_candidates=len(coarse), full_sha256=need_digest)
                if exact or jpeg:
                    row = self._exact(query_id, exact, started, jpeg, jpeg_stage, query_is_jxl)
                    row["stages"]["byte_probe"] = bytes_stage
                    return row
                decode_started = perf_counter()
                media, decoder, decoder_reason = self._decode_query(path, frames, audio_ready=start_audio)
                media.frames = frames.frames
            except (OSError, ValueError, av.error.FFmpegError, cv2.error):
                stages = {"decode": {"status": "failed"}}
                if jpeg_stage:
                    stages["jpeg_reconstruction"] = jpeg_stage
                return result(query_id, [], started, stages, ["local_decode_failed"])
            decode_stage = stage(decode_started, "ready", decoder=decoder, reason=decoder_reason,
                                 requested=self.settings.query_decoder, codec=media.codec)
            frame_reads = self.catalog.sources.frame_reads
            row = self._match(query_id, media, [], started, images=frames, local_audio=prepared_audio)
            try:
                changed = source_version != identity(path.stat())
            except OSError:
                changed = True
            if changed:
                return result(query_id, [], started, {"decode": {"status": "failed"}}, ["query_source_changed"])
            row["stages"]["decode"].update(decode_stage)
            row["stages"]["byte_probe"] = bytes_stage
            row["stages"]["reference_frames"] = {"sparse_reads": self.catalog.sources.frame_reads - frame_reads,
                                                  "reasons": sorted(self.reference_errors)}
            if jpeg_stage:
                row["stages"]["jpeg_reconstruction"] = jpeg_stage
            return row

    def _local_audio(self, path, wav, media):
        started = perf_counter()
        wavs, reasons = [], []
        if media.audio:
            try:
                if extract_audio(path, wav, media):
                    wavs.append((wav, media.duration, 0))
                else:
                    reasons.append("no_audio_samples")
            except (OSError, ValueError, av.error.FFmpegError):
                reasons.append("audio_decode_failed")
        stages = {"audio_extract": stage(started, "ready" if wavs else "no_samples", reasons=reasons)}
        return wavs, self._audio("olaf", wavs, stages), stages, reasons

    def _decode_query(self, path, frames, settings=None, *, audio_ready=None):
        settings = settings or self.settings
        reason = None
        if settings.query_decoder != "software" and path.suffix.lower() in VIDEO_SUFFIXES:
            try:
                media = decode_local(path, settings, consume=frames.consume, hardware="query", audio_ready=audio_ready)
                return media, media.decoder, "software_preferred" if media.decoder == "software" else None
            except HardwareDecodeError as error:
                reason = str(error)
                frames.reset()
        media = decode_local(path, settings, consume=frames.consume, audio_ready=audio_ready, query_software=True)
        return media, "still" if media.kind == "image" else "software", reason

    def _jpeg_equivalents(self, root, path, digest):
        suffix = path.suffix.lower()
        if suffix not in JPEG_SUFFIXES | {".jxl"}:
            return [], None, False
        started = perf_counter()
        is_jxl = suffix == ".jxl"
        if is_jxl:
            if not self.catalog.has_jpeg_assets():
                return [], stage(started, "no_indexed_jpeg"), True
            reconstructed, status = reconstruct_jpeg(root, path, digest, self.catalog.staging)
            if not reconstructed:
                return [], stage(started, status), True
        else:
            reconstructed = digest
        rows = self.catalog.by_reconstructed_jpeg(reconstructed, query_is_jxl=is_jxl)
        return rows, stage(started, "verified_match" if rows else "no_exact_cross_format_match"), is_jxl

    def _exact(self, query_id, rows, started, jpeg_rows, jpeg_stage, query_is_jxl):
        candidates = []
        for row in rows:
            duration = row["duration"]
            spans = [] if row["kind"] == "image" else [
                {"source_ms": [0, duration], "query_ms": [0, duration],
                 "source_per_query": 1.0, "audio_refinement": None}
            ]
            candidates.append({
                "media_id": row["media_id"], "score": 1.0, "relation": "same_asset",
                "direction": "same_image" if row["kind"] == "image" else "full_asset_in_catalog",
                "mappings": spans, "accepted": True, "evidence": {"content_sha256": "equal"},
            })
        stages = {"content_sha256": {"status": "matched" if rows else "no_match"}}
        if jpeg_stage:
            stages["jpeg_reconstruction"] = jpeg_stage
        seen = {row["media_id"] for row in rows}
        for row in jpeg_rows:
            if row["media_id"] in seen:
                continue
            candidates.append({
                "media_id": row["media_id"], "score": 1.0, "relation": "same_asset",
                "direction": "same_image", "mappings": [], "accepted": True,
                "evidence": {"jpeg_reconstruction": {
                    "method": "djxl_reconstruct_jpeg", "jpeg_sha256_equal": True,
                    "query_format": "jxl" if query_is_jxl else "jpeg",
                    "source_format": "jpeg" if query_is_jxl else "jxl",
                }},
            })
        return result(query_id, candidates[:5], started, stages, [])

    def match_sample(self, query_id, media, wavs, started, *, network):
        with self.catalog.lock():
            self.reference_root = None
            self.reference_errors.clear()
            unavailable = [] if network["coverage_adequate"] else ["insufficient_sample_coverage"]
            row = self._match(query_id, media, wavs, started, sampled=True, unavailable=unavailable)
        row["network"] = network
        return row

    def _audio(self, name, wavs, stages):
        start = perf_counter()
        hits = defaultdict(list)
        if not wavs:
            stages[name] = stage(start, "no_audio_samples")
            return hits
        if name == "olaf":
            self.catalog.audio.protect_olaf_results(self.catalog.olaf_filtered_revisions())
        errors = []
        for path, length, offset in wavs:
            try:
                for hit in self.catalog.audio.query(name, path, length, offset):
                    if hit.hits < self.settings.audio_min_hits:
                        continue
                    if not (0 <= hit.query_start < hit.query_end and 0 <= hit.source_start < hit.source_end):
                        continue
                    for row in self.catalog.by_audio_revision(hit.revision, name):
                        hits[row["media_id"]].append(hit)
            except (Unavailable, ValueError, KeyError) as error:
                errors.append(str(error) if isinstance(error, Unavailable) else f"{name}_invalid_output")
        status = "degraded" if errors else "ready"
        stages[name] = stage(start, status, reasons=sorted(set(errors)), hits=sum(map(len, hits.values())))
        return hits

    def _collect_pdq(self, images, native=False):
        settings = self.settings
        output = defaultdict(dict)
        count = 0
        for start in range(0, len(images), settings.model_batch):
            descriptors, labels = [], []
            for index in range(start, min(len(images), start + settings.model_batch)):
                if native:
                    hashes, quality = (images.native_hashes(index) if isinstance(images, FrameSpool)
                                       else pdq_dihedral(images[index]))
                    variants = ((code, quality) for code in hashes)
                else:
                    image = images[index]
                    variants = (pdq(oriented(image, angle)) for angle in range(8))
                for angle, (code, quality) in enumerate(variants):
                    if quality >= settings.pdq_quality:
                        descriptors.append(code)
                        labels.append((index, angle))
            if not descriptors:
                continue
            count += len(descriptors)
            distances, ids = self.catalog.search("pdq", np.stack(descriptors), settings.neighbors)
            wanted = ids[(ids >= 0) & (distances <= settings.pdq_distance)]
            reference = self.catalog.frames(wanted)
            for (index, angle), ds, found in zip(labels, distances, ids):
                for distance, record in zip(ds, found):
                    frame = reference.get(record)
                    if frame is None or distance > settings.pdq_distance or frame["pdq_quality"] < settings.pdq_quality:
                        continue
                    record = int(record)
                    key = (index, record)
                    dst = output[frame["media_id"]]
                    if key not in dst or distance < dst[key].pdq_distance:
                        dst[key] = Hit(index, record, frame["pts"], frame["until_ms"], frame["exposure"],
                                       max(.01, .99 - .0105 * distance), angle, pdq_distance=int(distance))
        return output, count

    def _collect_sscd(self, images, pairs):
        if not images:
            return 0
        settings = self.settings
        # PDQ handles rotations cheaply. Original and horizontal-mirror inputs cover embedding fallback.
        orientations = (0, 4) if len(images) > 1 else tuple(range(8))
        labels = ((index, angle) for index in range(len(images)) for angle in orientations)
        while batch := list(islice(labels, settings.model_batch)):
            descriptors = self.catalog.vision.embed([oriented(images[index], angle) for index, angle in batch])
            vectors = descriptors.astype(np.float32)
            distances, ids = self.catalog.search("sscd", vectors, settings.neighbors)
            reference = self.catalog.frames(ids[ids >= 0], embedding=True)
            norms = {ref_id: float(np.linalg.norm(np.frombuffer(row["embedding"], np.int8).astype(np.float32)))
                     for ref_id, row in reference.items() if row["embedding"] is not None}
            for (index, angle), vec, ds, found in zip(batch, vectors, distances, ids):
                length = float(np.linalg.norm(vec))
                if length == 0:
                    continue
                for dot, record in zip(ds, found):
                    if not norms.get(record):
                        continue
                    similarity = min(1., max(-1., float(dot / (length * norms[record]))))
                    if similarity < settings.sscd_similarity:
                        continue
                    frame = reference[record]
                    record = int(record)
                    key = (index, record)
                    dst = pairs.setdefault(frame["media_id"], {})
                    previous = dst.get(key)
                    if previous is None:
                        dst[key] = Hit(index, record, frame["pts"], frame["until_ms"], frame["exposure"],
                                       similarity, angle, sscd_similarity=similarity)
                    else:
                        previous.sscd_similarity = max(similarity, previous.sscd_similarity or 0)
                        if similarity > previous.score:
                            previous.angle = angle
                            previous.score = similarity
        return len(images) * len(orientations)

    def _match(self, query_id, media, wavs, started, *, sampled=False, unavailable=(), images=None, local_audio=None):
        settings = self.settings
        reasons = list(unavailable)
        stages = {"decode": {"status": "ready" if media.frames else "no_video_frames",
                             "frames": len(media.frames), "duration_ms": media.duration}}
        if local_audio is None:
            olaf = self._audio("olaf", wavs, stages)
        if images is None:
            images = [trim_matte(frame.image) for frame in media.frames]
        stage_start = perf_counter()
        native = not sampled and settings.query_pdq == "native"
        pairs, count = self._collect_pdq(images, native=native)
        stages["pdq"] = stage(stage_start, "ready" if count else "no_quality_hashes",
                              hashes=count, orientation_count=8, candidate_assets=len(pairs),
                              implementation="native_dihedral" if native else "legacy")
        if local_audio is not None:
            wavs, olaf, audio_stages, audio_reasons = local_audio()
            stages.update(audio_stages)
            reasons.extend(audio_reasons)
        verify_cache = {}
        early = []
        only = next(iter(olaf), None)
        if (settings.early_exit and media.kind == "video" and len(olaf) == len(pairs) == 1
                and only in pairs and any(hit.hits >= settings.audio_min_hits * 2 for hit in olaf[only])):
            early = self._evaluate(media, images, pairs, olaf, sampled, verify_cache)
        can_skip = (
            len(early) == 1 and early[0]["accepted"] and
            early[0]["evidence"].get("video", {}).get("query_coverage", 0) >= .80 and
            early[0]["evidence"]["video"]["strong_pdq_frames"] >= settings.min_visual_frames
        )
        if can_skip:
            stages["sscd"] = {"status": "skipped", "reason": "strong_aligned_pdq_and_olaf", "wall_ms": 0}
            stages["panako"] = {"status": "skipped", "reason": "olaf_corroborated", "wall_ms": 0}
            return result(query_id, early, started, stages, reasons)
        olaf_intervals = merged_intervals((hit.query_start, hit.query_end)
                                         for hits in olaf.values() for hit in hits)
        audio_seconds = sum(length for _, length, _ in wavs)
        audio_coverage = sum(end - start for start, end in olaf_intervals) / max(audio_seconds, 1)
        if audio_coverage >= .68:
            stages["panako"] = {"status": "skipped", "reason": "olaf_coverage_sufficient", "wall_ms": 0}
        if audio_coverage < .68 and wavs and self.catalog.audio.configured("panako"):
            with ThreadPoolExecutor(max_workers=1) as executor:
                panako = executor.submit(self._audio, "panako", wavs, stages)
                self._sscd_stage(images, pairs, stages, reasons)
                for media_id, matches in panako.result().items():
                    olaf[media_id].extend(matches)
        else:
            if audio_coverage < .68:
                self._audio("panako", wavs, stages)
            self._sscd_stage(images, pairs, stages, reasons)
        stage_start = perf_counter()
        candidates = self._evaluate(media, images, pairs, olaf, sampled, verify_cache)
        stages["fusion"] = stage(stage_start, "ready", candidate_assets=len(candidates))
        if any(candidate.get("rejection") == "audio_same_visual_unverified" for candidate in candidates):
            reasons.append("audio_same_visual_unverified")
        reasons.extend(self.reference_errors)
        if not images:
            reasons.append("no_video_frames")
        gaps = self.catalog.gaps()
        if gaps["visual_failures"] or (settings.sscd_weight and gaps["embedding_missing"]):
            reasons.append("catalog_coverage_gap")
        if not self.catalog.active_paths():
            reasons.append("empty_catalog")
        return result(query_id, candidates, started, stages, reasons)

    def _sscd_stage(self, images, pairs, stages, reasons):
        settings = self.settings
        stage_start = perf_counter()
        try:
            count = self._collect_sscd(images, pairs)
            stages["sscd"] = stage(stage_start, "ready" if count else "no_video_frames",
                                   device=settings.device, embeddings=count, storage="int8")
        except Unavailable as error:
            stages["sscd"] = stage(stage_start, "degraded", reason=str(error))
            reasons.append(str(error))

    def _evaluate(self, media, images, pairs, audio, sampled, memo):
        raw = set(pairs) | set(audio)
        rankings = sorted(raw, key=lambda ident: (-max((x.score for x in pairs.get(ident, {}).values()),
                                                     default=0.0), ident))
        evaluated = []
        # Audio-only candidates remain visible even if visual work is capped.
        for ident in dict.fromkeys([*rankings[:24], *audio]):
            row = self.catalog.asset(ident)
            hits = list(pairs.get(ident, {}).values())
            evaluated.append(self.evaluate_asset(media, images, row, hits, audio.get(ident, []), sampled, memo))
        return sorted(evaluated, key=lambda r: (not r["accepted"], -r["score"], r["media_id"]))[:5]

    def evaluate_asset(self, media, images, row, hits, audio, sampled, memo, *, relation_mode=False):
        evidence = {} if relation_mode else {"olaf": [], "panako": []}
        for item in audio:
            value = asdict(item)
            value.pop("revision")
            if item.backend == "pcm_sha256":
                value = {key: value[key] for key in ("query_start", "query_end", "source_start", "source_end")}
                value["pcm_sha256_equal"] = True
            evidence.setdefault(item.backend, []).append(value)
        if distances := [h.pdq_distance for h in hits if h.pdq_distance is not None]:
            evidence["pdq"] = {"min_hamming_distance": min(distances), "frame_pairs": len(distances)}
        if similarities := [h.sscd_similarity for h in hits if h.sscd_similarity is not None]:
            evidence["sscd"] = {"max_cosine": round(max(similarities), 5), "frame_pairs": len(similarities),
                                "strong_frame_pairs": sum(s >= self.settings.sscd_strong for s in similarities)}
        candidate = {
            "media_id": row["media_id"], "score": round(max((h.score for h in hits), default=.32) * .75, 5),
            "relation": "none", "direction": None, "mappings": [], "accepted": False, "evidence": evidence,
        }
        if hits:
            if media.kind == "image" or row["kind"] == "image":
                self._still(candidate, media, row, images, hits, memo, relation_mode=relation_mode)
            else:
                self._video(candidate, media, row, images, hits, audio, sampled, memo, relation_mode=relation_mode)
        if audio and not candidate["accepted"]:
            visual = self._inspect_audio_alignment(audio, media, row, images)
            evidence["audio_visual_check"] = visual
            candidate["rejection"] = ("audio_same_visual_conflict" if visual["status"] == "conflict"
                                      else "audio_same_visual_unverified")
        elif not candidate["accepted"]:
            candidate["rejection"] = "reference_evidence_unavailable" if self.reference_errors else "visual_evidence_below_threshold"
        return candidate

    def _verify(self, hit, images, memo, *, still=False, photo=False, relation_mode=False):
        key = (hit.query_index, hit.frame_id, hit.angle, still, photo, relation_mode)
        if key in memo:
            return memo[key]
        try:
            q = oriented(images[hit.query_index], hit.angle)
            r = self.catalog.picture(hit.frame_id, self.reference_root)
        except Unavailable as error:
            self.reference_errors.add(str(error))
            memo[key] = False, {"status": "unavailable", "reason": str(error)}
            return memo[key]
        direct = direct_agreement(q, r)
        d = hit.pdq_distance
        if not still and d is not None and d <= self.settings.pdq_strong and direct <= 21:
            verified, geometry = True, None
        else:
            geometry = geometric_verify(q, r, check_color=relation_mode)
            verified = geometry is not None and (geometry.strong_still if photo else geometry.verified)
            if relation_mode and geometry is not None:
                verified = verified and geometry.chroma_error_p85 <= 20
            if geometry is None or not photo:
                verified = verified or (d is not None and d <= 6 and direct <= (7 if still else 12))
        detail = {"direct_error_p85": round(direct, 2)}
        if geometry:
            detail["sift_ransac"] = {k: round(v, 5) if isinstance(v, float) else v
                                      for k, v in asdict(geometry).items() if v is not None}
        memo[key] = bool(verified), detail
        return memo[key]

    def _still(self, candidate, media, asset, images, hits, memo, *, relation_mode=False):
        options = sorted(hits, key=lambda h: -h.score)[:9]
        if relation_mode and asset["kind"] == "video":
            options = sorted(hits, key=lambda h: (-h.score, h.pts))
        matches = []
        for hit in options:
            if matches and (len(matches) >= 9 or any(abs(hit.pts - m["source_ms"][0]) < 450 for m in matches)):
                continue
            ok, geometry = self._verify(hit, images, memo, still=True, photo=media.kind == asset["kind"] == "image",
                                        relation_mode=relation_mode)
            if not candidate["accepted"]:
                candidate["evidence"]["geometry"] = geometry
            if not ok:
                continue
            if relation_mode:
                candidate["evidence"].setdefault("verified_frames", []).append({
                    "query_pts_ms": media.frames[hit.query_index].pts, "source_pts_ms": hit.pts,
                    "orientation": hit.angle, "pdq_distance": hit.pdq_distance,
                    "sscd_cosine": round(hit.sscd_similarity, 5) if hit.sscd_similarity is not None else None,
                    "geometry": geometry,
                })
            candidate["accepted"] = True
            candidate["score"] = round(.75 + hit.score * .25, 5)
            if media.kind == asset["kind"] == "image":
                candidate.update(relation="same_asset", direction="same_image")
                if geometry.get("sift_ransac", {}).get("overlap", 1) < .88:
                    candidate["direction"] = "image_crop_overlap"
            elif asset["kind"] == "video":
                end = min(asset["duration"], hit.pts + max(1, hit.exposure))
                matches.append({"source_ms": [hit.pts, max(hit.pts + 1, end)], "query_ms": None})
                candidate.update(relation="frame_of", direction="query_is_catalog_frame",
                                 mappings=matches)
            else:
                frame = media.frames[hit.query_index]
                candidate.update(relation="frame_of", direction="query_contains_catalog_image")
                candidate["evidence"]["query_frame_ms"] = [frame.pts, frame.pts + frame.exposure]
            if not relation_mode or not matches:
                return

    def _video(self, candidate, media, asset, images, hits, audio, sampled, memo, *, relation_mode=False):
        settings = self.settings
        mappings = []
        strong_pdq, verified, checked = 0, 0, 0
        verified_scores = []
        proof = []
        for track in self._video_tracks(hits, media, audio, mappings, relation_mode):
            ordered = sorted(track.pairs, key=lambda item: item.score, reverse=True)
            strongest = ordered[:2]
            positions = np.linspace(0, len(track.pairs) - 1, min(len(track.pairs), 5), dtype=int)
            checks = {p.query_index: p for p in [*strongest, *(track.pairs[i] for i in positions)]}
            self.catalog.prefetch_pictures([p.frame_id for p in checks.values()], self.reference_root)
            if relation_mode:
                images.prefetch([p.query_index for p in checks.values()])
            outcomes = [(self._verify(hit, images, memo, relation_mode=relation_mode)[0], hit) for hit in checks.values()]
            positive = [hit for ok, hit in outcomes if ok]
            checked += len(outcomes)
            verified += len(positive)
            strong_pdq += sum(h.pdq_distance is not None and h.pdq_distance <= settings.pdq_strong for h in positive)
            if len(positive) < min(3, len(checks)) or len(positive) / len(checks) < .56:
                continue
            mapping = time_mapping(track, media.frames, media.duration, asset["duration"], audio, settings, sampled)
            if mapping:
                mappings.append(mapping)
                verified_scores.extend(hit.score for hit in positive)
                if relation_mode:
                    proof.extend({"query_pts_ms": media.frames[h.query_index].pts, "source_pts_ms": h.pts,
                                  "orientation": h.angle, "pdq_distance": h.pdq_distance,
                                  "sscd_cosine": round(h.sscd_similarity, 5) if h.sscd_similarity is not None else None,
                                  "distinctive_time": self._distinctive_time(h, hits),
                                  "geometry": self._verify(h, images, memo, relation_mode=True)[1]} for h in positive)
        candidate["evidence"]["video"] = {"checked_frames": checked, "verified_frames": verified,
                                          "strong_pdq_frames": strong_pdq, "segments": len(mappings)}
        if not mappings:
            return
        mappings.sort(key=lambda mapping: mapping["query_ms"])
        mappings = self._join_segments(mappings, media, asset, images, memo, relation_mode=relation_mode)
        candidate["evidence"]["video"]["segments"] = len(mappings)
        cadence = 1000 // settings.fps
        relation, direction, q, s = describe_mapping(mappings, media.duration, asset["duration"], sampled, cadence)
        candidate["evidence"]["video"].update(query_coverage=q, source_coverage=s)
        if relation_mode:
            candidate["evidence"]["verified_frames"] = proof
            candidate["evidence"]["video"]["distinctive_frames"] = sum(item["distinctive_time"] for item in proof)
        candidate.update(accepted=True, relation=relation, direction=direction, mappings=mappings,
                         score=round(.68 + .22 * np.mean(verified_scores) + .10 * q, 5))

    def _video_tracks(self, hits, media, audio, mappings, relation_mode):
        settings = self.settings
        if relation_mode:
            anchors = [hit for hit in hits if hit.pdq_distance is not None and hit.pdq_distance <= settings.pdq_strong]
            yield from find_tracks(anchors, media.frames, settings, audio)
            for sound in audio:
                if mappings:
                    break
                slope = (sound.source_end - sound.source_start) / (sound.query_end - sound.query_start)
                aligned = []
                for hit in hits:
                    clock = media.frames[hit.query_index].pts
                    predicted = sound.source_start + slope * (clock - sound.query_start)
                    if abs(hit.pts - predicted) <= min(350, settings.offset_tolerance_ms):
                        aligned.append(hit)
                yield from find_tracks(aligned, media.frames, settings, (sound,))
            if mappings:
                covered = merged_intervals(m["query_ms"] for m in mappings)
                hits = [hit for hit in hits if not any(a <= media.frames[hit.query_index].pts < b for a, b in covered)]
        yield from find_tracks(hits, media.frames, settings, audio)

    def _distinctive_time(self, chosen, hits):
        window = 1000 // self.settings.fps
        competing = max((hit.score for hit in hits if hit.query_index == chosen.query_index
                         and abs(hit.pts - chosen.pts) > window), default=0.)
        return chosen.score - competing >= .03

    def _join_segments(self, mappings, media, asset, images, memo, *, relation_mode=False):
        merged = []
        for mapping in mappings:
            if not merged:
                merged.append(mapping)
                continue
            previous = merged[-1]
            gap_start, gap_end = previous["query_ms"][1], mapping["query_ms"][0]
            left, right = previous["source_per_query"], mapping["source_per_query"]
            left_end, right_start = previous["source_ms"][1], mapping["source_ms"][0]
            if not (0 <= gap_end - gap_start <= 3000 and abs(left - right) <= .035
                    and abs(left_end + left * (gap_end - gap_start) - right_start) <= 175):
                merged.append(mapping)
                continue
            bridge = [i for i, frame in enumerate(media.frames) if gap_start <= frame.pts < gap_end]
            verdicts = []
            for i in bridge:
                pts = round(left_end + left * (media.frames[i].pts - gap_start))
                frame = self.catalog.near(asset["media_id"], pts)
                if frame is None:
                    break
                try:
                    target = self.catalog.picture(frame["id"], self.reference_root)
                    angle = min((0, 4), key=lambda a: direct_agreement(oriented(images[i], a), target))
                except Unavailable as error:
                    self.reference_errors.add(str(error))
                    break
                hit = Hit(i, frame["id"], frame["pts"], frame["until_ms"], frame["exposure"], 1., angle)
                verdicts.append(self._verify(hit, images, memo, relation_mode=relation_mode)[0])
            if bridge and (len(verdicts) != len(bridge) or sum(verdicts) < len(bridge) * .6):
                merged.append(mapping)
                continue
            if not bridge and gap_end > gap_start:
                merged.append(mapping)
                continue
            previous["query_ms"][1] = mapping["query_ms"][1]
            previous["source_ms"][1] = mapping["source_ms"][1]
        return merged

    def _inspect_audio_alignment(self, audio, media, asset, images):
        count, agreements = 0, 0
        starts = [frame.pts for frame in media.frames]
        checks = []
        for hit in sorted(audio, key=lambda h: -h.hits)[:3]:
            extent = 0 if hit.query_end - hit.query_start >= 1500 else 1200
            factors = (hit.source_end - hit.source_start) / (hit.query_end - hit.query_start)
            qa, qb = max(0, hit.query_start - extent), min(media.duration, hit.query_end + extent)
            for clock in sorted(set(map(int, np.linspace(qa, max(qa, qb - 1), 5)))):
                index = bisect_right(starts, clock) - 1
                if index < 0 or clock >= media.frames[index].until:
                    continue
                pts = round(hit.source_start + factors * (clock - hit.query_start))
                if not 0 <= pts < asset["duration"]:
                    continue
                stored = self.catalog.near(asset["media_id"], pts)
                if stored:
                    checks.append((index, stored["id"]))
        self.catalog.prefetch_pictures([ident for _, ident in checks], self.reference_root)
        for index, ident in checks:
            try:
                target = self.catalog.picture(ident, self.reference_root)
                variants = [oriented(images[index], n) for n in (0, 4)]
            except Unavailable as error:
                self.reference_errors.add(str(error))
                continue
            count += 1
            if min(direct_agreement(item, target) for item in variants) <= 32:
                agreements += 1
            elif any(geometry is not None and geometry.verified
                     for geometry in (geometric_verify(item, target) for item in variants)):
                agreements += 1
        status = "conflict" if count >= 3 and agreements == 0 else "unverified"
        return {"status": status, "aligned_frames_checked": count, "rough_agreements": agreements}


def stage(started, status, **fields):
    return {"status": status, "wall_ms": round((perf_counter() - started) * 1000, 3), **fields}


def result(query_id, candidates, started, stages, reasons):
    accepted = [candidate["media_id"] for candidate in candidates if candidate["accepted"]]
    decision = "matched" if accepted else ("uncertain" if reasons else "no_match")
    return {
        "schema_version": 1, "query_id": query_id, "decision": decision,
        "wall_ms": round((perf_counter() - started) * 1000, 3),
        "accepted_media_ids": accepted, "candidates": candidates,
        "stages": stages, "reasons": sorted(set(reasons)), "quality_comparison": None,
    }
