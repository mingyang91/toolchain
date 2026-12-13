"""Exercise real CLI backcheck on a small, already-known private fixture split."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import subprocess
import sys

from jsonschema import Draft202012Validator

from evaluate import MODULE, jsonl, rows
from mfp.common import atomic_json, local_output


def validator(name):
    schema = json.loads((MODULE / "schemas" / name).read_text())
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema)


def cli(config, directory, media, events, batches, sources=None):
    directory.mkdir()
    command = [sys.executable, "-B", "-m", "mfp", "--config", config, "--catalog", directory / "catalog"]
    if sources:
        command += ["--sources", sources]

    def run(arguments, validator, file):
        log = directory / file
        with log.open("w") as output:
            subprocess.run([*command, *arguments], cwd=MODULE, stdout=output, check=True)
        parsed = rows(log)
        for row in parsed:
            validator.validate(row)
        return parsed

    old, relation = validator("v1.schema.json"), validator("relations.v1.schema.json")
    offset = 0
    for number, count in enumerate(batches):
        manifest = directory / f"input-{number}.jsonl"
        batch = events[offset:offset + count]
        offset += count
        jsonl(manifest, batch)
        indexed = run(["apply", "--root", media, "--input", manifest, "--metadata", directory / f"index-{number}.json"],
                      old, f"indexed-{number}.jsonl")
        assert len(indexed) == len(batch) and all(row["status"] == "indexed" for row in indexed), indexed
    edges = run(["relations"], relation, "relations.jsonl")
    groups = run(["duplicate-groups"], relation, "groups.jsonl")
    assert edges[0]["status"] == groups[0]["status"] == "ready", edges[0]
    return edges[1:], groups[1:]


def signatures(edges, groups):
    links = {}
    for row in edges:
        evidence = dict(row["evidence"])
        if "panako_cached" in evidence:
            evidence["panako_cached"] = [(hit["backend"], hit["time_factor"], hit["frequency_factor"],
                                          hit["source_start"] - hit["query_start"], hit["source_end"] - hit["query_end"])
                                         for hit in evidence["panako_cached"]]
        pair = (row["a"]["media_id"], row["b"]["media_id"])
        links[pair] = row["relation"], row["direction"], row["mappings"], evidence
    pairs = {r["edge_id"]: (r["a"]["media_id"], r["b"]["media_id"]) for r in edges}
    memberships = {g["group_id"]: ([m["media_id"] for m in g["members"]], [pairs[i] for i in g["direct_edge_ids"]]) for g in groups}
    return links, memberships


def audio_drift(forward, reverse):
    def by_pair(edges):
        return {(r["a"]["media_id"], r["b"]["media_id"]): r["evidence"].get("panako_cached", []) for r in edges}

    left, right = by_pair(forward), by_pair(reverse)
    drift = []
    for pair in sorted(left.keys() & right.keys()):
        if left[pair] == right[pair]:
            continue
        for a, b in zip(left[pair], right[pair], strict=True):
            difference = max(abs(a[name] - b[name]) for name in ("query_start", "query_end", "source_start", "source_end"))
            assert difference <= 500, (pair, difference)
            drift.append({"pair": pair, "maximum_endpoint_ms": difference, "hits_forward": a["hits"], "hits_reverse": b["hits"]})
    return drift


def expected_edges(selected, edges, groups):
    links = {(r["a"]["media_id"], r["b"]["media_id"]): r for r in edges}
    group_pairs = {e for g in groups for e in g["direct_edge_ids"]}
    checked = 0
    for row in selected:
        for target in row.get("negative_pair_media_ids", []):
            negative = links.get(tuple(sorted((row["id"], target))))
            if row.get("audio_same_source"):
                assert negative and negative["relation"] == "same_audio_different_visual", (row["id"], negative)
                assert negative["evidence"]["audio_visual_check"]["aligned_frames_checked"] >= 3
                assert negative["edge_id"] not in group_pairs
            else:
                assert negative is None, (row["id"], negative)
            checked += 1
        for target in row.get("target_media_ids", []):
            ident = row["id"]
            edge = links.get(tuple(sorted((ident, target))))
            assert edge, (ident, target, "missing direct edge")
            side = "a" if edge["a"]["media_id"] == ident else "b"
            other = "a" if side == "b" else "b"
            relation = row["expected_relation"]
            if relation == "same_asset":
                assert edge["relation"] in {"content_equivalent", "byte_identical", "jpeg_equivalent"}, edge
                assert edge["direction"] == "symmetric" and edge["edge_id"] in group_pairs, edge
            else:
                assert edge["edge_id"] not in group_pairs, edge
                if relation == "frame_of":
                    assert edge["relation"] == "screenshot" and edge["direction"] == f"{side}_in_{other}", edge
                else:
                    assert edge["relation"] in {"contains", "overlap"}, edge
            for expected in row["mappings"]:
                if expected["target_media_id"] != target or expected["source_ms"] is None:
                    continue
                found = False
                for mapping in edge["mappings"]:
                    source = mapping[f"{other}_ms"]
                    query = mapping[f"{side}_ms"]
                    if source is None or (expected["query_ms"] is None) != (query is None):
                        continue
                    errors = [abs(x - y) for x, y in zip(expected["source_ms"], source)]
                    if query is not None:
                        errors.extend(abs(x - y) for x, y in zip(expected["query_ms"], query))
                    if max(errors) <= 1500:
                        found = True
                assert found, (ident, expected, edge["relation"], edge["mappings"])
            assert edge["confidence"] in {"verified_visual", "byte_proof"} and edge["evidence"], edge
            checked += 1
    return checked


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--fixtures", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--split", choices=("calibration", "holdout"), default="calibration")
    args = parser.parse_args()
    output = local_output(args.output)
    output.mkdir(parents=True, mode=0o700)
    media = args.fixtures.resolve() / "private"
    if output.is_relative_to(args.fixtures.resolve()):
        raise ValueError("write outputs outside the fixture directory")
    selected = [r for r in rows(media / "truth.jsonl") if r["split"] == args.split]
    events = [{"schema_version": 1, "op": "upsert", "media_id": r["id"], "path": r["path"]} for r in selected]
    first = cli(args.config, output / "forward", media, events, [len(events)])
    print(f"{args.split} forward: {len(first[0])} direct edges", flush=True)
    reverse = cli(args.config, output / "reverse", media, events[::-1], [len(events) // 2, len(events) - len(events) // 2])
    checked = [expected_edges(selected, *result) for result in (first, reverse)]
    signature, backwards = signatures(*first), signatures(*reverse)
    assert signature == backwards, {
        "forward_only": sorted(signature[0].keys() - backwards[0].keys()),
        "reverse_only": sorted(backwards[0].keys() - signature[0].keys()),
        "different": [k for k in signature[0].keys() & backwards[0].keys() if signature[0][k] != backwards[0][k]],
    }
    drift = audio_drift(first[0], reverse[0])
    atomic_json(output / "summary.json", {"split": args.split, "known_fixture": True, "assets": len(events),
                "fixture_pairs_asserted": checked, "relation_counts": dict(Counter(r["relation"] for r in first[0])),
                "groups": len(first[1]), "relation_signature_agreement": True, "panako_native_drift": drift})
    print(f"{args.split}: {checked[0]} known pairs and full forward/reverse signatures verified")


if __name__ == "__main__":
    main()
