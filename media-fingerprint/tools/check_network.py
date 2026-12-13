"""Exercise CLI sampling on loopback and count bytes actually sent by the server."""

import argparse
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from threading import Lock, Thread
from time import sleep
from urllib.parse import urlsplit

from jsonschema import Draft202012Validator


MODULE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MODULE))
from mfp.common import atomic_json, digest_file, local_output


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_GET(self):
        server = self.server
        route = urlsplit(self.path).path
        interval = self.headers.get("Range")
        event = {"route": route, "range": interval, "status": None, "body_bytes_sent": 0}
        with server.lock:
            server.events.append(event)
            first = len(server.events) == 1
        if server.mode == "slow":
            sleep(.25)
        try:
            asset = server.routes.get(route)
            if asset is None:
                event["status"] = 404
                self.send_error(404)
                return
            size = asset.stat().st_size
            begin, end = 0, size
            status = 200
            if server.mode == "server_cap" and server.sent >= server.cap:
                status, end = 429, 0
            elif interval and server.mode not in ("no_range", "ignore_range"):
                match = re.fullmatch(r"bytes=(\d+)-(\d+)", interval)
                if match:
                    begin, last = map(int, match.groups())
                    end = min(size, last + 1)
                    status = 206 if begin < end else 416
                else:
                    status, end = 416, 0
            event["status"] = status
            self.send_response(status)
            self.send_header("Content-Length", str(max(0, end - begin)))
            self.send_header("Connection", "close")
            self.close_connection = True
            self.send_header("Accept-Ranges", "none" if server.mode == "no_range" else "bytes")
            self.send_header("Content-Type", mimetypes.guess_type(route)[0] or "application/octet-stream")
            self.send_header("ETag", f'"{size}"')
            if status == 206:
                self.send_header("Content-Range", f"bytes {begin}-{end - 1}/{size}")
            self.end_headers()
            if status not in (200, 206):
                return
            with asset.open("rb") as source:
                source.seek(begin)
                while begin < end:
                    size = min(16 * 1024, end - begin)
                    if server.mode in ("no_range", "ignore_range"):
                        size = min(size, 4096)
                    if server.mode == "server_cap":
                        size = min(size, server.cap - server.sent)
                    if server.mode == "retry" and first:
                        event["stop"] = "injected_short_response"
                        return
                    if not size:
                        event["stop"] = "server_byte_cap"
                        return
                    count = self.connection.send(source.read(size))
                    if not count:
                        break
                    event["body_bytes_sent"] += count
                    server.sent += count
                    begin += count
                    source.seek(begin)
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            event["stop"] = "client_closed"


@contextmanager
def service(routes, mode, cap):
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        server.daemon_threads = False
        server.routes, server.mode, server.cap = routes, mode, cap
        server.events, server.sent, server.lock = [], 0, Lock()
        worker = Thread(target=server.serve_forever, kwargs={"poll_interval": .025})
        worker.start()
        try:
            yield server, f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            worker.join()


def ff(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", *args], check=True, capture_output=True)


def streams(source, target):
    for label in ("hls", "dash"):
        (target / label).mkdir(parents=True)
    hls = target / "hls"
    for kind, mapping in (("video", "0:v:0"), ("audio", "0:a:0")):
        ff("-i", source, "-map", mapping, "-c", "copy", "-f", "hls", "-hls_time", "4",
           "-hls_list_size", "0", "-hls_playlist_type", "vod", "-hls_segment_type", "fmp4",
           "-hls_fmp4_init_filename", f"{kind}-init.mp4", "-hls_segment_filename",
           hls / f"{kind}-%03d.m4s", hls / f"{kind}.m3u8")
    (hls / "master.m3u8").write_text(
        '#EXTM3U\n#EXT-X-VERSION:7\n'
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="stereo",NAME="main",DEFAULT=YES,URI="audio.m3u8"\n'
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=960x540,AUDIO="stereo"\nvideo.m3u8\n'
    )
    ff("-i", source, "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-f", "dash",
       "-seg_duration", "4", "-use_template", "1", "-use_timeline", "1",
       "-adaptation_sets", "id=0,streams=v id=1,streams=a", target / "dash" / "manifest.mpd")


def run_json(cli, args, validator):
    child = subprocess.run([*cli, *args], cwd=MODULE, capture_output=True, text=True)
    if child.returncode:
        raise RuntimeError(f"CLI exit {child.returncode}: {child.stderr[-1600:]}")
    if child.stderr:
        print(child.stderr, file=sys.stderr, end="")
    outputs = [json.loads(line) for line in child.stdout.splitlines()]
    for row in outputs:
        validator.validate(row)
    return outputs


def source_record(ident, path):
    digest = digest_file(path)
    return {"schema_version": 1, "media_id": ident, "root": str(path.parent.resolve()), "path": path.name,
            "revision": digest, "sha256": digest, "size_bytes": path.stat().st_size, "state": "materialized"}


def execute_case(cli, validator, routes, output, name, resource, windows, mode="normal",
                 max_bytes=12 * 1024 * 1024, max_requests=192, timeout=20, audio_only=False, cap=None):
    run = output / f"{name}.run.json"
    with service(routes, mode, cap) as (server, base):
        command = ["query-url", "--url", base + resource, "--id", name,
                   "--max-bytes", str(max_bytes), "--max-requests", str(max_requests), "--timeout", str(timeout),
                   "--metadata", run]
        for a, b in windows:
            command.extend(("--window", f"{a}:{b}"))
        if audio_only:
            command.append("--audio-only")
        row, = run_json(cli, command, validator)
    validator.validate(json.loads(run.read_text()))
    network = row["network"]
    raw = server.events
    written = sum(e["body_bytes_sent"] for e in raw)
    assert network["request_count"] == len(network["requests"]) == len(raw), name
    assert network["client_body_bytes"] == sum(e["client_body_bytes"] for e in network["requests"]), name
    assert network["client_body_bytes"] <= written and network["client_body_bytes"] <= max_bytes, name
    assert len(raw) <= max_requests and network["video_asset_coverage"] < 1, name
    if cap is not None:
        assert written <= cap, name
    net = {**network, "server_written_body_bytes": written, "server_requests": raw}
    value = {**row, "network": net}
    validator.validate(value)
    atomic_json(output / f"{name}.json", value)
    return {k: net[k] for k in (
        "client_body_bytes", "server_written_body_bytes", "request_count", "video_coverage",
        "audio_coverage", "stop_reason", "status",
    )} | {"decision": row["decision"], "windows": net["windows"],
         "wall_ms": row["wall_ms"], "accepted_media_ids": row["accepted_media_ids"]}


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixtures", type=Path, required=True, help="supplied synthetic network directory")
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    root = args.fixtures.resolve(strict=True)
    output = local_output(args.output)
    if output.is_relative_to(root):
        raise ValueError("network output must be outside the fixture directory")
    output.mkdir(parents=True, mode=0o700)
    source = root / "media.mp4"
    stream_dir = output / "variants"
    streams(source, stream_dir)
    routes = {"/media.mp4": source}
    routes.update({"/ts/" + path.name: path for path in (root / "hls").iterdir() if path.is_file()})
    routes.update({"/" + path.relative_to(stream_dir).as_posix(): path for path in stream_dir.rglob("*") if path.is_file()})
    schema = json.loads((MODULE / "schemas/v1.schema.json").read_text())
    Draft202012Validator.check_schema(schema)
    validator = Draft202012Validator(schema)
    cli = [sys.executable, "-B", "-m", "mfp", "--config", args.config.resolve(),
           "--catalog", output / "catalog"]
    sources = output / "sources.jsonl"
    atomic_json(sources, source_record("reference", source))
    cli.extend(("--sources", sources))
    source_manifest = output / "network-index.jsonl"
    source_manifest.write_text('{"schema_version":1,"op":"upsert","media_id":"reference","path":"media.mp4"}\n')
    status, = run_json(cli, ["apply", "--root", root, "--input", source_manifest], validator)
    assert status["status"] == "indexed", status
    single = [(2120, 6120)]
    middle = [(27400, 31400)]
    summary = {}

    def case(name, resource="/media.mp4", windows=single, **kwargs):
        info = execute_case(cli, validator, routes, output, name, resource, windows, **kwargs)
        summary[name] = info
        return info

    assert case("tail_moov")["video_coverage"] >= .95
    assert case("tail_moov_middle", windows=middle)["decision"] == "matched"
    assert case("range_unavailable", mode="no_range")["stop_reason"] == "range_unavailable"
    assert case("range_ignored", mode="ignore_range")["stop_reason"] == "range_ignored"
    assert case("bytes_exhausted", max_bytes=220_000)["stop_reason"] == "byte_budget"
    partial = case("partly_sampled", windows=single + middle, max_requests=32)
    assert partial["decision"] == "matched" and partial["video_coverage"] < .95
    assert case("time_exhausted", mode="slow", timeout=.08)["stop_reason"] == "time_budget"
    assert case("server_exhausted", mode="server_cap", cap=75000)["stop_reason"] == "server_budget_or_unavailable"
    retried = case("retried_request", mode="retry")
    assert retried["decision"] == "matched"
    assert case("hls_ts", "/ts/index.m3u8", middle)["video_coverage"] >= .95
    assert case("hls_separate", "/hls/master.m3u8", middle)["audio_coverage"] >= .95
    assert case("dash_separate", "/dash/manifest.mpd", middle)["video_coverage"] >= .95
    for name, url in (("hls_audio_only", "/hls/master.m3u8"),
                      ("dash_audio_only", "/dash/manifest.mpd")):
        info = case(name, url, middle, audio_only=True)
        logs = json.loads((output / f"{name}.json").read_text())["network"]["server_requests"]
        assert info["audio_coverage"] >= .95 and info["video_coverage"] == 0
        assert not any("video" in row["route"] or "stream0" in row["route"] for row in logs)
    short = output / "short"
    short.mkdir()
    shutil.copyfile(source, short / "same.mp4")
    (short / "whole.m3u8").write_text("#EXTM3U\n#EXTINF:4.0,\n/one.mp4\n#EXT-X-ENDLIST\n")
    routes.update({"/one.mp4": short / "same.mp4", "/whole.m3u8": short / "whole.m3u8"})
    assert case("short_guard", "/whole.m3u8", windows=())["stop_reason"] == "whole_timeline_guard"
    atomic_json(output / "summary.json", summary)
    print(f"verified {len(summary)} loopback cases")


if __name__ == "__main__":
    main()
