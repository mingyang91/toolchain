"""Install, check or uninstall a private registration for one unpacked extension."""

import argparse
import json
import os
from pathlib import Path
import shlex
import socket
import stat
import sys
import tempfile

from local import ADAPTER, EXTENSION_ID, ORIGIN_NAME, check_peer, endpoint, private_directory, registered_id, socket_path
from protocol import SCHEMA


def owned_directory(path):
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022:
        raise PermissionError("registration directory must be owned and writable only by this account")
    return path.resolve(strict=True)


def file_plan(runtime, profile, extension_id):
    directory = owned_directory(profile) / "NativeMessagingHosts"
    if os.path.lexists(directory):
        owned_directory(directory)
    launcher = runtime / "mfp-host"
    template = json.loads((ADAPTER / "manifest.template.json").read_text())
    template["name"] = SCHEMA["x-host"]
    template["path"] = str(launcher)
    template["allowed_origins"] = [f"chrome-extension://{extension_id}/"]
    invocation = shlex.join([sys.executable, "-E", "-s", "-B", str(ADAPTER / "local.py"),
                             "host", "--runtime", str(runtime)])
    files = {
        runtime / ORIGIN_NAME: (0o600, (extension_id + "\n").encode()),
        launcher: (0o700, f'#!/bin/sh\nexec {invocation} "$@"\n'.encode()),
        directory / (SCHEMA["x-host"] + ".json"): (0o600, (json.dumps(template, indent=2) + "\n").encode()),
    }
    return directory, files


def install(directory, files):
    directory.mkdir(mode=0o700, exist_ok=True)
    owned_directory(directory)
    added = []
    try:
        for path, (mode, data) in files.items():
            with tempfile.NamedTemporaryFile(dir=path.parent) as temporary:
                os.fchmod(temporary.fileno(), mode)
                temporary.write(data)
                temporary.flush()
                os.link(temporary.name, path)
                added.append(path)
    except OSError:
        for path in reversed(added):
            path.unlink()
        raise


def check_files(files):
    for path, (mode, data) in files.items():
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
            info = os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                    or stat.S_IMODE(info.st_mode) != mode or stream.read(len(data) + 1) != data):
                raise PermissionError("registration differs from the requested installation")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("install", "check", "uninstall"))
    parser.add_argument("--runtime", type=Path, required=True)
    parser.add_argument("--profile", type=Path, required=True, help="Chrome user data directory")
    parser.add_argument("--extension-id", required=True)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    if not EXTENSION_ID.fullmatch(args.extension_id) or args.dry_run and args.command != "install":
        parser.error("choose one explicit 32-character Chrome extension ID and use --dry-run only with install")
    try:
        runtime = private_directory(args.runtime)
        target = socket_path(runtime)
        directory, files = file_plan(runtime, args.profile, args.extension_id)
        if args.command == "install":
            if any(os.path.lexists(path) for path in files):
                raise FileExistsError("registration already exists")
            if not args.dry_run:
                install(directory, files)
            print(json.dumps({"dry_run": args.dry_run, "files": [str(path) for path in files]}))
        else:
            check_files(files)
            registered_id(runtime)
            if args.command == "uninstall":
                if os.path.lexists(target):
                    raise ValueError("stop mfpd and check its socket before uninstalling")
                for path in reversed(files):
                    path.unlink()
                print("registration removed")
            else:
                ready = os.path.lexists(target)
                reachable = False
                if ready:
                    inode = endpoint(target)
                    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
                        connection.settimeout(0.5)
                        try:
                            connection.connect(str(target))
                        except (ConnectionRefusedError, TimeoutError):
                            pass
                        else:
                            check_peer(connection)
                            reachable = endpoint(target) == inode
                print(json.dumps({"registered": True, "socket_present": ready, "socket_reachable": reachable}))
    except (OSError, ValueError) as error:
        parser.exit(1, f"registration error: {type(error).__name__}\n")


if __name__ == "__main__":
    main()
