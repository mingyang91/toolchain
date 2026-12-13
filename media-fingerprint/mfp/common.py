"""Configuration, time intervals and atomic local writes."""

from dataclasses import dataclass, fields
from hashlib import file_digest, sha256
import json
from pathlib import Path
import os
import tempfile
import tomllib


OFFICIAL_SSCD_SHA256 = "9f26bd4c848cc19b73d2ae92eea6e04886f61a7b764ceb7a13aeee62e6a6db56"


@dataclass(frozen=True)
class Settings:
    fps: int = 2
    threads: int = 2
    image_edge: int = 640
    model_batch: int = 12
    device: str = "cpu"
    index_decoder: str = "software"
    query_decoder: str = "auto"
    query_pdq: str = "native"
    retain_thumbnails: bool = False
    retain_audio_wav: bool = False
    build_relations: bool = True
    sscd_weight: str = ""
    olaf: str = ""
    panako_jar: str = ""
    java: str = "java"
    use_panako: bool = True
    early_exit: bool = True
    pdq_distance: int = 44
    pdq_strong: int = 23
    pdq_quality: int = 30
    sscd_similarity: float = 0.49
    sscd_strong: float = 0.77
    neighbors: int = 48
    min_visual_frames: int = 3
    offset_tolerance_ms: int = 610
    audio_min_hits: int = 18
    max_asset_seconds: int = 21600

    def __post_init__(self):
        if self.fps not in (1, 2) or type(self.fps) is not int:
            raise ValueError("fps must be 1 or 2")
        if self.device not in ("cpu", "mps", "rocm"):
            raise ValueError("device must be cpu, mps or rocm")
        if self.index_decoder not in ("software", "videotoolbox_av1"):
            raise ValueError("index_decoder must be software or videotoolbox_av1")
        if self.query_decoder not in ("auto", "software", "videotoolbox"):
            raise ValueError("query_decoder must be auto, software or videotoolbox")
        if self.query_pdq not in ("native", "legacy"):
            raise ValueError("query_pdq must be native or legacy")
        for name in ("retain_thumbnails", "retain_audio_wav", "build_relations"):
            if type(getattr(self, name)) is not bool:
                raise ValueError(f"{name} must be a boolean")
        for name in ("threads", "image_edge", "model_batch", "neighbors",
                     "min_visual_frames", "offset_tolerance_ms", "audio_min_hits", "max_asset_seconds"):
            if type(getattr(self, name)) is not int or getattr(self, name) < 1:
                raise ValueError(f"{name} must be a positive integer")
        if self.model_batch > 128:
            raise ValueError("model_batch cannot exceed 128")
        if not 0 <= self.pdq_strong <= self.pdq_distance <= 256 or not 0 <= self.pdq_quality <= 100:
            raise ValueError("invalid PDQ thresholds")
        if not 0 < self.sscd_similarity <= self.sscd_strong <= 1:
            raise ValueError("invalid SSCD thresholds")

    @classmethod
    def load(cls, config=None):
        if config is None:
            return cls()
        config = Path(config).resolve()
        options = tomllib.loads(config.read_text())
        for name in ("sscd_weight", "olaf", "panako_jar", "java"):
            value = options.get(name, "")
            if value and (name != "java" or "/" in value):
                options[name] = str((config.parent / value).resolve())
        return cls(**options)

    def public(self):
        hidden = {"sscd_weight", "olaf", "panako_jar", "java"}
        info = {f.name: getattr(self, f.name) for f in fields(self) if f.name not in hidden}
        info.update(sscd=OFFICIAL_SSCD_SHA256 if self.sscd_weight else None,
                    olaf=bool(self.olaf), panako=bool(self.panako_jar and self.use_panako))
        return info

    def digest(self):
        return sha256(json.dumps(self.public(), sort_keys=True).encode()).hexdigest()

    def feature_key(self):
        return json.dumps({
            "sampling": 2, "fps": self.fps, "edge": self.image_edge,
            "sscd": OFFICIAL_SSCD_SHA256 if self.sscd_weight else None,
        }, sort_keys=True)


def digest_file(path):
    with Path(path).open("rb") as source:
        return file_digest(source, "sha256").hexdigest()


def local_output(path):
    path = Path(path).resolve()
    for parent in (path, *path.parents):
        if (parent / ".git").exists():
            raise ValueError("runtime output must be outside a Git working tree")
    return path


def relative_input(root, value):
    relative = Path(value)
    if relative.is_absolute() or ".." in relative.parts or not relative.parts:
        raise ValueError("input must be a relative path within the media root")
    root = Path(root).resolve()
    target = (root / relative).resolve()
    if not target.is_relative_to(root):
        raise ValueError("input escapes the media root")
    return target


def fsync_directory(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_write(path, produce):
    fd, name = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    os.close(fd)
    temp = Path(name)
    try:
        produce(temp)
        with temp.open("rb") as stream:
            os.fsync(stream.fileno())
        os.replace(temp, path)
        fsync_directory(path.parent)
    finally:
        temp.unlink(missing_ok=True)


def atomic_json(path, value):
    atomic_write(path, lambda temp: temp.write_text(json.dumps(value, ensure_ascii=False) + "\n"))


def merged_intervals(intervals, gap=0):
    result = []
    for start, end in sorted(intervals):
        if end <= start:
            continue
        if result and start <= result[-1][1] + gap:
            result[-1][1] = max(end, result[-1][1])
        else:
            result.append([start, end])
    return result


def intersection(a, b):
    return max(0, min(a[1], b[1]) - max(a[0], b[0]))
