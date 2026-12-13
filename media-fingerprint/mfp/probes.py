"""Independent local lookup and bounded fragment queries for stdin/stdout clients."""

from dataclasses import replace
import json
import re
from pathlib import Path
from tempfile import TemporaryDirectory, TemporaryFile
from time import perf_counter

from .aliases import DIGEST_FIELDS, key_tuple, query_parts
from .common import relative_input
from .matcher import FrameSpool
from .media import VIDEO_SUFFIXES, extract_audio
from .relations import public_id
from .sources import DATALESS


MAX_REQUEST_LINE = 256 * 1024
MAX_FRAGMENT_BYTES = 12 * 1024 * 1024
MAX_FRAGMENTS = 4


def request_identity(row):
    if (not isinstance(row, dict) or type(row.get("schema_version")) is not int or row["schema_version"] != 1
            or not isinstance(row.get("request_id"), str) or not 0 < len(row["request_id"]) <= 512
            or row.get("op") not in ("shallow", "deep")):
        raise ValueError("invalid probe request")
    return row["request_id"], row["op"]


def shallow(catalog, row):
    size, limit = row.get("size_bytes"), row.get("limit", 100)
    offset = row.get("offset", 0)
    if (("size_bytes" in row and (type(size) is not int or not 0 <= size < 2**63))
            or type(limit) is not int or not 0 < limit <= 1000 or type(offset) is not int or not 0 <= offset < 2**63):
        raise ValueError("invalid shallow size_bytes, offset or limit")
    keys = DIGEST_FIELDS
    provided = row.keys() & keys.keys()
    if row.keys() - (keys.keys() | {"schema_version", "request_id", "op", "size_bytes", "limit", "offset", "source_key"}) or len(provided) > 1:
        raise ValueError("supply at most one digest")
    algorithm = next(iter(provided), None)
    key = key_tuple(row["source_key"]) if "source_key" in row else None
    if key is not None and (size is not None or algorithm is not None):
        raise ValueError("query a source key independently of size and digest")
    if size is None and algorithm is None and key is None:
        raise ValueError("shallow lookup requires size, a digest or a source key")
    value = row.get(algorithm)
    if algorithm and (not isinstance(value, str) or not re.fullmatch(rf"[0-9a-f]{{{keys[algorithm]}}}", value)):
        raise ValueError("invalid lookup digest")
    with catalog.lock():
        sql, parameters = query_parts(size, algorithm, value, key)
        total = catalog.db.execute(f"SELECT count(*) FROM ({sql})", parameters).fetchone()[0]
        matches = catalog.db.execute(f"SELECT * FROM ({sql}) ORDER BY media_id,match_role,alias_id LIMIT ? OFFSET ?",
                                     (*parameters, limit, offset))
        candidates = []
        for match in matches:
            item = {"media_id": public_id(match["media_id"]), "kind": match["kind"], "duration_ms": match["duration"],
                    "revision": match["revision"], "match_role": match["match_role"], "source_revision": match["source_revision"]}
            if match["match_role"] == "source_alias":
                item.update(alias_ref=match["alias_id"], coverage=match["coverage"], mappings=json.loads(match["mappings"]))
            candidates.append(item)
        return {"lookup": "source_key" if key else algorithm or "size", "offset": offset,
                "total_candidates": total, "truncated": offset + len(candidates) < total, "candidates": candidates}


def _fragment(root, item):
    if (not isinstance(item, dict) or item.keys() - {"path", "original_start_ms", "byte_span"}
            or not isinstance(item.get("path"), str)):
        raise ValueError("invalid deep fragment")
    start = item.get("original_start_ms")
    span = item.get("byte_span")
    if start is None and span is None:
        raise ValueError("deep fragment needs an original time or byte position")
    if start is not None and (type(start) is not int or not 0 <= start < 2**53):
        raise ValueError("invalid fragment time")
    if span is not None and (not isinstance(span, list) or len(span) != 2
                             or any(type(x) is not int for x in span) or not 0 <= span[0] < span[1] < 2**63):
        raise ValueError("invalid fragment byte span")
    path = relative_input(root, item["path"])
    info = path.stat()
    if (not path.is_file() or getattr(info, "st_flags", 0) & DATALESS or path.suffix.lower() not in VIDEO_SUFFIXES):
        raise ValueError("fragment must be a materialized local video")
    if span is not None and span[1] - span[0] != info.st_size:
        raise ValueError("fragment byte span length differs from the file")
    return path, start, span, info.st_size


def deep(matcher, root, row):
    if root is None or row.keys() - {"schema_version", "request_id", "op", "fragments"}:
        raise ValueError("deep requires a fragment root")
    fragments = row.get("fragments")
    if not isinstance(fragments, list) or not 0 < len(fragments) <= MAX_FRAGMENTS:
        raise ValueError("deep requires between one and four fragments")
    items = [_fragment(root, item) for item in fragments]
    if not 0 < sum(item[3] for item in items) <= MAX_FRAGMENT_BYTES:
        raise ValueError("deep fragment byte budget exceeded")
    settings = replace(matcher.settings, max_asset_seconds=min(120, matcher.settings.max_asset_seconds))
    results = []
    with matcher.catalog.lock():
        matcher.reference_root = None
        for path, offset, span, size in items:
            started = perf_counter()
            matcher.reference_errors.clear()
            with (TemporaryDirectory(dir=matcher.catalog.staging, prefix="query-") as temp,
                  TemporaryFile(dir=temp) as pixels):
                frames = FrameSpool(pixels, settings.model_batch)
                media, decoder, reason = matcher._decode_query(path, frames, settings)
                media.frames = frames.frames
                wavs = []
                if media.audio:
                    wav = Path(temp) / "query.wav"
                    if extract_audio(path, wav, media):
                        wavs.append((wav, media.duration, 0))
                result = matcher._match(row["request_id"], media, wavs, started, sampled=True, images=frames,
                                        unavailable=("fragment_coverage_only",))
                result["stages"]["decode"].update(decoder=decoder, reason=reason, codec=media.codec)
            if offset is not None:
                _shift_query(result, offset)
            results.append({"original_start_ms": offset, "byte_span": span, "input_bytes": size,
                            "axis": "original_ms" if offset is not None else "fragment_ms", "result": result})
    return {"fragments": results}


def _shift_query(result, offset):
    for candidate in result["candidates"]:
        for mapping in candidate["mappings"]:
            if mapping["query_ms"] is not None:
                mapping["query_ms"] = [x + offset for x in mapping["query_ms"]]
        evidence = candidate["evidence"]
        if "query_frame_ms" in evidence:
            evidence["query_frame_ms"] = [x + offset for x in evidence["query_frame_ms"]]
        for name in ("olaf", "panako"):
            for hit in evidence.get(name, []):
                hit["query_start"] += offset
                hit["query_end"] += offset


def execute(matcher, root, row, *, op=None):
    ident, requested = request_identity(row)
    if op is not None and op != requested:
        raise ValueError(f"{op} requires a matching request op")
    data = shallow(matcher.catalog, row) if requested == "shallow" else deep(matcher, root, row)
    return {"schema_version": 1, "request_id": ident, "op": requested, "status": "ok", **data}


def stream(matcher, root, source, *, sources=None):
    while line := source.readline(MAX_REQUEST_LINE + 1):
        if len(line) > MAX_REQUEST_LINE:
            while not line.endswith(b"\n") and (line := source.readline(MAX_REQUEST_LINE + 1)):
                pass
            yield {"schema_version": 1, "request_id": None, "status": "error", "reason": "request_too_large"}
            continue
        if not line.strip():
            continue
        ident = None
        try:
            row = json.loads(line)
            ident, _ = request_identity(row)
            matcher.catalog.sources.reload(sources)
            yield execute(matcher, root, row)
        except (OSError, TypeError, ValueError, RuntimeError):
            yield {"schema_version": 1, "request_id": ident, "status": "error", "reason": "invalid_or_unavailable_request"}
