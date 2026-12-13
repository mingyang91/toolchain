"""Versioned local media catalog and matcher CLI."""

import argparse
from importlib.metadata import version
import json
import os
from pathlib import Path
import platform
import shutil
import sys
from time import perf_counter

from . import __version__
from .catalog import Catalog, apply_event_identity, ordered_event_identity
from .common import Settings, atomic_json, atomic_write, local_output
from .matcher import Matcher
from .media import IMAGE_SUFFIXES, VIDEO_SUFFIXES
from .relations import export as export_relations
from .sources import source_manifest
from .visual import SSCD, Unavailable


def write_rows(rows, output):
    if output:
        path = local_output(output)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        atomic_write(path, lambda temp: _write_file(temp, rows))
    else:
        _emit(sys.stdout, rows)


def _write_file(file, rows):
    with file.open("w") as output:
        _emit(output, rows)


def _emit(output, rows):
    for row in rows:
        print(json.dumps(row, ensure_ascii=False, allow_nan=False), file=output, flush=True)


def input_rows(path):
    entries = []
    with (sys.stdin if path == "-" else Path(path).open()) as stream:
        for number, line in enumerate(stream, 1):
            if not line.strip():
                continue
            try:
                row = json.loads(line)
            except ValueError as error:
                raise ValueError(f"invalid JSON on line {number}") from error
            if not isinstance(row, dict):
                raise ValueError(f"expected JSON object on line {number}")
            entries.append(row)
    return entries


def query_identity(row):
    if type(row.get("schema_version")) is not int or row["schema_version"] != 1:
        raise ValueError("query event requires schema_version 1")
    if row.keys() - {"schema_version", "query_id", "path"}:
        raise ValueError("unrecognized query event field")
    ident, relative = row.get("query_id"), row.get("path")
    if not isinstance(ident, str) or not ident or not isinstance(relative, str):
        raise ValueError("query event requires query_id and relative path")
    return ident, relative


def run_metadata(settings, split="local"):
    return {
        "schema_version": 1, "matcher_version": __version__, "split": split,
        "machine": f"{platform.system()} {platform.machine()} {platform.release()}",
        "settings_sha256": settings.digest(), "settings": settings.public(),
        "index_threads": settings.threads,
        "packages": {name: version(name) for name in (
            "av", "numpy", "opencv-python-headless", "pdqhash", "faiss-cpu",
        )},
    }


def doctor(settings):
    from av.codec.hwaccel import hwdevices_available
    import numpy as np
    row = run_metadata(settings)
    row["ffmpeg"] = bool(shutil.which("ffmpeg"))
    row["olaf_configured"] = bool(settings.olaf)
    row["panako_configured"] = bool(settings.panako_jar and settings.use_panako)
    row["videotoolbox_compiled"] = "videotoolbox" in hwdevices_available()
    runner = SSCD(settings)
    try:
        data = runner.embed([np.arange(320 * 320 * 3, dtype=np.uint8).reshape(320, 320, 3)])
        row["sscd"] = {**runner.info, "shape": list(data.shape), "dtype": str(data.dtype)}
    except Unavailable as error:
        row["sscd"] = {"status": "degraded", "reason": str(error)}
    finally:
        runner.close()
    return row


def parser():
    cli = argparse.ArgumentParser(prog="media-fingerprint", description=__doc__)
    cli.add_argument("--version", action="version", version=__version__)
    cli.add_argument("--config", type=Path, help="local TOML outside version control")
    cli.add_argument("--catalog", type=Path, help="writable catalog outside a Git tree")
    cli.add_argument("--sources", type=Path, help="read-only JSONL manifest of current indexed originals")
    sub = cli.add_subparsers(dest="command", required=True)
    sub.add_parser("doctor")
    apply = sub.add_parser("apply", help="apply v1 upsert/delete JSONL")
    apply.add_argument("--input", required=True, help="JSONL filename, or -")
    ordered = sub.add_parser("apply-revisions", help="apply ordered upsert/delete JSONL with v1 receipts")
    ordered.add_argument("--input", required=True, help="JSONL filename, or -")
    directory = sub.add_parser("index-dir", help="discover media and persist generated IDs")
    directory.add_argument("--collection", default="default")
    directory.add_argument("--prune", action="store_true", help="delete absent discovered rows in this collection")
    query = sub.add_parser("query", help="query one relative file")
    query.add_argument("--path", required=True)
    query.add_argument("--id", required=True)
    bulk = sub.add_parser("query-batch", help="query each v1 JSONL row")
    bulk.add_argument("--input", required=True, help="JSONL filename, or -")
    qdir = sub.add_parser("query-dir", help="query a tree of media files")
    repair = sub.add_parser("repair", help="replay pending index writes")
    repair.add_argument("--root", type=Path, help="explicit common root for reference frames")
    for name in ("relations", "duplicate-groups"):
        report = sub.add_parser(name, help="export versioned JSONL with a readiness record")
        report.add_argument("--out", type=Path)
    for name in ("shallow", "deep", "query-stdio"):
        probe = sub.add_parser(name, help="run local lookup or fragment requests")
        probe.add_argument("--root", type=Path, required=name == "deep", help="local root for fragment files")
        if name != "query-stdio":
            probe.add_argument("--input", required=True, help="JSONL filename, or -")
            probe.add_argument("--out", type=Path)
    network = sub.add_parser("query-url", help="query bounded remote windows")
    network.add_argument("--url", required=True)
    network.add_argument("--id", required=True)
    network.add_argument("--protocol", choices=("range", "hls", "dash"))
    network.add_argument("--max-bytes", type=int, default=12 * 1024 * 1024)
    network.add_argument("--max-requests", type=int, default=96)
    network.add_argument("--timeout", type=float, default=25)
    network.add_argument("--window-ms", type=int, default=12000)
    network.add_argument("--window", action="append", help="explicit START_MS:END_MS test window")
    network.add_argument("--audio-only", action="store_true")
    network.add_argument("--allow-origin", action="append", default=[], help="additional HTTP(S) origin for segments")
    for command in (apply, ordered, directory, query, bulk, qdir):
        command.add_argument("--root", type=Path, required=True)
    for command in (apply, ordered, directory, query, bulk, qdir, repair, network):
        command.add_argument("--out", type=Path)
        command.add_argument("--metadata", type=Path)
        command.add_argument("--split", default="local")
    return cli


def main():
    os.umask(0o077)
    started = perf_counter()
    cli = parser()
    args = cli.parse_args()
    try:
        settings = Settings.load(args.config)
        if args.command == "doctor":
            write_rows([doctor(settings)], None)
            return 0
        if not args.catalog:
            cli.error("--catalog is required")
        for output in (getattr(args, "out", None), getattr(args, "metadata", None)):
            if output:
                local_output(output)
        with Catalog(args.catalog, settings, sources=source_manifest(args.sources)) as catalog:
            if args.command in ("relations", "duplicate-groups"):
                write_rows(export_relations(catalog, groups=args.command == "duplicate-groups"), args.out)
                return 0
            if args.command in ("shallow", "deep", "query-stdio"):
                from . import probes
                matcher = Matcher(catalog)
                if args.command == "query-stdio":
                    _emit(sys.stdout, probes.stream(matcher, args.root, sys.stdin.buffer, sources=args.sources))
                else:
                    rows = [probes.execute(matcher, args.root, row, op=args.command) for row in input_rows(args.input)]
                    write_rows(rows, args.out)
                return 0
            if args.command in ("apply", "apply-revisions", "index-dir", "repair"):
                if args.command == "index-dir":
                    rows, stats = catalog.apply_directory(args.root, collection=args.collection, prune=args.prune)
                else:
                    ordered = args.command == "apply-revisions"
                    events = input_rows(args.input) if args.command != "repair" else []
                    identity = ordered_event_identity if ordered else apply_event_identity
                    for row in events:
                        identity(row)
                    rows, stats = catalog.apply(args.root, events, started=started, ordered=ordered)
                extra = {"index": stats}
            else:
                matcher = Matcher(catalog)
                if args.command == "query-url":
                    from .network import query_url
                    rows = [query_url(matcher, args)]
                else:
                    rows = query_rows(matcher, args, started)
                extra = {"query": {"count": len(rows), "wall_ms": (perf_counter() - started) * 1000}}
        write_rows(rows, args.out)
        if args.metadata:
            output = local_output(args.metadata)
            output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            atomic_json(output, {**run_metadata(settings, args.split), **extra})
        return 0
    except (OSError, KeyError, TypeError, ValueError) as error:
        cli.exit(1, f"media-fingerprint: {error}\n")


def query_rows(matcher, args, started):
    if args.command == "query":
        return [matcher.query(args.root, args.id, args.path, started=started)]
    elif args.command == "query-batch":
        entries = [query_identity(row) for row in input_rows(args.input)]
    else:
        entries = [(p.relative_to(args.root).as_posix(), p.relative_to(args.root).as_posix())
                   for p in sorted(args.root.rglob("*"))
                   if p.is_file() and p.suffix.lower() in IMAGE_SUFFIXES | VIDEO_SUFFIXES]
    if len(entries) != len({key for key, _ in entries}):
        raise ValueError("duplicate query_id in batch")
    return [matcher.query(args.root, ident, path) for ident, path in entries]


if __name__ == "__main__":
    sys.exit(main())
