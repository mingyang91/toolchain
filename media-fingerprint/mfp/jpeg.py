"""Verify byte-for-byte JPEG reconstruction from a version-checked JPEG XL file."""

from contextlib import ExitStack, contextmanager
from hashlib import sha256
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory, TemporaryFile
from time import monotonic

from .common import digest_file


JPEG_SUFFIXES = {".jpg", ".jpeg"}
MAX_BYTES = 64 * 1024 * 1024
MAX_PIXELS = 64 * 1024 * 1024
MAX_RSS_KIB = 768 * 1024
PROOF_SECONDS = 10
PROOF_VERSION = 1
JXL_SIZE = re.compile(rb"JPEG XL image, (\d+)x(\d+),")

# A new Python process sets native limits and then execs the trusted local tool.
# This avoids a preexec_fn that could deadlock when the caller uses threads.
LIMITED_EXEC = """
import os, resource, sys
resource.setrlimit(resource.RLIMIT_FSIZE, (int(sys.argv[1]), int(sys.argv[1])))
resource.setrlimit(resource.RLIMIT_CPU, (8, 9))
if sys.platform != "darwin":
    resource.setrlimit(resource.RLIMIT_AS, (805306368, 805306368))
os.execv(sys.argv[2], sys.argv[2:])
"""


class ProofFailure(Exception):
    pass


@contextmanager
def open_within(root, path):
    root = Path(root).resolve(strict=True)
    relative = Path(path).resolve(strict=True).relative_to(root)
    with ExitStack() as stack:
        parent = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        stack.callback(os.close, parent)
        for part in relative.parts[:-1]:
            parent = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            stack.callback(os.close, parent)
        fd = os.open(relative.parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, "rb") as input_file:
            yield input_file


def copy_version(root, path, expected, destination, deadline):
    with open_within(root, path) as source, destination.open("wb") as staged:
        before = os.fstat(source.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > MAX_BYTES:
            raise ProofFailure("jpeg_reconstruction_input_limit")
        digest, count = sha256(), 0
        while block := source.read(1024 * 1024):
            count += len(block)
            if count > MAX_BYTES or monotonic() >= deadline:
                raise ProofFailure("jpeg_reconstruction_input_limit")
            digest.update(block)
            staged.write(block)
        after = os.fstat(source.fileno())
        if ((before.st_size, before.st_mtime_ns, before.st_ctime_ns) !=
                (after.st_size, after.st_mtime_ns, after.st_ctime_ns) or digest.hexdigest() != expected):
            raise ProofFailure("jpeg_reconstruction_source_changed")


def bounded(executable, args, deadline, cwd, *, capture=False):
    sandbox = [sys.executable, "-I", "-S", "-c", LIMITED_EXEC, str(MAX_BYTES), executable, *map(str, args)]
    with TemporaryFile(dir=cwd) as output, subprocess.Popen(
        sandbox, cwd=cwd, env={"PATH": os.defpath, "LANG": "C"},
        stdin=subprocess.DEVNULL, stdout=output if capture else subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    ) as process:
        try:
            while process.poll() is None:
                remaining = deadline - monotonic()
                if remaining <= 0:
                    raise ProofFailure("jpeg_reconstruction_timeout")
                try:
                    process.wait(timeout=min(.08, remaining))
                except subprocess.TimeoutExpired:
                    stat_result = subprocess.run(
                        ["/bin/ps", "-o", "rss=", "-p", str(process.pid)],
                        text=True, capture_output=True, timeout=max(.001, deadline - monotonic()),
                    )
                    rss = stat_result.stdout.strip()
                    if not rss.isdigit() and process.poll() is None:
                        raise ProofFailure("jpeg_reconstruction_memory_probe_unavailable")
                    if rss.isdigit() and int(rss) > MAX_RSS_KIB:
                        raise ProofFailure("jpeg_reconstruction_memory_limit")
        finally:
            if process.poll() is None:
                process.kill()
                process.wait()
        output.seek(0)
        return process.returncode, output.read(8192) if capture else b""


def reconstruct_jpeg(root, path, expected, staging):
    """Return (reconstructed SHA-256 or None, explicit proof status)."""
    djxl, jxlinfo = shutil.which("djxl"), shutil.which("jxlinfo")
    if not djxl or not jxlinfo:
        return None, "jpeg_reconstruction_tool_unavailable"
    deadline = monotonic() + PROOF_SECONDS
    try:
        with TemporaryDirectory(dir=staging, prefix="jpeg-proof-") as temporary:
            work = Path(temporary)
            compressed, jpeg = work / "input.jxl", work / "reconstructed.jpg"
            copy_version(root, path, expected, compressed, deadline)
            status, info = bounded(jxlinfo, [compressed], deadline, work, capture=True)
            size = JXL_SIZE.search(info)
            if status or not size:
                return None, "jpeg_reconstruction_invalid_jxl"
            if int(size[1]) * int(size[2]) > MAX_PIXELS:
                return None, "jpeg_reconstruction_pixel_limit"
            if b"JPEG bitstream reconstruction data available" not in info:
                return None, "jpeg_reconstruction_not_available"
            status, _ = bounded(djxl, [compressed, jpeg, "--reconstruct_jpeg", "--num_threads=2", "--quiet"],
                                deadline, work)
            if status or not jpeg.is_file():
                return None, "jpeg_reconstruction_failed"
            if jpeg.stat().st_size > MAX_BYTES:
                return None, "jpeg_reconstruction_output_limit"
            with jpeg.open("rb") as file:
                if file.read(3) != b"\xff\xd8\xff":
                    return None, "jpeg_reconstruction_failed"
            digest = digest_file(jpeg)
            if monotonic() >= deadline:
                return None, "jpeg_reconstruction_timeout"
            return digest, "verified"
    except ProofFailure as error:
        return None, str(error)
    except subprocess.TimeoutExpired:
        return None, "jpeg_reconstruction_timeout"
    except (OSError, ValueError, IndexError):
        return None, "jpeg_reconstruction_unavailable"
