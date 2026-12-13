import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from local import ADAPTER, answer, cli_lookup, endpoint, host, serve
from protocol import DEFS, FRAME, SCHEMA, read_frame, valid, valid_request, write_frame


REQUEST = {"version": 1, "request_id": "01234567-89ab-cdef-abcd-0123456789ab", "op": "lookup.shallow",
           "size_bytes": 3, "prefix_sha256": sha256(b"abc").hexdigest()}
EXTENSION = "a" * 32


def pack(value):
    payload = json.dumps(value).encode()
    return FRAME.pack(len(payload)) + payload


def unpack(raw):
    (length,) = FRAME.unpack_from(raw)
    assert len(raw) == length + FRAME.size
    return json.loads(raw[FRAME.size:])


def run_fixture(runtime, fixtures):
    records = json.loads(fixtures.read_text()) if fixtures else []
    hits = {(row["bytes"], row["digest"]): row["status"] for row in records}
    hits[(REQUEST["size_bytes"], REQUEST["prefix_sha256"])] = "hit"
    from local import stop
    import signal
    signal.signal(signal.SIGTERM, stop)
    serve(runtime, lambda value: hits.get((value["size_bytes"], value["prefix_sha256"]), "miss"),
          lambda: print("mfpd fixture ready", flush=True))


class ProtocolTests(unittest.TestCase):
    def test_wire_checks(self):
        self.assertTrue(valid_request(REQUEST))
        for update in [{"version": True}, {"version": 2}, {"request_id": ""}, {"url": "https://synthetic.invalid"},
                       {"origin": "chrome-extension://" + EXTENSION}, {"size_bytes": 0}, {"size_bytes": 2**53},
                       {"prefix_sha256": "A" * 64}, {"prefix_sha256": "0" * 64 + "\n"}, {"op": []}]:
            with self.subTest(update=update):
                self.assertFalse(valid_request(REQUEST | update))

    def test_later_operations_are_bounded_and_return_unsupported(self):
        common = {key: REQUEST[key] for key in ("version", "request_id")}
        segment = common | {"op": "segment.put", "position": 2, "sequence": 0, "length": 1, "chunk": "YQ=="}
        deep = common | {"op": "query.deep", "media": "video", "quality": True}
        for value in [segment, deep]:
            self.assertEqual(answer(value, lambda _: self.fail("unexpected lookup"))["status"], "unsupported")
        for change in [{"length": 2}, {"chunk": "YR=="}, {"chunk": "Y***"}, {"sequence": -1},
                       {"length": 49153}, {"position": 2**53 - 1}]:
            self.assertFalse(valid_request(segment | change))

    def test_framing_negatives_and_deadline(self):
        for packet, error in [(FRAME.pack(SCHEMA["x-frame-bytes"] + 1), ValueError),
                              (b"\x01", EOFError), (FRAME.pack(7) + b"{}", EOFError),
                              (FRAME.pack(1) + b"\xff", ValueError),
                              (FRAME.pack(13) + b'{"a":1,"a":2}', ValueError)]:
            reader, writer = os.pipe()
            os.write(writer, packet)
            os.close(writer)
            try:
                with self.assertRaises(error):
                    read_frame(reader, time.monotonic() + 0.5)
            finally:
                os.close(reader)
        reader, writer = os.pipe()
        try:
            write_frame(writer, REQUEST, time.monotonic() + 0.5)
            self.assertEqual(read_frame(reader, time.monotonic() + 0.5), REQUEST)
            with self.assertRaises(TimeoutError):
                read_frame(reader, time.monotonic() + 0.01)
        finally:
            os.close(writer)
            os.close(reader)

    def test_cli_candidates_preserve_role_and_keep_library_data_private(self):
        with tempfile.TemporaryDirectory() as directory:
            catalog = Path(directory)
            args = SimpleNamespace(catalog=catalog, config=catalog / "local.toml", mfp_root=catalog, python=Path(sys.executable))
            self.assertEqual(cli_lookup(args, REQUEST), "no_index")
            (catalog / "catalog.sqlite3").touch()
            (catalog / "local.toml").touch()
            response = {"request_id": REQUEST["request_id"], "status": "ok", "lookup": "prefix_sha256", "truncated": False}
            legacy = {"media_id": "opaque-old"}
            alias = {"media_id": "opaque-alias", "match_role": "source_alias", "coverage": "partial", "mappings": []}
            archive = {"media_id": "opaque-archive", "match_role": "archive_object"}
            for candidates, expected in [([], "miss"), ([legacy], "legacy_hit"), ([alias], "source_alias"),
                                         ([alias, archive], "hit"), ([{"kind": "video"}], "backend_error")]:
                with patch("local.read_cli", return_value=response | {"candidates": candidates}) as call:
                    result = answer(REQUEST, lambda value: cli_lookup(args, value))
                    self.assertEqual(result["status"], expected)
                    self.assertTrue(valid(result, DEFS["Verdict"]))
                    _, _, sent = call.call_args.args
                    self.assertEqual(sent["op"], "shallow")
                    self.assertEqual(sent["prefix_sha256"], REQUEST["prefix_sha256"])
                    self.assertEqual(set(result), {"request_id", "version", "op", "status"})


class LocalSocketTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix="mfp-native-", dir="/tmp")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name)
        self.runtime = self.root / "runtime"
        self.profile = self.root / "profile"
        self.runtime.mkdir(mode=0o700)
        self.profile.mkdir(mode=0o700)
        self.options = ["--runtime", str(self.runtime), "--profile", str(self.profile), "--extension-id", EXTENSION]

    def registration(self, mode, *extra):
        return subprocess.run([sys.executable, "-B", str(ADAPTER / "register.py"), mode, *self.options, *extra],
                              capture_output=True, check=False, timeout=5)

    def test_registration_no_overwrite_and_wrong_caller(self):
        self.assertEqual(self.registration("install", "--dry-run").returncode, 0)
        self.assertFalse((self.runtime / "mfp-host").exists())
        self.assertEqual(self.registration("install").returncode, 0)
        self.assertNotEqual(self.registration("install").returncode, 0)
        for origin in ["", "*", "chrome-extension://" + "b" * 32, f"chrome-extension://{EXTENSION}/other"]:
            with self.assertRaises(PermissionError):
                host(self.runtime, origin)
        self.assertEqual(self.registration("uninstall").returncode, 0)
        self.assertFalse((self.runtime / "mfp-host").exists())

    def test_socket_host_hit_miss_and_cleanup(self):
        self.assertEqual(self.registration("install").returncode, 0)
        command = [sys.executable, "-B", str(Path(__file__).resolve()), "--fixture", str(self.runtime)]
        with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as daemon:
            try:
                self.assertEqual(daemon.stdout.readline().strip(), b"mfpd fixture ready")
                endpoint(self.runtime / "mfpd.sock")
                self.assertEqual(self.registration("check").returncode, 0)
                self.assertNotEqual(self.registration("uninstall").returncode, 0)
                launcher = [str(self.runtime / "mfp-host"), f"chrome-extension://{EXTENSION}/"]
                for value, expected in [(REQUEST, "hit"), (REQUEST | {"size_bytes": 4}, "miss"),
                                        (REQUEST | {"origin": "*"}, "protocol_error")]:
                    result = subprocess.run(launcher, input=pack(value), capture_output=True, check=True, timeout=6)
                    self.assertEqual(unpack(result.stdout)["status"], expected)
                result = subprocess.run(launcher, input=struct.pack("=I", 0), capture_output=True, timeout=4)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, b"")
            finally:
                daemon.terminate()
                daemon.wait(timeout=6)
        self.assertFalse((self.runtime / "mfpd.sock").exists())
        result = subprocess.run(launcher, input=pack(REQUEST), capture_output=True, check=True, timeout=6)
        self.assertEqual(unpack(result.stdout)["status"], "host_unavailable")


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--fixture":
        parser = argparse.ArgumentParser()
        parser.add_argument("--fixture", type=Path, required=True)
        parser.add_argument("--records", type=Path)
        opts = parser.parse_args()
        run_fixture(opts.fixture, opts.records)
    else:
        unittest.main()
