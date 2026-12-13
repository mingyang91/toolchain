"""Budgeted HTTP with logged response-body bytes and seekable range input."""

from collections import OrderedDict
import http.client
import io
import math
import queue
import re
import socket
from threading import Thread
from time import monotonic
from urllib.parse import urljoin, urlsplit

from .common import merged_intervals


class NetworkStop(Exception):
    pass


CONTENT_RANGE = re.compile(r"bytes (\d+)-(\d+)/(\d+)$")


class ExactReader:
    """Do not buffer body bytes while reading headers."""

    def __init__(self, sock, budget):
        self.sock = sock
        self.file = sock.makefile("rb", buffering=0)
        self.budget = budget

    def readline(self, limit=-1):
        data = bytearray()
        while limit < 0 or len(data) < limit:
            ch = self.read(1)
            if not ch:
                break
            data += ch
            if ch == b"\n":
                break
        return bytes(data)

    def read(self, length):
        blocks = bytearray()
        while len(blocks) < length:
            try:
                self.sock.settimeout(self.budget.time_left())
                data = self.file.read(length - len(blocks))
            except (TimeoutError, NetworkStop):
                if blocks:
                    break
                raise NetworkStop("time_budget") from None
            if not data:
                break
            blocks.extend(data)
        return bytes(blocks)

    def close(self):
        self.file.close()

    def flush(self):
        self.file.flush()


class ResponseSocket:
    def __init__(self, sock, budget):
        self.sock, self.budget = sock, budget

    def makefile(self, _):
        return ExactReader(self.sock, self.budget)


def origin(url):
    parsed = urlsplit(url)
    scheme, host, port = parsed.scheme, parsed.hostname, parsed.port
    if scheme not in {"http", "https"} or not host or parsed.username is not None or parsed.password is not None:
        raise NetworkStop("unsupported_url")
    return scheme, host, port or (443 if scheme == "https" else 80)


class Meter:
    def __init__(self, url, max_bytes, max_requests, timeout, allowed_origins=()):
        if max_bytes < 1 or max_requests < 1 or not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("network limits must be positive")
        self.origin = origin(url)
        self.allowed = {self.origin, *(origin(item) for item in allowed_origins)}
        self.max_bytes, self.max_requests, self.timeout = max_bytes, max_requests, timeout
        self.start = monotonic()
        self.deadline = self.start + timeout
        self.bytes = 0
        self.events = []
        self._addresses = {}

    def time_left(self):
        left = self.deadline - monotonic()
        if left <= 0:
            raise NetworkStop("time_budget")
        return left

    @property
    def remaining(self):
        return self.max_bytes - self.bytes

    def _connect(self, address, timeout=None, source_address=None):
        host, port = address
        infos = self._addresses.get(address)
        if infos is None:
            answer = queue.Queue(maxsize=1)

            def resolve():
                try:
                    answer.put(socket.getaddrinfo(host, port, type=socket.SOCK_STREAM))
                except OSError as error:
                    answer.put(error)

            Thread(target=resolve, daemon=True).start()
            try:
                infos = answer.get(timeout=self.time_left())
            except queue.Empty:
                raise NetworkStop("time_budget") from None
            if isinstance(infos, Exception):
                raise infos
            self._addresses[address] = infos
        for family, socktype, proto, _, sockaddr in infos:
            sock = socket.socket(family, socktype, proto)
            try:
                sock.settimeout(self.time_left())
                if source_address:
                    sock.bind(source_address)
                sock.connect(sockaddr)
                return sock
            except OSError:
                sock.close()
            except BaseException:
                sock.close()
                raise
        raise OSError("network connection failed")

    def fetch(self, url, purpose, *, span=None, limit=None, validator=None, retry=True):
        tried = False
        redirects = 0
        while True:
            try:
                data, details, location = self._request(url, purpose, span, limit, validator)
            except NetworkStop as error:
                if str(error) == "transport_interrupted" and retry and not tried:
                    tried = True
                    continue
                raise
            if not location:
                return data, details
            redirects += 1
            if redirects > 3:
                raise NetworkStop("redirect_limit")
            url = urljoin(url, location)

    def _request(self, url, purpose, span, limit, validator):
        scheme, host, port = origin(url)
        if (scheme, host, port) not in self.allowed:
            raise NetworkStop("disallowed_origin")
        if len(self.events) >= self.max_requests:
            raise NetworkStop("request_budget")
        left = self.time_left()
        if not self.remaining:
            raise NetworkStop("byte_budget")
        parsed = urlsplit(url)
        target = parsed.path or "/"
        if parsed.query:
            target += "?" + parsed.query
        headers = {"Accept-Encoding": "identity", "Connection": "close"}
        limit = min(self.remaining, limit or self.remaining)
        if span is not None:
            begin, end = span
            if begin < 0 or end <= begin or end - begin > self.remaining:
                raise NetworkStop("byte_budget")
            limit = end - begin
            headers["Range"] = f"bytes={begin}-{end - 1}"
            if validator:
                headers["If-Range"] = validator
        event = {"purpose": purpose, "range": list(span) if span else None, "status": None,
                 "client_body_bytes": 0, "stop_reason": None}
        self.events.append(event)
        connection_class = http.client.HTTPSConnection if scheme == "https" else http.client.HTTPConnection
        connection = connection_class(host, port, timeout=left)
        connection._create_connection = self._connect
        connection.response_class = lambda sock, **kwargs: http.client.HTTPResponse(
            ResponseSocket(sock, self), **kwargs
        )
        response = None
        try:
            connection.request("GET", target, headers=headers)
            response = connection.getresponse()
            event["status"] = response.status
            if response.status in (301, 302, 303, 307, 308):
                location = response.getheader("Location")
                if not location:
                    raise NetworkStop("invalid_redirect")
                return b"", {}, location
            if response.status in (429, 503):
                raise NetworkStop("server_budget_or_unavailable")
            if response.getheader("Content-Encoding", "identity") != "identity":
                raise NetworkStop("unsupported_content_encoding")
            total = None
            if span is not None:
                if response.status == 200:
                    if validator:
                        raise NetworkStop("remote_changed_or_range_ignored")
                    accepted = response.getheader("Accept-Ranges", "").lower()
                    raise NetworkStop("range_ignored" if accepted == "bytes" else "range_unavailable")
                match = CONTENT_RANGE.fullmatch(response.getheader("Content-Range", ""))
                if response.status != 206 or not match:
                    raise NetworkStop("invalid_range_response")
                first, last, total = map(int, match.groups())
                end = min(span[1], total)
                if first != span[0] or last + 1 != end or first > last or last >= total:
                    raise NetworkStop("invalid_content_range")
                limit = end - first
            elif response.status != 200:
                raise NetworkStop("unexpected_http_status")
            if response.length is not None and span is not None and response.length != limit:
                raise NetworkStop("invalid_range_length")
            body = bytearray()
            while len(body) < limit:
                amount = min(32768, limit - len(body))
                try:
                    chunk = response.read(amount)
                except http.client.IncompleteRead as error:
                    self._account(event, error.partial)
                    raise NetworkStop("transport_interrupted") from None
                self._account(event, chunk)
                if not chunk:
                    break
                body.extend(chunk)
            if span is not None and len(body) != limit:
                raise NetworkStop("transport_interrupted")
            if response.length not in (None, 0):
                raise NetworkStop("byte_budget" if not self.remaining else "transport_interrupted")
            if span is None and len(body) == limit and not response.isclosed() and response.length != 0:
                raise NetworkStop("byte_budget" if not self.remaining else "resource_size_limit")
            value = response.getheader("ETag")
            if not value or value.startswith("W/"):
                value = response.getheader("Last-Modified")
            return bytes(body), {"size": total, "validator": value, "url": url}, None
        except NetworkStop as error:
            event["stop_reason"] = str(error)
            raise
        except (OSError, http.client.HTTPException, ValueError):
            reason = "time_budget" if monotonic() >= self.deadline else "transport_interrupted"
            event["stop_reason"] = reason
            raise NetworkStop(reason) from None
        finally:
            if response is not None:
                response.close()
            connection.close()

    def _account(self, event, data):
        length = len(data)
        event["client_body_bytes"] += length
        self.bytes += length

    def metadata(self):
        return {
            "max_bytes": self.max_bytes, "max_requests": self.max_requests, "timeout_seconds": self.timeout,
            "client_body_bytes": self.bytes, "server_written_body_bytes": None,
            "request_count": len(self.events), "requests": self.events,
            "sampling_wall_ms": round((monotonic() - self.start) * 1000, 3),
        }


class RangeFile(io.RawIOBase):
    """Bounded file-like MOV input. Every decoder read goes through this object."""

    def __init__(self, meter, url, block_size=65536):
        self.meter, self.url, self.block_size = meter, url, block_size
        initial, details = meter.fetch(url, "range_probe", span=(0, 1))
        self.size, self.validator = details["size"], details["validator"]
        if self.size < 2:
            raise NetworkStop("whole_object_guard")
        self.blocks = OrderedDict()
        self.seen = [[0, len(initial)]]
        self.position = 0
        self.stop = None

    def readable(self):
        return True

    def seekable(self):
        return True

    def tell(self):
        return self.position

    def seek(self, position, whence=io.SEEK_SET):
        if whence == io.SEEK_CUR:
            position += self.position
        elif whence == io.SEEK_END:
            position += self.size
        if position < 0:
            raise OSError("negative seek")
        self.position = position
        return position

    def read(self, length=-1):
        if self.stop:
            return b""
        if length < 0:
            length = self.size - self.position
        output = bytearray()
        while self.position < self.size and len(output) < length:
            base = (self.position // self.block_size) * self.block_size
            try:
                block = self._block(base)
            except NetworkStop as error:
                self.stop = str(error)
                # libav may call the reader several times after EOF. Preserve the reason here.
                break
            within = self.position - base
            available = min(len(block) - within, length - len(output))
            if available <= 0:
                self.stop = "byte_budget"
                break
            output.extend(block[within:within + available])
            self.position += available
        return bytes(output)

    def _block(self, base):
        if base in self.blocks:
            self.blocks.move_to_end(base)
            return self.blocks[base]
        stop = min(base + self.block_size, self.size, base + self.meter.remaining)
        if stop <= base:
            raise NetworkStop("byte_budget")
        merged = merged_intervals([*self.seen, [base, stop]])
        if merged == [[0, self.size]]:
            raise NetworkStop("whole_object_guard")
        self.seen = merged
        data, info = self.meter.fetch(self.url, "range_media", span=(base, stop), validator=self.validator)
        if info["size"] != self.size or (self.validator and info["validator"] != self.validator):
            raise NetworkStop("remote_object_changed")
        self.blocks[base] = data
        if len(self.blocks) > 256:
            self.blocks.popitem(last=False)
        return data
