"""Seed the mfp catalog with the browser harness's synthetic PNGs."""

import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys


def write_rows(path, rows):
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--mfp-root", type=Path, required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--python", type=Path, default=Path(sys.executable))
    args = parser.parse_args()
    samples, output, mfp_root, config = (path.resolve() for path in (args.samples, args.output, args.mfp_root, args.config))
    if output.is_relative_to(Path(__file__).resolve().parents[2]) or output.is_relative_to(mfp_root):
        parser.error("output must be independent of both source trees")
    output.mkdir(mode=0o700)
    rows = {row["name"]: row for row in json.loads((samples / "sample-stats.json").read_text())}
    for name in ("base", "short", "alias"):
        sample = samples / (name + ".png")
        if sample.is_symlink() or not sample.is_file() or sample.stat().st_size > 1_048_576:
            parser.error("expected a bounded synthetic PNG")
        contents = sample.read_bytes()
        expected = rows[name]
        if (len(contents) != expected["bytes"] or hashlib.sha256(contents).hexdigest() != expected["whole"]
                or hashlib.sha256(contents[:262_144]).hexdigest() != expected["digest"]):
            parser.error("synthetic fixture SHA or size differs")
    events = [{"schema_version": 2, "op": "upsert", "revision": 1, "media_id": f"fixture-{name}",
               "path": f"{name}.png", "sha256": rows[name]["whole"]} for name in ("base", "short")]
    alias = rows["alias"]
    events[0]["source_aliases"] = [{"size_bytes": alias["bytes"], "prefix_sha256": alias["digest"],
                                   "sha256": alias["whole"], "coverage": "unknown"}]
    inputs = output / "events.jsonl"
    probes = output / "probes.jsonl"
    write_rows(inputs, events)
    write_rows(probes, [{"schema_version": 1, "request_id": name, "op": "shallow", "size_bytes": rows[name]["bytes"],
                         "prefix_sha256": rows[name]["digest"]} for name in ("base", "short", "alias", "middle", "miss", "size")])
    command = [str(args.python.absolute()), "-B", "-m", "mfp", "--config", str(config), "--catalog", str(output / "catalog")]
    with (output / "apply.jsonl").open("w") as receipts:
        subprocess.run([*command, "apply-revisions", "--root", str(samples), "--input", str(inputs)],
                       cwd=mfp_root, stdout=receipts, check=True)
    with (output / "shallow.jsonl").open("w") as answers:
        subprocess.run([*command, "shallow", "--input", str(probes)], cwd=mfp_root, stdout=answers, check=True)
    replies = [json.loads(line) for line in (output / "shallow.jsonl").read_text().splitlines()]
    if [reply["request_id"] for reply in replies] != ["base", "short", "alias", "middle", "miss", "size"]:
        raise RuntimeError("unexpected set of shallow replies")
    for reply in replies:
        name = reply["request_id"]
        expected = [] if name in {"miss", "size"} else ["source_alias" if name == "alias" else "archive_object"]
        if reply["status"] != "ok" or [item["match_role"] for item in reply["candidates"]] != expected:
            raise RuntimeError(f"unexpected shallow result for synthetic sample {name}")
    print(output / "catalog")


if __name__ == "__main__":
    main()
