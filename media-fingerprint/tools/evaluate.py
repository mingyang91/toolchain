"""Run ADAPTER v1 locally with isolated split catalogs and a pre-holdout freeze."""

import argparse
from collections import Counter
from hashlib import sha256
from importlib.metadata import distribution as installed_distribution, version
import json
import math
import os
from pathlib import Path
import platform
import shutil
from statistics import median
import subprocess
import sys
from time import perf_counter

MODULE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MODULE))

from mfp.common import Settings, atomic_json, digest_file, local_output


def rows(path):
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def jsonl(path, values):
    path.write_text("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in values))


def identity(config, fixtures):
    settings = Settings.load(config)
    files = [*MODULE.glob("mfp/*.py"), MODULE / "schemas" / "v1.schema.json", Path(__file__).resolve()]
    logic = {str(p.relative_to(MODULE)): digest_file(p) for p in sorted(files)}
    executables = {"ffmpeg": shutil.which("ffmpeg"), "olaf": settings.olaf,
                   "panako": settings.panako_jar, "sscd": settings.sscd_weight,
                   "java": shutil.which(settings.java), "djxl": shutil.which("djxl")}
    opencv = installed_distribution("opencv-python-headless")
    cv_native = [p for p in opencv.files if p.parts[0] == "cv2" and p.name.startswith("cv2.")
                 and p.suffix in (".so", ".pyd")]
    return {
        "schema_version": 1, "settings_sha256": settings.digest(), "settings": settings.public(),
        "source_sha256": sha256(json.dumps(logic, sort_keys=True).encode()).hexdigest(),
        "source_files": logic,
        "dependencies": {k: digest_file(v) for k, v in executables.items() if v},
        "opencv_native": {p.name: digest_file(opencv.locate_file(p)) for p in cv_native},
        "packages": {k: version(k) for k in ("torch", "av", "numpy", "pillow",
                                              "opencv-python-headless", "pdqhash", "faiss-cpu")},
        "fixture_settings_sha256": digest_file(fixtures / "settings.json"),
        "scorer_sha256": digest_file(fixtures / "score_matcher.py"),
        "python": platform.python_version(), "platform": platform.platform(),
    }


def execute(args, log):
    started = perf_counter()
    with log.open("ab") as errors:
        subprocess.run([str(x) for x in args], cwd=MODULE, stderr=errors, check=True)
    return (perf_counter() - started) * 1000


def extra_counts(split_truth, matches):
    counts = Counter()
    false_cases = {}
    for gt, result in zip(split_truth, matches):
        if not gt["target_media_ids"]:
            name = ("shared_music" if gt["audio_same_source"] else
                    "burst" if gt["kind"] == "image" else "similar_video")
            false_cases[name] = {
                "decision": result["decision"],
                "accepted_count": len(result["accepted_media_ids"]),
                "rejections": sorted({c["rejection"] for c in result["candidates"] if "rejection" in c}),
            }
        for candidate in result["candidates"]:
            if candidate["accepted"]:
                counts["accepted_segments"] += len(candidate["mappings"])
                if candidate["relation"] == "frame_of":
                    counts["accepted_frames"] += len(candidate["mappings"])
                for mapping in candidate["mappings"]:
                    counts["audio_refined"] += bool(mapping.get("audio_refinement"))
        counts["expected_segments"] += sum(m["source_ms"] is not None for m in gt["mappings"])
    return {"negative_cases": false_cases, "segment_counts": counts}


def distribution(values):
    values = sorted(values)
    return {"n": len(values), "p50": median(values), "p95": values[math.ceil(len(values) * .95) - 1]}


def freeze(args, profile):
    calibration = args.output / "calibration" / "warm.score.json"
    record = args.output / "calibration" / "profile.json"
    if not calibration.is_file() or json.loads(record.read_text()) != profile:
        raise ValueError("freeze requires a scored calibration run with the same implementation and configuration")
    target = args.output / "freeze.json"
    if target.exists():
        raise ValueError("this run already has a freeze")
    atomic_json(target, {"profile": profile, "calibration_score_sha256": digest_file(calibration)})


def evaluate(args, profile):
    split = args.action
    if split == "holdout":
        frozen = json.loads((args.output / "freeze.json").read_text())
        score = args.output / "calibration" / "warm.score.json"
        if frozen["profile"] != profile or frozen["calibration_score_sha256"] != digest_file(score):
            raise ValueError("holdout requires the exact frozen profile and calibration score")
    generated = args.output / split
    generated.mkdir(mode=0o700)
    private_root = args.fixtures / "private"
    truth = private_root / "truth.jsonl"
    selected = [r for r in rows(truth) if r["split"] == split]
    index = [{"schema_version": 1, "op": "upsert", "media_id": r["id"], "path": r["path"]}
             for r in selected if r["role"] == "reference"]
    query_truth = [r for r in selected if r["role"] == "query"]
    queries = [{"schema_version": 1, "query_id": r["id"], "path": r["path"]} for r in query_truth]
    index_manifest, query_manifest = generated / "index.jsonl", generated / "queries.jsonl"
    jsonl(index_manifest, index)
    jsonl(query_manifest, queries)
    atomic_json(generated / "profile.json", profile)
    cli = [sys.executable, "-B", "-m", "mfp", "--config", args.config, "--catalog", generated / "catalog"]
    common = ["--root", private_root, "--split", split]
    index_run = generated / "run.json"
    log = generated / "subprocess.log"
    index_process = execute([*cli, "apply", *common, "--input", index_manifest,
                             "--out", generated / "indexed.jsonl", "--metadata", index_run], log)
    warm, cold = generated / "warm.jsonl", generated / "cold.jsonl"
    warm_process = execute([*cli, "query-batch", *common, "--input", query_manifest,
                            "--out", warm, "--metadata", generated / "warm.run.json"], log)
    outputs = []
    cold_processes = []
    if args.cold:
        # Fresh process and empty model/FAISS in-process caches. OS page cache is left alone.
        one_path = generated / "cold.one.jsonl"
        for event in queries:
            cold_processes.append(execute([*cli, "query", *common, "--id", event["query_id"],
                                           "--path", event["path"], "--out", one_path], log))
            outputs.extend(rows(one_path))
        jsonl(cold, outputs)
        one_path.unlink()
    for result_path in [warm] + ([cold] if args.cold else []):
        score = generated / f"{result_path.stem}.score.json"
        execute([sys.executable, "-B", args.fixtures / "score_matcher.py", truth, result_path,
                 "--split", split, "--run-metadata", index_run, "--output", score], log)
    atomic_json(generated / "summary.json", {
        "schema_version": 1, "split": split, "fixture_total": len(selected),
        "host": args.machine, "concurrency": {"requests": 1, "threads": profile["settings"]["threads"]},
        "index_process_wall_ms": index_process, "warm_process_wall_ms": warm_process,
        "cold_process_ms": distribution(cold_processes) if cold_processes else None,
        "cache_definition": "fresh processes for cold; sequential on one catalog/model process for warm batch",
        "evaluation_purpose": profile["evaluation_purpose"],
        **extra_counts(query_truth, rows(warm)),
    })
    print(f"{split}: {len(index)} references and {len(queries)} queries scored")


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("calibration", "freeze", "holdout"))
    parser.add_argument("--fixtures", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--machine", default=platform.platform())
    parser.add_argument("--cold", action="store_true")
    parser.add_argument("--regression", action="store_true", help="mark the fixture split as already known")
    args = parser.parse_args()
    args.fixtures = args.fixtures.resolve(strict=True)
    args.config = args.config.resolve(strict=True)
    args.output = local_output(args.output)
    if args.output.is_relative_to(args.fixtures):
        raise ValueError("write all acceptance outputs outside the fixture tree")
    args.output.mkdir(mode=0o700, parents=True, exist_ok=True)
    profile = identity(args.config, args.fixtures)
    profile["evaluation_purpose"] = "regression_known_fixtures" if args.regression else "independent_split_protocol"
    if args.action == "freeze":
        freeze(args, profile)
    else:
        evaluate(args, profile)


if __name__ == "__main__":
    main()
