"""Closed wire protocol and deadline-bounded local frames."""

import base64
import json
import os
from pathlib import Path
import re
import select
import struct
import time


SCHEMA = json.loads(Path(__file__).with_name("protocol.schema.json").read_text())
DEFS = SCHEMA["$defs"]
FRAME = struct.Struct("=I")
REQUESTS = {DEFS[name]["properties"]["op"]["const"]: name
            for name in ("LookupShallow", "SegmentPut", "QueryDeep")}


def valid(value, spec):
    if "$ref" in spec:
        return valid(value, DEFS[spec["$ref"].removeprefix("#/$defs/")])
    if "const" in spec:
        return type(value) is type(spec["const"]) and value == spec["const"]
    if "enum" in spec:
        return type(value) is str and value in spec["enum"]
    if spec["type"] == "object":
        props = spec["properties"]
        return type(value) is dict and set(value) == set(props) and all(
            valid(value[key], prop) for key, prop in props.items())
    if spec["type"] == "string":
        return (type(value) is str and spec.get("minLength", 0) <= len(value) <= spec.get("maxLength", 128)
                and re.fullmatch(spec["pattern"], value) is not None)
    if spec["type"] == "integer":
        return type(value) is int and spec["minimum"] <= value <= spec["maximum"]
    return spec["type"] == "boolean" and type(value) is bool


def request_id(value):
    if isinstance(value, dict) and valid(value.get("request_id"), DEFS["RequestId"]):
        return value["request_id"]
    return None


def valid_request(value):
    if not isinstance(value, dict) or type(value.get("op")) is not str:
        return False
    spec = REQUESTS.get(value["op"])
    if not spec or not valid(value, DEFS[spec]):
        return False
    if spec == "SegmentPut":
        chunk = base64.b64decode(value["chunk"], validate=True)
        return (len(chunk) == value["length"] and base64.b64encode(chunk).decode() == value["chunk"]
                and value["position"] + value["length"] <= DEFS[spec]["properties"]["position"]["maximum"])
    return True


def verdict(identifier, status):
    value = {"version": DEFS["Version"]["const"], "request_id": identifier, "op": "verdict", "status": status}
    if not valid(value, DEFS["Verdict"]):
        raise ValueError("invalid verdict")
    return value


def wait(fd, deadline, *, write=False):
    left = deadline - time.monotonic()
    if left <= 0:
        raise TimeoutError
    readable, writable, _ = select.select([] if write else [fd], [fd] if write else [], [], left)
    if not (writable if write else readable):
        raise TimeoutError


def unique_object(pairs):
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError("duplicate JSON field")
    return value


def invalid_constant(_):
    raise ValueError("invalid JSON constant")


def read_exact(fd, length, deadline):
    buffer = bytearray()
    while len(buffer) < length:
        wait(fd, deadline)
        block = os.read(fd, length - len(buffer))
        if not block:
            raise EOFError("short frame")
        buffer.extend(block)
    return buffer


def read_frame(fd, deadline):
    (length,) = FRAME.unpack(read_exact(fd, FRAME.size, deadline))
    if not 1 <= length <= SCHEMA["x-frame-bytes"]:
        raise ValueError("invalid frame length")
    body = read_exact(fd, length, deadline)
    return json.loads(body.decode("utf-8"), object_pairs_hook=unique_object, parse_constant=invalid_constant)


def write_frame(fd, value, deadline):
    body = json.dumps(value, ensure_ascii=True, allow_nan=False, separators=(",", ":")).encode()
    if not 1 <= len(body) <= SCHEMA["x-frame-bytes"]:
        raise ValueError("invalid frame length")
    remaining = memoryview(FRAME.pack(len(body)) + body)
    while remaining:
        wait(fd, deadline, write=True)
        # A ready pipe may have room for only part of a frame.
        count = os.write(fd, remaining[:512])
        if not count:
            raise EOFError("short write")
        remaining = remaining[count:]
