"""macOS mfp-host and mfpd entry points for the 3a shallow lookup."""

import argparse
import ctypes
import json
import os
from pathlib import Path
import re
import signal
import socket
import stat
import subprocess
import sys
import time

from protocol import DEFS, read_frame, request_id, valid, valid_request, verdict, wait, write_frame


ADAPTER = Path(__file__).resolve().parent
EXTENSION_ID = re.compile(r"[a-p]{32}", re.ASCII)
SOCKET_NAME = "mfpd.sock"
ORIGIN_NAME = "allowed-origin"
INPUT_SECONDS = 2
BACKEND_SECONDS = 3
RELAY_SECONDS = 5
MAX_CLI_RESPONSE = 262_144
LOOKUP_LIMIT = 100


def private_directory(path):
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
        raise PermissionError("runtime directory must be owned by this account and mode 0700")
    return path.resolve(strict=True)


def socket_path(runtime):
    target = private_directory(runtime) / SOCKET_NAME
    if len(os.fsencode(target)) > 103:
        raise ValueError("use a shorter runtime directory for the Unix socket")
    return target


def endpoint(path):
    info = path.lstat()
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600:
        raise PermissionError("Unix endpoint must be an owned mode 0600 socket")
    return info.st_dev, info.st_ino


def check_peer(connection):
    uid, gid = ctypes.c_uint(), ctypes.c_uint()
    result = ctypes.CDLL(None, use_errno=True).getpeereid(connection.fileno(), ctypes.byref(uid), ctypes.byref(gid))
    if result != 0 or uid.value != os.geteuid():
        raise PermissionError("Unix peer is not the current account")


def registered_id(runtime):
    path = private_directory(runtime) / ORIGIN_NAME
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(path, flags), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o600:
            raise PermissionError("registration must be private")
        data = stream.read(34)
    if len(data) != 33 or not data.endswith(b"\n"):
        raise ValueError("invalid registration")
    identifier = data[:-1].decode("ascii")
    if not EXTENSION_ID.fullmatch(identifier):
        raise ValueError("invalid extension ID")
    return identifier


def relay(runtime, value):
    identifier = value["request_id"]
    deadline = time.monotonic() + RELAY_SECONDS
    try:
        path = socket_path(runtime)
        inode = endpoint(path)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.settimeout(RELAY_SECONDS)
            connection.connect(str(path))
            check_peer(connection)
            if endpoint(path) != inode:
                raise PermissionError("Unix endpoint changed")
            write_frame(connection.fileno(), value, deadline)
            reply = read_frame(connection.fileno(), deadline)
        if valid(reply, DEFS["Verdict"]) and reply["request_id"] == identifier:
            return reply
        return verdict(identifier, "protocol_error")
    except TimeoutError:
        return verdict(identifier, "timeout")
    except PermissionError:
        return verdict(identifier, "permission_denied")
    except (OSError, EOFError):
        return verdict(identifier, "host_unavailable")
    except (ValueError, RecursionError):
        return verdict(identifier, "protocol_error")


def host(runtime, origin):
    caller = f"chrome-extension://{registered_id(runtime)}"
    if origin not in {caller, caller + "/"}:
        raise PermissionError("native caller is not registered")
    value = read_frame(0, time.monotonic() + INPUT_SECONDS)
    identifier = request_id(value)
    if identifier is None:
        raise ValueError("invalid request_id")
    reply = relay(runtime, value) if valid_request(value) else verdict(identifier, "protocol_error")
    write_frame(1, reply, time.monotonic() + INPUT_SECONDS)


def read_cli(command, root, request):
    deadline = time.monotonic() + BACKEND_SECONDS
    with subprocess.Popen(command, cwd=root, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as child:
        try:
            child.stdin.write(json.dumps(request).encode("ascii") + b"\n")
            child.stdin.close()
            output = bytearray()
            fd = child.stdout.fileno()
            while len(output) <= MAX_CLI_RESPONSE:
                wait(fd, deadline)
                block = os.read(fd, MAX_CLI_RESPONSE + 1 - len(output))
                if not block:
                    break
                output.extend(block)
            if len(output) > MAX_CLI_RESPONSE:
                raise ValueError("oversized mfp response")
            if child.wait(timeout=max(0, deadline - time.monotonic())) != 0:
                raise ValueError("mfp shallow command failed")
            return json.loads(output)
        finally:
            if child.poll() is None:
                child.kill()


def cli_lookup(args, value):
    database = args.catalog / "catalog.sqlite3"
    try:
        if not stat.S_ISREG(database.stat().st_mode):
            return "no_index"
        with database.open("rb"):
            pass
    except FileNotFoundError:
        return "no_index"
    except PermissionError:
        return "permission_denied"
    command = [str(args.python), "-E", "-s", "-B", "-m", "mfp", "--config", str(args.config),
               "--catalog", str(args.catalog), "shallow", "--input", "-"]
    request = {"schema_version": 1, "request_id": value["request_id"], "op": "shallow",
               "size_bytes": value["size_bytes"], "prefix_sha256": value["prefix_sha256"], "limit": LOOKUP_LIMIT}
    response = read_cli(command, args.mfp_root, request)
    if (not isinstance(response, dict) or response.get("request_id") != value["request_id"]
            or response.get("status") != "ok" or response.get("lookup") != "prefix_sha256"
            or type(response.get("truncated")) is not bool):
        return "backend_error"
    candidates = response.get("candidates")
    if (not isinstance(candidates, list) or len(candidates) > LOOKUP_LIMIT
            or any(not isinstance(item, dict) or not isinstance(item.get("media_id"), str)
                   or not item["media_id"] for item in candidates)
            or (response["truncated"] and not candidates)):
        return "backend_error"
    roles = {item.get("match_role") for item in candidates if isinstance(item.get("match_role"), str)}
    if "archive_object" in roles:
        return "hit"
    if "source_alias" in roles:
        return "source_alias"
    return "legacy_hit" if candidates else "miss"


def answer(value, lookup):
    identifier = request_id(value)
    if identifier is None:
        raise ValueError("invalid request_id")
    if not valid_request(value):
        return verdict(identifier, "protocol_error")
    if value["op"] != "lookup.shallow":
        return verdict(identifier, "unsupported")
    try:
        return verdict(identifier, lookup(value))
    except (TimeoutError, subprocess.TimeoutExpired):
        return verdict(identifier, "timeout")
    except PermissionError:
        return verdict(identifier, "permission_denied")
    except (OSError, ValueError, RecursionError):
        return verdict(identifier, "backend_error")


def serve(runtime, lookup, ready=lambda: None):
    path = socket_path(runtime)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        mask = os.umask(0o177)
        try:
            listener.bind(str(path))
        finally:
            os.umask(mask)
        inode = path.lstat()
        try:
            endpoint(path)
            listener.listen(4)
            ready()
            while True:
                connection, _ = listener.accept()
                with connection:
                    try:
                        check_peer(connection)
                        value = read_frame(connection.fileno(), time.monotonic() + INPUT_SECONDS)
                        reply = answer(value, lookup)
                        write_frame(connection.fileno(), reply, time.monotonic() + INPUT_SECONDS)
                    except (OSError, EOFError, ValueError, RecursionError):
                        continue
        finally:
            try:
                current = path.lstat()
                if stat.S_ISSOCK(current.st_mode) and (current.st_dev, current.st_ino) == (inode.st_dev, inode.st_ino):
                    path.unlink()
            except FileNotFoundError:
                pass


def stop(_signal, _frame):
    raise SystemExit(0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    application = commands.add_parser("host")
    application.add_argument("--runtime", type=Path, required=True)
    application.add_argument("origin")
    daemon = commands.add_parser("serve")
    daemon.add_argument("--runtime", type=Path, required=True)
    daemon.add_argument("--catalog", type=Path, required=True)
    daemon.add_argument("--config", type=Path, required=True)
    daemon.add_argument("--mfp-root", type=Path, default=ADAPTER.parent)
    daemon.add_argument("--python", type=Path, default=Path(sys.executable))
    args = parser.parse_args()
    try:
        if args.command == "host":
            host(args.runtime, args.origin)
        else:
            for field in ("catalog", "config", "mfp_root", "python"):
                setattr(args, field, getattr(args, field).absolute())
            signal.signal(signal.SIGTERM, stop)
            signal.signal(signal.SIGINT, stop)
            serve(args.runtime, lambda value: cli_lookup(args, value), lambda: print("mfpd ready", flush=True))
    except (OSError, EOFError, ValueError, RecursionError) as error:
        print(f"mfp {args.command}: {type(error).__name__}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
