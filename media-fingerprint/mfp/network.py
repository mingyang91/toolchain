"""Plan and decode metered remote windows and pass them to local visual fusion."""

from contextlib import nullcontext
from dataclasses import dataclass, field
from decimal import InvalidOperation
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from time import perf_counter
from urllib.parse import urlsplit
from xml.etree.ElementTree import ParseError

import av

from .common import intersection, merged_intervals
from .http_sample import Meter, NetworkStop, RangeFile
from .media import (
    AUDIO_RATE, Media, audio_samples, clock_origin, duration_ms, sample_video, write_wav,
)
from .playlists import load_dash, load_hls


STOP_ALL = {"byte_budget", "request_budget", "time_budget", "server_budget_or_unavailable"}


def windows_for(duration, window_ms=12000, explicit=()):
    if duration < 2:
        raise NetworkStop("unknown_or_too_short_duration")
    if explicit:
        proposed = []
        for window in explicit:
            if isinstance(window, str):
                start, end = map(int, window.split(":"))
            else:
                start, end = window
            if not 0 <= start < end <= duration:
                raise ValueError("window must be inside the media duration")
            proposed.append([start, end])
        windows = merged_intervals(proposed)
        if sum(end - start for start, end in windows) >= duration:
            raise NetworkStop("whole_timeline_guard")
        return windows
    if not 10000 <= window_ms <= 20000:
        raise ValueError("default sampling window must be 10 to 20 seconds")
    width = min(window_ms, max(1, duration // 8))
    return merged_intervals([[duration * percent // 100, duration * percent // 100 + width]
                             for percent in (0, 25, 50, 75)])


def open_bytes(source, fmt):
    return av.open(source, format=fmt, mode="r", buffer_size=32768, options={
        "protocol_whitelist": "pipe", "enable_drefs": "0", "probesize": "1048576",
        "analyzeduration": "1000000",
    })


def seek_at(container, stream, origin, start):
    if start == 0:
        container.seek(int(origin / float(stream.time_base)), stream=stream, backward=True)
    else:
        container.seek(int((origin + start / 1000) / float(stream.time_base)),
                       stream=stream, backward=True)


@dataclass
class Capture:
    duration: int = 0
    windows: list = field(default_factory=list)
    frames: list = field(default_factory=list)
    audio: dict = field(default_factory=dict)
    video_coverage: list = field(default_factory=list)
    video_present: bool = False
    audio_present: bool = False
    reasons: list = field(default_factory=list)

    def stop(self, error):
        if isinstance(error, NetworkStop):
            reason = str(error)
        elif isinstance(error, (ParseError, UnicodeError, InvalidOperation, KeyError, ValueError)):
            reason = "unsupported_or_invalid_manifest"
        else:
            reason = "window_decode_failed"
        self.reasons.append(reason)

    def streams(self, container, *, video, audio):
        v = container.streams.video[0] if video and container.streams.video else None
        a = container.streams.audio[0] if audio and container.streams.audio else None
        self.video_present |= v is not None
        self.audio_present |= a is not None
        return v, a

    def metadata(self, meter, protocol, audio_only):
        exposures = merged_intervals(self.video_coverage, gap=2)
        heard = merged_intervals(
            [[round(t * 1000 / AUDIO_RATE), round((t + len(data)) * 1000 / AUDIO_RATE)]
             for chunks in self.audio.values() for t, data in chunks], gap=2,
        )
        requested = sum(b - a for a, b in self.windows)
        eff = [{ "requested_ms": window,
                 "video": clipped(exposures, window), "audio": clipped(heard, window)}
               for window in self.windows]
        video_ms = sum(length(window["video"]) for window in eff)
        audio_ms = sum(length(window["audio"]) for window in eff)
        video_coverage = video_ms / requested if requested else 0
        audio_coverage = audio_ms / requested if requested else 0
        adequate = bool(requested and
                        (audio_coverage >= .95 if audio_only else video_coverage >= .95) and
                        (not self.audio_present or audio_coverage >= .95))
        stop_reasons = list(dict.fromkeys(self.reasons))
        status = "complete_windows" if adequate and not stop_reasons else ("partial" if video_ms or audio_ms else "unavailable")
        return {
            **meter.metadata(), "protocol": protocol, "status": status, "duration_ms": self.duration,
            "windows": eff, "video_coverage": round(video_coverage, 6),
            "audio_coverage": round(audio_coverage, 6), "video_present": self.video_present,
            "audio_present": self.audio_present, "coverage_adequate": adequate,
            "video_asset_coverage": round(video_ms / max(1, self.duration), 6),
            "audio_asset_coverage": round(audio_ms / max(1, self.duration), 6),
            "stop_reason": stop_reasons[-1] if stop_reasons else ("sample_complete" if adequate else "coverage_gap"),
            "stop_reasons": stop_reasons,
        }


def clipped(intervals, window):
    return [[max(a, window[0]), min(b, window[1])] for a, b in intervals if intersection((a, b), window)]


def length(intervals):
    return sum(b - a for a, b in intervals)


def range_samples(capture, meter, url, settings, window_ms, explicit, audio_only):
    source = RangeFile(meter, url)
    try:
        with open_bytes(source, "mov") as container:
            v, a = capture.streams(container, video=True, audio=True)
            capture.duration = duration_ms(container, v)
            capture.windows = windows_for(capture.duration, window_ms, explicit)
            origin = clock_origin(container, v or a)
            for start, end in capture.windows:
                if v is not None and not audio_only:
                    seek_at(container, v, origin, start)
                    frames, coverage, _ = sample_video(
                        container, v, settings, origin, start, end,
                        deadline=meter.time_left, recover=capture.stop,
                    )
                    capture.frames.extend(frames)
                    capture.video_coverage.extend(coverage)
                if source.stop:
                    raise NetworkStop(source.stop)
                if a is not None:
                    seek_at(container, a, origin, start)
                    capture.audio[(start, end)] = audio_samples(
                        container, a, origin, start, end, deadline=meter.time_left, recover=capture.stop,
                    )
                if source.stop:
                    raise NetworkStop(source.stop)
    except av.error.FFmpegError:
        if source.stop:
            raise NetworkStop(source.stop) from None
        raise


def segment_samples(capture, meter, url, settings, window_ms, explicit, audio_only, protocol):
    tracks = (load_hls if protocol == "hls" else load_dash)(meter, url, audio_only)
    capture.duration = max((t.end for t in tracks), default=0)
    capture.windows = windows_for(capture.duration, window_ms, explicit)
    capture.audio_present = any(track.kind == "audio" for track in tracks)
    capture.video_present = any(track.kind == "video" for track in tracks) and not audio_only
    heard = {}
    decoded = set()
    init_bytes = {}
    selected = {track.kind: set() for track in tracks}
    audio_order = {"audio": 0, "muxed": 1, "video": 2}
    for window in capture.windows:
        for track in sorted(tracks, key=lambda item: audio_order[item.kind]):
            for segment in track.segments:
                if not intersection((segment.start, segment.end), window):
                    continue
                key = (track.kind, segment)
                selected_set = selected[track.kind]
                if key in decoded:
                    continue
                if segment not in selected_set and len(selected_set) + 1 >= len(track.segments):
                    capture.stop(NetworkStop("whole_timeline_guard"))
                    continue
                selected_set.add(segment)
                try:
                    header = b""
                    if segment.init:
                        if segment.init not in init_bytes:
                            init_bytes[segment.init], _ = meter.fetch(
                                segment.init.url, f"{track.kind}_init", span=segment.init.span,
                            )
                        header = init_bytes[segment.init]
                    media, _ = meter.fetch(
                        segment.media.url, f"{track.kind}_segment", span=segment.media.span,
                    )
                    decoded.add(key)
                    # A selected segment can supply more than one disjoint requested window.
                    for chosen in capture.windows:
                        if not intersection((segment.start, segment.end), chosen):
                            continue
                        start, end = max(chosen[0], segment.start), min(chosen[1], segment.end)
                        decode_segment(capture, meter, track.kind, segment, header + media, settings,
                                       start, end, chosen, heard, audio_only)
                except (av.error.FFmpegError, NetworkStop) as error:
                    capture.stop(error)
                    if str(error) in STOP_ALL:
                        return


def decode_segment(capture, meter, kind, segment, payload, settings, start, end, window, heard, audio_only):
    with open_bytes(BytesIO(payload), segment.format) as container:
        v, a = capture.streams(container, video=kind in {"video", "muxed"} and not audio_only,
                              audio=kind in {"audio", "muxed"})
        origin = clock_origin(container, v or a)
        if v is not None:
            frames, coverage, _ = sample_video(
                container, v, settings, origin, start, end, segment.start,
                deadline=meter.time_left, recover=capture.stop,
            )
            capture.frames.extend(frames)
            capture.video_coverage.extend(coverage)
        if a is not None:
            # Separate streaming audio has an independent clock and avoids a video fetch entirely when requested.
            with open_bytes(BytesIO(payload), segment.format) if v is not None else nullcontext(container) as audio:
                stream = audio.streams.audio[0]
                chunks = audio_samples(
                    audio, stream, origin, start, end, segment.start,
                    deadline=meter.time_left, recover=capture.stop,
                )
            heard.setdefault(tuple(window), []).extend(chunks)
            capture.audio = heard


def sample_url(url, settings, *, protocol=None, max_bytes=12 * 1024 * 1024, max_requests=96,
               timeout=25., window_ms=12000, explicit=(), audio_only=False, allowed_origins=()):
    suffix = Path(urlsplit(url).path).suffix.lower()
    protocol = protocol or {".mpd": "dash", ".m3u8": "hls"}.get(suffix, "range")
    meter = Meter(url, max_bytes, max_requests, timeout, allowed_origins)
    capture = Capture()
    try:
        if protocol == "range":
            range_samples(capture, meter, url, settings, window_ms, explicit, audio_only)
        elif protocol in ("hls", "dash"):
            segment_samples(capture, meter, url, settings, window_ms, explicit, audio_only, protocol)
        else:
            raise ValueError("unknown network protocol")
    except (NetworkStop, av.error.FFmpegError, ParseError, UnicodeError, InvalidOperation, KeyError) as error:
        capture.stop(error)
    by_pts = {}
    for frame in sorted(capture.frames, key=lambda sample: sample.pts):
        if frame.pts not in by_pts:
            by_pts[frame.pts] = frame
    media = Media("video", capture.duration, list(by_pts.values()), capture.audio_present,
                  visual_coverage=capture.video_coverage)
    return media, capture.audio, capture.metadata(meter, protocol, audio_only)


def query_url(matcher, args):
    started = perf_counter()
    media, audio, network = sample_url(
        args.url, matcher.settings, protocol=args.protocol, max_bytes=args.max_bytes,
        max_requests=args.max_requests, timeout=args.timeout, window_ms=args.window_ms,
        explicit=args.window or (), audio_only=args.audio_only, allowed_origins=args.allow_origin,
    )
    with TemporaryDirectory(dir=matcher.catalog.directory, prefix="net-query-") as tmp:
        wavs = []
        for i, ((start, end), chunks) in enumerate(sorted(audio.items())):
            path = Path(tmp) / f"window-{i}.wav"
            if chunks:
                write_wav(path, sorted(chunks, key=lambda x: x[0]), start)
                wavs.append((path, end - start, start))
        return matcher.match_sample(args.id, media, wavs, started, network=network)
