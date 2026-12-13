"""Track visual intersections on the original, possibly disjoint query timeline."""

from collections import defaultdict
from dataclasses import dataclass

import numpy as np

from .common import merged_intervals


@dataclass
class Hit:
    query_index: int
    frame_id: int
    pts: int
    until: int
    exposure: int
    score: float
    angle: int
    pdq_distance: int | None = None
    sscd_similarity: float | None = None


@dataclass
class Track:
    pairs: list[Hit]
    slope: float
    offset: float


def find_tracks(hits, frames, settings, audio=()):
    if not hits:
        return []
    slopes = [1., .5, .67, .8, .9, .95, 1.05, 1.1, 1.2, 1.33, 1.5, 2.]
    for hit in audio:
        if .4 <= hit.time_factor <= 2.5:
            slopes.append(hit.time_factor)
    by_query = defaultdict(list)
    for item in hits:
        by_query[item.query_index].append(item)
    pool = [hit for candidates in by_query.values()
            for hit in sorted(candidates, key=lambda h: h.score, reverse=True)[:16]]
    tracks = []
    while len(pool) >= settings.min_visual_frames and len(tracks) < 12:
        chosen = _best_track(pool, frames, slopes, settings)
        if not chosen:
            break
        start = frames[chosen.pairs[0].query_index].pts
        end = frames[chosen.pairs[-1].query_index].until
        tracks.append(chosen)
        pool = [h for h in pool if not start <= frames[h.query_index].pts < end]
    return sorted(tracks, key=lambda t: frames[t.pairs[0].query_index].pts)


def _best_track(pool, frames, slopes, settings):
    query_time = np.array([frames[h.query_index].pts for h in pool], dtype=np.float64)
    ref_time = np.array([h.pts for h in pool], dtype=np.float64)
    weight = np.array([h.score ** 3 for h in pool], dtype=np.float64)
    step = 1000 // settings.fps
    best_rank, best = 0., None
    for slope in dict.fromkeys(round(s, 4) for s in slopes):
        offsets = ref_time - slope * query_time
        bins = np.round(offsets / max(150, step / 2)).astype(np.int64)
        keys, inverse = np.unique(bins, return_inverse=True)
        votes = np.bincount(inverse, weights=weight)
        for seed in np.argsort(votes)[-4:]:
            offset = float(np.median(offsets[bins == keys[seed]]))
            residual = np.abs(offsets - offset)
            picked = _ordered_pairs(pool, frames, residual, step, settings.offset_tolerance_ms)
            for group in picked:
                if len(group) < settings.min_visual_frames:
                    continue
                chosen = [pool[i] for i in group]
                score = sum(h.score ** 2 for h in chosen)
                error = float(np.mean(residual[group]))
                scale_penalty = 1.0 - min(.12, abs(slope - 1) * .13)
                rank = score * scale_penalty / (1 + error / 1500)
                if rank > best_rank:
                    best = Track(chosen, slope, float(np.median(offsets[group])))
                    best_rank = rank
    return best


def _ordered_pairs(pool, frames, residual, step, tolerance):
    per_query = defaultdict(list)
    for i in np.flatnonzero(residual <= tolerance):
        per_query[pool[i].query_index].append(i)
    groups = []
    group = []
    last_pt = -1
    for query in sorted(per_query):
        if group and frames[query].pts - frames[pool[group[-1]].query_index].until > max(1500, step * 2):
            groups.append(group)
            group, last_pt = [], -1
        options = [i for i in per_query[query] if pool[i].pts > last_pt]
        if not options:
            continue
        best = max(options, key=lambda i: pool[i].score - residual[i] / (tolerance * 2.7))
        group.append(best)
        last_pt = pool[best].pts
    if group:
        groups.append(group)
    return groups


def time_mapping(track, frames, duration, source_duration, audio, settings, sampled):
    step = 1000 // settings.fps
    first, last = (frames[track.pairs[i].query_index] for i in (0, -1))
    start, end = first.pts, min(duration, last.until)
    slope, offset = track.slope, track.offset
    first_q, last_q = first.pts, last.pts
    middle = (start + end) / 2
    compatible = []
    for item in audio:
        if item.hits < settings.audio_min_hits or not item.query_start - step <= middle <= item.query_end + step:
            continue
        aq, ass = item.query_end - item.query_start, item.source_end - item.source_start
        if aq <= 0 or ass <= 0:
            continue
        speed = ass / aq
        intercept = item.source_start - speed * item.query_start
        if abs((speed - slope) * middle + intercept - offset) <= min(480, settings.offset_tolerance_ms):
            compatible.append((item.hits, speed, intercept, item.backend))
    used = None
    if compatible:
        _, slope, offset, used = max(compatible)
    elif last_q - first_q >= 5 * step:
        q = np.array([frames[h.query_index].pts for h in track.pairs], dtype=np.float64)
        s = np.array([h.pts for h in track.pairs], dtype=np.float64)
        fitted, fitted_offset = np.polyfit(q, s, 1)
        if abs(fitted - slope) <= .09:
            slope, offset = (1., float(np.median(s - q))) if abs(fitted - 1) <= .027 else (fitted, fitted_offset)
    if not sampled and start <= step:
        start = 0
    if not sampled and duration - end <= step:
        end = duration
    start = max(start, round(-offset / slope), 0)
    end = min(end, round((source_duration - offset) / slope), duration)
    s0, s1 = max(0, round(slope * start + offset)), min(source_duration, round(slope * end + offset))
    if end <= start or s1 <= s0:
        return None
    return {"source_ms": [s0, s1], "query_ms": [start, end],
            "source_per_query": round(slope, 5), "audio_refinement": used}


def describe_mapping(mappings, query_duration, source_duration, sampled, cadence):
    q = merged_intervals([m["query_ms"] for m in mappings])
    s = merged_intervals([m["source_ms"] for m in mappings])
    q_fraction = sum(b - a for a, b in q) / max(1, query_duration)
    s_fraction = sum(b - a for a, b in s) / max(1, source_duration)
    near_full = (len(mappings) == 1 and q_fraction >= .92 and s_fraction >= .92 and
                 q[0][0] <= cadence and s[0][0] <= cadence and
                 query_duration - q[0][1] <= cadence and source_duration - s[0][1] <= cadence)
    if sampled:
        relation, direction = "partial", "sampled_overlap"
    elif near_full:
        relation, direction = "same_asset", "full_asset_in_catalog"
    elif len(mappings) == 1 and q_fraction >= .88:
        relation, direction = "partial", "query_is_catalog_excerpt"
    elif s_fraction >= .88:
        relation, direction = "partial", "query_contains_catalog_excerpt"
    else:
        relation, direction = "partial", "overlapping_segments"
    return relation, direction, round(q_fraction, 5), round(s_fraction, 5)
