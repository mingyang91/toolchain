"""Select clear VOD HLS and DASH segments without handing manifests to FFmpeg."""

from dataclasses import dataclass
from decimal import Decimal
import math
import re
from urllib.parse import urljoin
from xml.etree import ElementTree as ET

from .http_sample import NetworkStop


MANIFEST_LIMIT = 1024 * 1024
SEGMENT_LIMIT = 100_000


@dataclass(frozen=True)
class Resource:
    url: str
    span: tuple | None = None


@dataclass(frozen=True)
class Segment:
    start: int
    end: int
    media: Resource
    init: Resource | None
    format: str


@dataclass
class Track:
    kind: str
    segments: list[Segment]

    @property
    def end(self):
        return max((segment.end for segment in self.segments), default=0)


ATTRIBUTES = re.compile(r'([A-Z0-9-]+)=("[^"]*"|[^,]+)')


def attributes(text):
    return {key: value.strip('"') for key, value in ATTRIBUTES.findall(text)}


def parse_range(text, previous_end=None):
    length, sep, offset = text.partition("@")
    start = int(offset) if sep else previous_end
    size = int(length)
    if start is None or start < 0 or size <= 0:
        raise NetworkStop("invalid_hls_byterange")
    return start, start + size


def load_hls(meter, url, audio_only):
    payload, location = meter.fetch(url, "hls_manifest", limit=MANIFEST_LIMIT)
    url = location["url"]
    manifest = payload.decode("utf-8-sig")
    lines = [s.strip() for s in manifest.splitlines() if s.strip()]
    if not lines or lines[0] != "#EXTM3U":
        raise NetworkStop("invalid_hls")
    variants = []
    audio = []
    for i, line in enumerate(lines):
        if line.startswith("#EXT-X-STREAM-INF:") and i + 1 < len(lines) and not lines[i + 1].startswith("#"):
            variants.append((attributes(line.split(":", 1)[1]), urljoin(url, lines[i + 1])))
        elif line.startswith("#EXT-X-MEDIA:"):
            attrs = attributes(line.split(":", 1)[1])
            if attrs.get("TYPE") == "AUDIO" and "URI" in attrs:
                audio.append(attrs)
    if not variants:
        return [Track("muxed", hls_segments(lines, url))]
    video_variants = [(props, child) for props, child in variants
                      if "RESOLUTION" in props or any(codec in props.get("CODECS", "")
                                                    for codec in ("avc", "hvc", "hev", "av01", "vp09"))]
    props, child = min(video_variants or variants, key=lambda x: int(x[0].get("BANDWIDTH", 0)))
    choices = [a for a in audio if a.get("GROUP-ID") == props.get("AUDIO")]
    audio_resource = min(choices, key=lambda x: x.get("DEFAULT") != "YES")["URI"] if choices else None

    def child_track(kind, uri):
        payload, location = meter.fetch(uri, f"hls_{kind}_playlist", limit=MANIFEST_LIMIT)
        child_doc = payload.decode("utf-8-sig")
        return Track(kind, hls_segments([s.strip() for s in child_doc.splitlines() if s.strip()], location["url"]))

    tracks = []
    if not audio_only or not audio_resource:
        tracks.append(child_track("video" if audio_resource else "muxed", child))
    if audio_resource:
        tracks.append(child_track("audio", urljoin(url, audio_resource)))
    return tracks


def hls_segments(lines, url):
    if "#EXT-X-ENDLIST" not in lines:
        raise NetworkStop("hls_live_or_incomplete_manifest")
    segments = []
    duration = None
    previous = None
    range_spec = None
    init = None
    position = Decimal(0)
    for line in lines:
        if line.startswith("#EXT-X-KEY:") and attributes(line.split(":", 1)[1]).get("METHOD") != "NONE":
            raise NetworkStop("protected_hls_unsupported")
        if line.startswith("#EXTINF:"):
            duration = Decimal(line.partition(":")[2].partition(",")[0])
        elif line.startswith("#EXT-X-MAP:"):
            attrs = attributes(line.partition(":")[2])
            init = Resource(urljoin(url, attrs["URI"]),
                            parse_range(attrs["BYTERANGE"], 0) if "BYTERANGE" in attrs else None)
        elif line.startswith("#EXT-X-BYTERANGE:"):
            range_spec = line.partition(":")[2]
        elif not line.startswith("#") and duration is not None:
            resource = urljoin(url, line)
            if not duration.is_finite() or duration <= 0:
                raise NetworkStop("invalid_hls_duration")
            start, end = round(position * 1000), round((position + duration) * 1000)
            if end <= start:
                raise NetworkStop("invalid_hls_duration")
            span = parse_range(range_spec, previous[1] if previous and previous[0] == resource else None) if range_spec else None
            previous = (resource, span[1]) if span else None
            fmt = "mov" if init else "mpegts"
            segments.append(Segment(start, end, Resource(resource, span), init, fmt))
            position += duration
            range_spec, duration = None, None
            if len(segments) > SEGMENT_LIMIT:
                raise NetworkStop("manifest_segment_limit")
    if not segments:
        raise NetworkStop("hls_missing_segments")
    return segments


ISO_DURATION = re.compile(r"P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$")
TEMPLATE = re.compile(r"\$(RepresentationID|Bandwidth|Number|Time)(?:%0(\d+)d)?\$|\$\$")


def duration_ms(value):
    if not value:
        return None
    match = ISO_DURATION.fullmatch(value)
    if not match:
        raise NetworkStop("unsupported_dash_duration")
    return round(sum(float(x or 0) * scale for x, scale in zip(match.groups(), (86400, 3600, 60, 1))) * 1000)


def base_url(node, url):
    element = node.find("BaseURL")
    return urljoin(url, element.text.strip()) if element is not None and element.text else url


def load_dash(meter, url, audio_only):
    doc, location = meter.fetch(url, "dash_manifest", limit=MANIFEST_LIMIT)
    url = location["url"]
    if b"<!" in doc.upper():
        raise NetworkStop("unsupported_dash_xml")
    root = ET.fromstring(doc)
    for node in root.iter():
        node.tag = node.tag.rsplit("}", 1)[-1]
    if root.tag != "MPD" or root.attrib.get("type", "static") != "static":
        raise NetworkStop("dash_live_or_invalid_manifest")
    if root.find(".//ContentProtection") is not None:
        raise NetworkStop("protected_dash_unsupported")
    total = duration_ms(root.get("mediaPresentationDuration"))
    url = base_url(root, url)
    by_kind = {"video": [], "audio": []}
    previous_end = 0
    periods = root.findall("Period")
    for i, period in enumerate(periods):
        start = duration_ms(period.get("start"))
        start = previous_end if start is None else start
        length = duration_ms(period.get("duration"))
        if length is None:
            boundary = duration_ms(periods[i + 1].get("start")) if i + 1 < len(periods) else total
            if boundary is None:
                raise NetworkStop("dash_unknown_period_duration")
            length = boundary - start
        previous_end = start + length
        if length <= 0:
            raise NetworkStop("invalid_dash_period")
        tracks = {"video": [], "audio": []}
        for group in period.findall("AdaptationSet"):
            for rep in group.findall("Representation"):
                mime = rep.get("mimeType", group.get("mimeType", ""))
                kind = rep.get("contentType", group.get("contentType", mime.partition("/")[0]))
                if kind in tracks and not (audio_only and kind == "video"):
                    tracks[kind].append((int(rep.get("bandwidth", "0")), group, rep))
        for kind, options in tracks.items():
            if options:
                _, group, rep = min(options, key=lambda entry: entry[0])
                rep_url = base_url(rep, base_url(group, base_url(period, url)))
                by_kind[kind].extend(dash_segments((root, period, group, rep), rep_url, start, length))
    return [Track(kind, segments) for kind, segments in by_kind.items() if segments]


def dash_number(val, values):
    def sub(match):
        key, width = match.groups()
        if key is None:
            return "$"
        if width and int(width) > 18:
            raise NetworkStop("dash_template_width")
        return str(values[key]).zfill(int(width)) if width else str(values[key])
    return TEMPLATE.sub(sub, val)


def mpd_range(text):
    if not text:
        return None
    a, b = map(int, text.split("-"))
    if a < 0 or b < a:
        raise NetworkStop("invalid_dash_range")
    return a, b + 1


def dash_segments(levels, url, period_start, period_length):
    templates = [child for node in levels if (child := node.find("SegmentTemplate")) is not None]
    lists = [child for node in levels if (child := node.find("SegmentList")) is not None]
    fields = {}
    timeline = None
    for template in templates or lists:
        fields.update(template.attrib)
        if (current := template.find("SegmentTimeline")) is not None:
            timeline = current
    scale, offset = int(fields.get("timescale", 1)), int(fields.get("presentationTimeOffset", 0))
    first_number = int(fields.get("startNumber", 1))
    if scale <= 0 or not (templates or lists):
        raise NetworkStop("dash_segment_addressing_unsupported")
    ticks = math.ceil(period_length * scale / 1000)
    points = []
    if timeline is None:
        step = int(fields.get("duration", 0))
        if step <= 0 or math.ceil(ticks / step) > SEGMENT_LIMIT:
            raise NetworkStop("invalid_dash_segment_duration")
        points = [(value + offset, step) for value in range(0, ticks, step)]
    else:
        cursor = 0
        spans = timeline.findall("S")
        for i, element in enumerate(spans):
            cursor = int(element.get("t", cursor))
            step, repeat = int(element.attrib["d"]), int(element.get("r", 0))
            if step <= 0:
                raise NetworkStop("invalid_dash_segment_duration")
            if repeat < 0:
                next_t = int(spans[i + 1].attrib["t"]) if i + 1 < len(spans) else offset + ticks
                repeat = max(0, math.ceil((next_t - cursor) / step) - 1)
            if len(points) + repeat + 1 > SEGMENT_LIMIT:
                raise NetworkStop("manifest_segment_limit")
            for _ in range(repeat + 1):
                points.append((cursor, step))
                cursor += step
    rep = levels[-1]
    values = {"RepresentationID": rep.get("id", ""), "Bandwidth": rep.get("bandwidth", "")}
    init, resources = None, []
    if templates:
        for i, (tick, _) in enumerate(points):
            values.update(Number=first_number + i, Time=tick)
            media = urljoin(url, dash_number(fields["media"], values))
            if "initialization" in fields:
                init = Resource(urljoin(url, dash_number(fields["initialization"], values)))
            resources.append((Resource(media), init))
    else:
        last = lists[-1]
        init_el = next((elem for node in reversed(lists) if (elem := node.find("Initialization")) is not None), None)
        if init_el is not None:
            init = Resource(urljoin(url, init_el.get("sourceURL", "")), mpd_range(init_el.get("range")))
        resources = [(Resource(urljoin(url, part.get("media", "")), mpd_range(part.get("mediaRange"))), init)
                     for part in last.findall("SegmentURL")]
    if len(resources) != len(points):
        raise NetworkStop("dash_segment_count_mismatch")
    segments = []
    for (tick, step), (source, header) in zip(points, resources):
        start = max(0, round((tick - offset) * 1000 / scale))
        end = min(period_length, round((tick + step - offset) * 1000 / scale))
        if end > start:
            segments.append(Segment(period_start + start, period_start + end, source, header, "mov"))
    return segments
