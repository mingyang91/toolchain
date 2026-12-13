"""Process-isolated Olaf and Panako adapters with revision-specific IDs."""

from dataclasses import dataclass
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import shutil
import signal
import subprocess
from tempfile import TemporaryDirectory
import wave

import numpy as np

from .common import atomic_json, fsync_directory
from .visual import Unavailable


@dataclass(frozen=True)
class AudioHit:
    backend: str
    revision: int
    source_start: int
    source_end: int
    query_start: int
    query_end: int
    hits: int
    time_factor: float = 1
    frequency_factor: float = 1
    seconds_match: float | None = None


def json_objects(output):
    decoder = json.JSONDecoder()
    output = output.strip()
    while output:
        item, length = decoder.raw_decode(output)
        yield item
        output = output[length:].lstrip()


def pcm_evidence(path):
    """Hash the already extracted mono PCM, excluding silence and very short tracks."""
    digest = sha256()
    low, high = 0, 0
    with wave.open(str(path), "rb") as stream:
        duration = stream.getnframes() * 1000 // stream.getframerate()
        while block := stream.readframes(32768):
            digest.update(block)
            samples = np.frombuffer(block, "<i2")
            low, high = min(low, int(samples.min())), max(high, int(samples.max()))
    return (digest.hexdigest() if duration >= 1500 and high - low >= 512 else None, duration)


class Audio:
    def __init__(self, directory, settings):
        self.directory = directory
        self.settings = settings

    def configured(self, name):
        return bool(self.settings.olaf if name == "olaf"
                    else self.settings.panako_jar and self.settings.use_panako)

    def asset_path(self, revision):
        return self.directory / "audio" / f"{revision}.wav"

    def panako_cache(self, revision):
        return self.directory / "panako" / "cache" / f"{revision}.tdb"

    def panako_marks(self, revision):
        with self.panako_cache(revision).open() as stream:
            for line in stream:
                key, ident, tick, _ = map(int, line.split())
                if ident != revision or not 0 <= tick or not -(2**63) <= key < 2**63:
                    raise ValueError("panako_cache_invalid")
                yield key, tick

    def remove_panako_cache(self, revision):
        path = self.panako_cache(revision)
        path.unlink(missing_ok=True)
        path.with_name(f"{revision}_meta_data.txt").unlink(missing_ok=True)

    def has_index(self, name):
        location = "olaf/.olaf/db/data.mdb" if name == "olaf" else "panako/db/data.mdb"
        return (self.directory / location).is_file()

    def protect_olaf_results(self, retired):
        if not retired or not self.configured("olaf"):
            return
        config = self.directory / "olaf" / ".olaf" / "olaf_config.json"
        if config.is_file():
            values = json.loads(config.read_text())
            limit = 50 + retired
            if values.get("max_results", 50) < limit:
                values["max_results"] = limit
                atomic_json(config, values)

    def _command(self, name, operation, paths):
        settings = self.settings
        if not self.configured(name):
            raise Unavailable(f"{name}_not_configured")
        home = self.directory / name
        home.mkdir(mode=0o700, exist_ok=True)
        # Only a controlled PATH and private preferences reach the subprocesses.
        env = {"HOME": str(home), "PATH": os.defpath, "LANG": "C"}
        ffmpeg = shutil.which("ffmpeg")
        if ffmpeg:
            env["PATH"] = f"{Path(ffmpeg).parent}{os.pathsep}{os.defpath}"
        if name == "olaf":
            preferences = home / ".olaf"
            preferences.mkdir(mode=0o700, exist_ok=True)
            config = preferences / "olaf_config.json"
            if not config.exists():
                atomic_json(config, {
                    "db_folder": str(preferences / "db"),
                    "cache_folder": str(preferences / "cache"),
                    "skip_duplicates": True,
                    "fragment_duration_in_seconds": 8,
                })
            args = [settings.olaf, operation]
        else:
            java = shutil.which(settings.java)
            if not java:
                raise Unavailable("panako_java_missing")
            args = [java, "--enable-native-access=ALL-UNNAMED", "--add-opens",
                    "java.base/java.nio=ALL-UNNAMED", "--add-opens", "java.base/sun.nio.ch=ALL-UNNAMED",
                    f"-Duser.home={home}", f"-Djava.util.prefs.userRoot={home}",
                    f"-Djava.io.tmpdir={home}", f"-Dpanako.config={home / 'config.properties'}",
                    "-jar", settings.panako_jar, operation, "STRATEGY=PANAKO",
                    f"PANAKO_LMDB_FOLDER={home / 'db'}", f"PANAKO_CACHE_FOLDER={home / 'cache'}",
                    "PANAKO_CACHE_TO_FILE=FALSE", "PANAKO_USE_CACHED_PRINTS=FALSE",
                    "AVAILABLE_PROCESSORS=1", "NUMBER_OF_QUERY_RESULTS=12", "PANAKO_MIN_MATCH_DURATION=3"]
            if operation == "monitor":
                args.extend(("MONITOR_STEP_SIZE=9", "MONITOR_OVERLAP=2"))
        return [*args, *map(str, paths)], home, env

    def _run(self, name, operation, paths):
        args, home, env = self._command(name, operation, paths)
        try:
            with subprocess.Popen(args, cwd=home, env=env, text=True, start_new_session=True,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
                try:
                    stdout, stderr = process.communicate(timeout=90)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.communicate()
                    raise Unavailable(f"{name}_timeout") from None
        except OSError:
            raise Unavailable(f"{name}_exec_failed") from None
        if process.returncode or "UnsatisfiedLinkError" in stderr or "Exception in thread" in stderr:
            raise Unavailable(f"{name}_{operation}_failed")
        return stdout, stderr

    def update(self, name, operation, revision, *, cache=False):
        path = self.asset_path(revision)
        if not path.is_file():
            if name == "olaf" and operation == "delete":
                # This Olaf version requires the original samples for physical deletion.
                return "retired_filtered"
            if name == "panako" and self.panako_cache(revision).is_file():
                return self._panako_cached_update(operation, path.name)
            if operation == "delete":
                raise Unavailable("panako_delete_fingerprints_missing")
            raise Unavailable(f"{name}_audio_input_missing")
        args = [path]
        if name == "olaf":
            args = ["--with-ids", path, revision]
            if operation == "store":
                args = ["--format", "json", *args]
        elif operation == "store" and cache:
            args = ["PANAKO_CACHE_TO_FILE=TRUE", path]
        stdout, stderr = self._run(name, operation, args)
        if name == "olaf" and operation == "store":
            for line in stderr.splitlines():
                if line.startswith("{"):
                    result = json.loads(line)
                    if result.get("action") == "store" and result.get("fingerprints", 0) == 0:
                        return "no_fingerprints"
        if name == "panako" and operation == "store" and cache:
            path = self.panako_cache(revision)
            if "no prints extracted" in stderr:
                return "no_fingerprints"
            if not path.is_file():
                raise Unavailable("panako_cache_missing")
            with path.open("rb") as stream:
                os.fsync(stream.fileno())
            fsync_directory(path.parent)
        return "ready"

    def _panako_cached_update(self, operation, filename):
        with TemporaryDirectory(dir=self.directory, prefix=".audio-key-") as stage:
            key = Path(stage) / filename
            key.write_bytes(b"\0")  # Only the numeric filename is used in cached mode.
            stdout, stderr = self._run("panako", operation, ["PANAKO_USE_CACHED_PRINTS=TRUE", key])
        if f";{filename};" not in stdout.replace(" ", ""):
            raise Unavailable(f"panako_{operation}_unconfirmed")
        if operation == "store" and "cached fingerprints" not in stderr:
            raise Unavailable("panako_cache_restore_unconfirmed")
        return "deleted" if operation == "delete" else "ready"

    def query(self, name, path, duration, offset=0):
        if name == "olaf":
            args = ["--format", "json"]
            if duration > 12000:
                args.append("--fragmented")
            stdout, _ = self._run(name, "query", [*args, path])
            hits = []
            for item in json_objects(stdout):
                base = offset + round(item["query_offset"] * 1000)
                for match in item["matches"]:
                    hits.append(AudioHit(name, int(match["match_identifier"]),
                                         round(match["reference_start"] * 1000),
                                         round(match["reference_stop"] * 1000),
                                         base + round(match["query_start"] * 1000),
                                         base + round(match["query_stop"] * 1000),
                                         int(match["match_count"])))
            return hits
        operation = "monitor" if duration >= 18000 else "query"
        stdout, _ = self._run(name, operation, [path])
        hits = []
        for line in stdout.splitlines():
            cols = [x.strip() for x in line.split(";")]
            if len(cols) != 13 or not cols[0].isdigit() or not cols[6].isdigit():
                continue
            values = [float(cols[i].strip("% ")) for i in (3, 4, 7, 8, 9, 10, 11, 12)]
            if not all(math.isfinite(x) for x in values):
                continue
            q0, q1, s0, s1, count, stretch, pitch, coverage = values
            # The current upstream CLI emits ratios. Older builds printed actual percentages.
            stretch = stretch / 100 if stretch > 10 else stretch
            pitch = pitch / 100 if pitch > 10 else pitch
            if coverage > 1:
                coverage /= 100
            hits.append(AudioHit(name, int(cols[6]), round(s0 * 1000), round(s1 * 1000),
                                 offset + round(q0 * 1000), offset + round(q1 * 1000),
                                 int(count), stretch, pitch, coverage))
        return hits
