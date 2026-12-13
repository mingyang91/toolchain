"""Decode a local still or sample video frames at their display timestamps."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from math import ceil
from pathlib import Path
from tempfile import TemporaryDirectory, TemporaryFile
import subprocess
import sys
from time import monotonic
import wave

import av
import cv2
import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError


IMAGE_SUFFIXES = {".bmp", ".gif", ".jpeg", ".jpg", ".jxl", ".png", ".tif", ".tiff", ".webp", ".avif", ".heic"}
VIDEO_SUFFIXES = {".avi", ".m4v", ".mkv", ".mov", ".mp4", ".mpg", ".mpeg", ".mts", ".ts", ".webm"}
AUDIO_RATE = 16000
LOCAL_FORMATS = "mov,matroska,webm,avi,mpegts,mpeg,ogg,flv"


@dataclass
class Frame:
    pts: int
    until: int
    image: np.ndarray | None
    exposure: int = 1


@dataclass
class Media:
    kind: str
    duration: int
    frames: list[Frame]
    audio: bool = False
    origin_seconds: float = 0
    visual_coverage: list = field(default_factory=list)
    codec: str | None = None
    decoder: str | None = None


def fit(rgb, edge):
    height, width = rgb.shape[:2]
    size = max(width, height)
    if size <= edge:
        return np.ascontiguousarray(rgb)
    return cv2.resize(rgb, (max(1, round(width * edge / size)), max(1, round(height * edge / size))),
                      interpolation=cv2.INTER_AREA)


def image_rgb(path, edge, source=None):
    filename = str(path) if source is None else f"/dev/fd/{source.fileno()}"
    pass_fds = () if source is None else (source.fileno(),)
    if path.suffix.lower() == ".jxl":
        # JPEG XL may contain an exactly reconstructable JPEG with its original EXIF.
        with TemporaryDirectory(prefix="mfp-jxl-") as directory:
            for suffix in (".jpg", ".png"):
                decoded = Path(directory) / f"decoded{suffix}"
                try:
                    subprocess.run(["djxl", filename, str(decoded), "--num_threads=2"], pass_fds=pass_fds,
                                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, check=True, timeout=45)
                    with Image.open(decoded) as image:
                        image = ImageOps.exif_transpose(image)
                        image.thumbnail((edge, edge), Image.Resampling.LANCZOS)
                        return np.array(image.convert("RGB"))
                except (OSError, subprocess.SubprocessError):
                    continue
    try:
        with Image.open(path if source is None else source) as image:
            image = ImageOps.exif_transpose(image)
            image.thumbnail((edge, edge), Image.Resampling.LANCZOS)
            return np.array(image.convert("RGB"))
    except UnidentifiedImageError:
        with TemporaryFile() as output:
            # The demuxer is fixed by the still image suffix for unsupported Pillow codecs.
            if path.suffix.lower() not in {".jxl", ".heic", ".avif"}:
                raise
            args = ["ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe",
                    "-i", filename, "-frames:v", "1", "-threads", "1",
                    "-f", "image2pipe", "-vcodec", "png", "pipe:1"]
            try:
                subprocess.run(args, stdout=output, stderr=subprocess.DEVNULL, check=True, timeout=45,
                               pass_fds=pass_fds)
            except subprocess.SubprocessError:
                raise ValueError("still_decode_failed") from None
            output.seek(0)
            with Image.open(output) as image:
                return fit(np.array(image.convert("RGB")), edge)


def clock_origin(container, stream):
    if stream is not None and stream.start_time is not None:
        return float(stream.start_time * stream.time_base)
    return float((container.start_time or 0) / av.time_base)


def duration_ms(container, video):
    if video is not None and video.duration is not None:
        return round(video.duration * video.time_base * 1000)
    return round((container.duration or 0) / (av.time_base / 1000))


def open_local(path, hwaccel=None):
    return av.open(path, mode="r", options={
        "protocol_whitelist": "file,pipe", "format_whitelist": LOCAL_FORMATS,
    }, hwaccel=hwaccel)


class HardwareDecodeError(RuntimeError):
    """The optional decoder needs a clean software retry."""


def display_stream(container):
    return next((v for v in container.streams.video if not v.disposition.attached_pic & v.disposition), None)


def hardware_probe(path, settings):
    from av.codec.hwaccel import HWAccel, hwdevices_available

    if sys.platform != "darwin" or "videotoolbox" not in hwdevices_available():
        raise HardwareDecodeError("videotoolbox_unavailable")
    if path.suffix.lower() not in {".mp4", ".m4v", ".mov"}:
        raise HardwareDecodeError("videotoolbox_container_unsupported")
    with open_local(path) as container:
        stream = display_stream(container)
        if stream is None or stream.codec_context.name not in {"av1", "libdav1d", "libaom-av1"}:
            raise HardwareDecodeError("videotoolbox_requires_av1")
        if duration_ms(container, stream) > settings.max_asset_seconds * 1000:
            raise ValueError("asset exceeds decode duration limit")
        stream.codec_context.thread_count = settings.threads
        frame = next(container.decode(stream))
        if frame.format.name not in {"yuv420p", "yuv420p10le"} or not 0 < max(frame.width, frame.height) <= 4096:
            raise HardwareDecodeError("videotoolbox_pixel_format_unsupported")
        props = frame_properties(frame)
        stamps = frame.pts, frame.time_base, frame.duration
        rgb = scaled_frame(frame, settings.image_edge)

    def check(frame, codec, first):
        if not codec.is_hwaccel or frame.format.name not in {"nv12", "p010le"}:
            raise HardwareDecodeError("videotoolbox_not_active")
        if frame.pts is None or not frame.time_base or frame_properties(frame) != props:
            raise HardwareDecodeError("videotoolbox_frame_metadata_changed")
        if first and ((frame.pts, frame.time_base, frame.duration) != stamps
                      or not np.array_equal(scaled_frame(frame, settings.image_edge), rgb)):
            raise HardwareDecodeError("videotoolbox_first_frame_differs")

    return HWAccel("videotoolbox", allow_software_fallback=False), check


def frame_properties(frame):
    return (frame.width, frame.height, frame.rotation, frame.color_range, frame.colorspace,
            frame.color_primaries, frame.color_trc)


def query_hardware():
    from av.codec.hwaccel import HWAccel, hwdevices_available

    if sys.platform != "darwin" or "videotoolbox" not in hwdevices_available():
        raise HardwareDecodeError("videotoolbox_unavailable")
    return HWAccel("videotoolbox", allow_software_fallback=False, is_hw_owned=True)


def check_query_hardware(frame, codec, _first):
    if (not codec.is_hwaccel or frame.format.name != "videotoolbox_vld"
            or frame.sw_format is None or frame.sw_format.name not in {"nv12", "p010le"}):
        raise HardwareDecodeError("videotoolbox_not_active")
    if frame.pts is None or not frame.time_base:
        raise HardwareDecodeError("videotoolbox_frame_metadata_missing")


def scaled_frame(decoded, edge):
    width, height = decoded.width, decoded.height
    shrink = min(1.0, edge / max(width, height))
    return decoded.to_ndarray(width=max(1, round(width * shrink)), height=max(1, round(height * shrink)),
                              format="rgb24")


def display_rgb(decoded, edge):
    rgb = scaled_frame(decoded, edge)
    degrees = decoded.rotation
    if not degrees:
        return rgb
    quarter = round(degrees / 90)
    if abs(degrees - quarter * 90) <= 1:
        return np.ascontiguousarray(np.rot90(rgb, quarter))
    center = (rgb.shape[1] / 2, rgb.shape[0] / 2)
    matrix = cv2.getRotationMatrix2D(center, degrees, 1)
    return cv2.warpAffine(rgb, matrix, (rgb.shape[1], rgb.shape[0]))


def indexed_frames(source, path, kind, points, settings, nearby=(), *, second_source=None):
    """Seek only to requested display frames and share decoding of nearby positions."""
    if kind == "image":
        return {0: image_rgb(path, settings.image_edge, source)}
    if second_source is not None and len(points) >= 3 and points[-1] - points[0] >= 3500:
        with open_local(source) as container:
            stream = display_stream(container)
            anchors = []
            if stream is not None and stream.time_base and len(stream.index_entries):
                index = stream.index_entries
                origin, base = clock_origin(container, stream), float(stream.time_base)
                anchors = [index.search_timestamp(round((origin + pts / 1000) / base)) for pts in points]
        source.seek(0)
        cuts = [i for i in range(1, len(anchors)) if anchors[i - 1] >= 0 and anchors[i] != anchors[i - 1]]
        if cuts:
            cut = min(cuts, key=lambda i: abs(i - len(points) / 2))
            half = replace(settings, threads=1)
            border = points[cut - 1]
            with second_source() as other, ThreadPoolExecutor(max_workers=1) as worker:
                tail = worker.submit(_read_indexed, other, points[cut:], half, [p for p in nearby if p > border])
                output = _read_indexed(source, points[:cut], half, [p for p in nearby if p <= border])
                output.update(tail.result())
                return output
    return _read_indexed(source, points, settings, nearby)


def _read_indexed(source, points, settings, nearby):
    output = {}
    if settings.query_decoder != "software":
        try:
            output = _indexed_video(source, points, settings, query_hardware(), nearby)
        except (HardwareDecodeError, av.error.FFmpegError, RuntimeError):
            pass
    missing = [pts for pts in points if pts not in output]
    if missing:
        source.seek(0)
        output.update(_indexed_video(source, missing, settings, None, set(nearby) - output.keys()))
    return output


def _indexed_video(source, points, settings, hardware, nearby):
    output = {}
    extras = set(nearby) - set(points)
    with open_local(source, hardware) as container:
        stream = display_stream(container)
        if stream is None or not stream.time_base:
            raise ValueError("reference_stream_missing")
        if hardware and stream.codec_context.codec.canonical_name not in {"h264", "hevc", "av1"}:
            raise HardwareDecodeError("videotoolbox_query_codec_unsupported")
        stream.codec_context.thread_count = settings.threads
        origin = clock_origin(container, stream)
        index = stream.index_entries
        frame_limit = max(360, min(2400, ceil(12 * float(stream.average_rate or 30)) + 16))
        decoded = iter(())
        previous = keyframe = pending = None
        time_base = float(stream.time_base)
        for pts in points:
            wanted = round((origin + pts / 1000) / time_base)
            entry = index.search_timestamp(wanted) if len(index) else -1
            anchor = index[entry].timestamp if entry >= 0 else None
            if previous is None or (anchor != keyframe if anchor is not None else pts - previous > 2800):
                container.seek(wanted, stream=stream, backward=True, any_frame=False)
                decoded = container.decode(stream)
                pending = None
            keyframe = anchor
            limit = monotonic() + 4
            for _ in range(frame_limit):
                if monotonic() > limit:
                    previous = None
                    break
                frame, pending = pending or next(decoded, None), None
                if frame is None:
                    previous = None
                    break
                if frame.pts is None or not frame.time_base:
                    continue
                if hardware:
                    check_query_hardware(frame, stream.codec_context, False)
                position = round((float(frame.pts * frame.time_base) - origin) * 1000)
                if position < pts - 12000:
                    previous = None
                    break
                if position > pts:
                    pending, previous = frame, pts
                    break
                if position == pts or (position in extras and len(output) < len(points) + 24):
                    output[position] = display_rgb(frame, settings.image_edge)
                if position == pts:
                    previous = pts
                    break
            else:
                previous = None
    return output


class Sampler:
    """Choose display frames at a fixed cadence and preserve static intervals."""

    def __init__(self, settings, consume=None):
        self.step = 1000 // settings.fps
        self.edge = settings.image_edge
        self.frames = []
        self.consume = consume
        self.current = None
        self._previous = None
        self._next = None
        self._still = None
        self._last = None

    def add(self, decoded, pts, exposure):
        if self._next is None:
            self._next = ((pts + self.step - 1) // self.step) * self.step
        self._last = (decoded, pts, exposure)
        if pts < self._next:
            self._previous = self._last
            return
        pick = self._last
        if self._previous is not None and self._next - self._previous[1] < pts - self._next:
            pick = self._previous
        self._keep(*pick)
        self._next += (max(0, (pts - self._next) // self.step) + 1) * self.step
        self._previous = self._last

    def _keep(self, decoded, pts, exposure):
        if self.current is not None and pts <= self.current.pts:
            return
        rgb = display_rgb(decoded, self.edge)
        # Exact equality after thumbnailing tolerates no visible movement at this scale.
        still = cv2.resize(rgb, (48, 48), interpolation=cv2.INTER_AREA)
        if self.current is not None and np.array_equal(still, self._still):
            self.current.until = max(self.current.until, pts + exposure)
            return
        if self.current is not None:
            self.current.until = max(self.current.until, pts)
            self._emit(self.current)
        self.current = Frame(pts, pts + exposure, rgb, exposure)
        self._still = still

    def _emit(self, frame):
        if self.consume is None:
            self.frames.append(frame)
        else:
            self.consume(frame)

    def finish(self, end):
        if self.current is None and self._last is not None:
            self._keep(*self._last)
        if self.current is not None:
            self.current.until = max(self.current.pts + 1, end)
            self._emit(self.current)
        return self.frames


def sample_video(container, stream, settings, origin, start=0, end=None, shift=0,
                 deadline=None, recover=None, consume=None, frame_check=None):
    sampler = Sampler(settings, consume)
    coverage = []
    last_end = start
    if not stream.codec_context.is_open:
        stream.codec_context.thread_count = settings.threads
    exposure_default = max(1, round(1000 / float(stream.average_rate or 30)))
    try:
        for index, decoded in enumerate(container.decode(stream)):
            if deadline:
                deadline()
            if frame_check:
                frame_check(decoded, stream.codec_context, index == 0)
            if decoded.pts is None or not decoded.time_base:
                continue
            pts = round((float(decoded.pts * decoded.time_base) - origin) * 1000) + shift
            if end is not None and pts >= end:
                break
            width = max(1, round(decoded.duration * decoded.time_base * 1000)) if decoded.duration else exposure_default
            stop = min(pts + width, end) if end is not None else pts + width
            if stop <= start:
                continue
            last_end = max(last_end, stop)
            if coverage and pts <= coverage[-1][1] + 2:
                coverage[-1][1] = max(coverage[-1][1], stop)
            else:
                coverage.append([max(pts, start), stop])
            if pts >= start:
                sampler.add(decoded, pts, width)
    except Exception as error:
        if recover is None:
            raise
        recover(error)
    return sampler.finish(last_end), coverage, last_end


def _decode_stream(container, settings, consume, check, audio_ready, *, frame_threads=False):
    stream = display_stream(container)
    if stream is None:
        raise ValueError("missing video stream")
    codec = stream.codec_context.codec.canonical_name
    if check is check_query_hardware and codec not in {"h264", "hevc", "av1"}:
        raise HardwareDecodeError("videotoolbox_query_codec_unsupported")
    if frame_threads and codec == "h264":
        stream.codec_context.thread_type = "FRAME"
    origin = clock_origin(container, stream)
    duration = duration_ms(container, stream)
    limit = settings.max_asset_seconds * 1000
    if duration > limit:
        raise ValueError("asset exceeds decode duration limit")
    has_audio = bool(container.streams.audio)
    if audio_ready is not None and has_audio and duration > 0:
        audio_ready(Media("video", duration, [], True, origin))
    frames, coverage, decoded_end = sample_video(
        container, stream, settings, origin, end=limit + 1, consume=consume, frame_check=check,
    )
    if check and (not coverage or decoded_end + 1000 < duration):
        raise HardwareDecodeError("videotoolbox_incomplete_decode")
    if not coverage or decoded_end > limit:
        raise ValueError("empty video or decode duration limit exceeded")
    return Media("video", max(decoded_end, duration), frames, has_audio, origin, coverage, codec,
                 "videotoolbox" if check else "software")


def decode_local(path, settings, *, consume=None, hardware=False, audio_ready=None, query_software=False):
    path = Path(path)
    suffix = path.suffix.lower()
    if suffix in IMAGE_SUFFIXES:
        frame = Frame(0, 0, image_rgb(path, settings.image_edge))
        if consume is not None:
            consume(frame)
        return Media("image", 0, [frame] if consume is None else [])
    if suffix not in VIDEO_SUFFIXES:
        raise ValueError("unsupported media extension")
    if hardware == "query" and settings.query_decoder == "auto" and sys.platform == "darwin":
        with open_local(path) as software:
            stream = display_stream(software)
            if stream is None:
                raise ValueError("missing video stream")
            codec = stream.codec_context
            # These resolution bands favored software in the local decode A/B.
            ceiling = {"h264": 1280 * 896, "av1": 1280 * 720}.get(codec.codec.canonical_name, 0)
            if 0 < codec.width * codec.height <= ceiling:
                return _decode_stream(software, settings, consume, None, audio_ready, frame_threads=True)
    try:
        if hardware == "query":
            decoder, check = query_hardware(), check_query_hardware
        else:
            decoder, check = hardware_probe(path, settings) if hardware else (None, None)
        with open_local(path, decoder) as container:
            return _decode_stream(container, settings, consume, check, audio_ready, frame_threads=query_software)
    except HardwareDecodeError:
        raise
    except (RuntimeError, av.error.FFmpegError, StopIteration) as error:
        if hardware:
            raise HardwareDecodeError(f"videotoolbox_decode_{type(error).__name__}") from error
        raise


def audio_samples(container, stream, origin, start, end, shift=0, deadline=None, recover=None, sink=None):
    """Resample and label audio from decoded sample clocks, including gaps."""
    resampler = av.AudioResampler(format="s16", layout="mono", rate=AUDIO_RATE)
    result = []
    sample_started = False
    start_sample, end_sample = (round(value * AUDIO_RATE / 1000) for value in (start, end))
    shift_samples = round((shift / 1000 - origin) * AUDIO_RATE)
    last = start_sample

    def add(block):
        nonlocal last
        for audio in block:
            data = audio.to_ndarray().reshape(-1)
            src = (round(audio.pts * audio.time_base * AUDIO_RATE) + shift_samples
                   if audio.pts is not None and audio.time_base else last)
            a, b = max(src, start_sample, last), min(src + len(data), end_sample)
            if b > a:
                if sink is None:
                    result.append((a, data[a-src:b-src].copy()))
                else:
                    sink(a, data[a-src:b-src])
                last = b

    try:
        for decoded in container.decode(stream):
            if deadline:
                deadline()
            if decoded.pts is not None and decoded.time_base:
                pts = round(decoded.pts * decoded.time_base * AUDIO_RATE) + shift_samples
                if pts >= end_sample + AUDIO_RATE // 8:
                    break
            add(resampler.resample(decoded))
            sample_started = True
    except Exception as error:
        if recover is None:
            raise
        recover(error)
    if sample_started:
        add(resampler.resample(None))
    return result


@contextmanager
def wav_sink(file, start_ms):
    last = round(start_ms * AUDIO_RATE / 1000)
    with wave.open(str(file), "wb") as output:
        output.setparams((1, 2, AUDIO_RATE, 0, "NONE", "not compressed"))

        def put(start, samples):
            nonlocal last
            while start > last:
                step = min(start - last, 32768)
                output.writeframesraw(bytes(step * 2))
                last += step
            data = samples[max(0, last - start):]
            output.writeframesraw(data.astype("<i2", copy=False).tobytes())
            last += len(data)

        yield put


def write_wav(file, chunks, start_ms=0):
    with wav_sink(file, start_ms) as put:
        for start, samples in chunks:
            put(start, samples)


def extract_audio(path, out, media):
    with open_local(path) as container, wav_sink(out, 0) as put:
        audio_samples(container, container.streams.audio[0], media.origin_seconds, 0, media.duration, sink=put)
    with wave.open(str(out)) as decoded:
        return decoded.getnframes() > 0
