"""Verify the default four-window plan and local relation directions."""

import argparse
import json
import os
from pathlib import Path
import sys

from check_network import MODULE, execute_case, ff, run_json, source_record
from jsonschema import Draft202012Validator

from mfp.common import atomic_json, local_output


def generate(media):
    full, clip = media / "full.mp4", media / "middle.mp4"
    ff("-f", "lavfi", "-i", "color=c=0x142033:s=320x180:r=25:d=120",
       "-f", "lavfi", "-i", "testsrc2=s=320x180:r=25:d=12",
       "-f", "lavfi", "-i", "sine=frequency=537:sample_rate=48000:duration=120",
       "-filter_complex_threads", "2", "-filter_complex",
       "[1:v]setpts=PTS+60/TB[cue];[0:v][cue]overlay=eof_action=pass:enable='gte(t,60)*lt(t,72)'[video]",
       "-map", "[video]", "-map", "2:a:0", "-t", "120", "-c:a", "aac", "-b:a", "48k",
       "-c:v", "libx264", "-g", "50", "-keyint_min", "50", "-threads", "2", "-preset", "veryfast",
       "-b:v", "680k", "-minrate", "680k", "-maxrate", "680k", "-bufsize", "1360k",
       "-x264-params", "nal-hrd=cbr:scenecut=0", full)
    ff("-ss", "60", "-i", full, "-t", "12", "-c:v", "copy", "-an", clip)
    return full, clip


def indexed(cli, root, ident, media, validator):
    path = root / f"{ident}.jsonl"
    atomic_json(path, {"schema_version": 1, "op": "upsert", "media_id": ident, "path": media.name})
    status, = run_json(cli, ["apply", "--root", root, "--input", path], validator)
    assert status["status"] == "indexed"


def position(span, start, end):
    return abs(span[0] - start) <= 1000 and abs(span[1] - end) <= 1000


def local(cli, root, src, ident, direction, relation, validator):
    row, = run_json(cli, ["query", "--root", root, "--path", src.name, "--id", direction], validator)
    assert row["accepted_media_ids"] == [ident], row["decision"]
    candidate = row["candidates"][0]
    assert candidate["direction"] == direction and candidate["relation"] == relation, candidate
    return row


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    output = local_output(args.output)
    output.mkdir(mode=0o700, parents=True)
    media = output / "media"
    media.mkdir()
    full, clip = generate(media)
    schema = json.loads((MODULE / "schemas/v1.schema.json").read_text())
    Draft202012Validator.check_schema(schema)
    validator = Draft202012Validator(schema)
    cli = [sys.executable, "-B", "-m", "mfp", "--config", args.config.resolve(), "--catalog"]
    short_sources = output / "short-sources.jsonl"
    atomic_json(short_sources, source_record("SHORT", clip))
    catalog_short = [*cli, output / "short-catalog", "--sources", short_sources]
    indexed(catalog_short, media, "SHORT", clip, validator)
    result = execute_case(catalog_short, validator, {"/full.mp4": full}, output, "four_windows", "/full.mp4", (),
                          max_requests=96, timeout=25)
    windows = [value["requested_ms"] for value in result["windows"]]
    assert windows == [[0, 12000], [30000, 42000], [60000, 72000], [90000, 102000]], windows
    assert result["video_coverage"] >= .95 and result["audio_coverage"] >= .95
    assert result["server_written_body_bytes"] < full.stat().st_size
    row = json.loads((output / "four_windows.json").read_text())
    candidate, = [c for c in row["candidates"] if c["accepted"]]
    assert candidate["media_id"] == "SHORT" and candidate["direction"] == "sampled_overlap"
    segment, = candidate["mappings"]
    assert position(segment["query_ms"], 60000, 72000) and position(segment["source_ms"], 0, 12000)
    contains = local(catalog_short, media, full, "SHORT", "query_contains_catalog_excerpt", "partial", validator)
    full_sources = output / "full-sources.jsonl"
    atomic_json(full_sources, source_record("FULL", full))
    catalog_full = [*cli, output / "full-catalog", "--sources", full_sources]
    indexed(catalog_full, media, "FULL", full, validator)
    excerpt = local(catalog_full, media, clip, "FULL", "query_is_catalog_excerpt", "partial", validator)
    whole = local(catalog_full, media, full, "FULL", "full_asset_in_catalog", "same_asset", validator)
    atomic_json(output / "summary.json", {
        "schema_version": 1, "source_bytes": full.stat().st_size, "network": result,
        "network_mapping": segment,
        "local_query_contains_catalog_excerpt": contains,
        "local_query_is_catalog_excerpt": excerpt,
        "local_full_asset": whole,
    })
    print("four default 12-second windows, middle-only match, and three local directions verified")


if __name__ == "__main__":
    main()
