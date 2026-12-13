"""Local byte identity and bounded prefix candidate keys."""

from contextlib import contextmanager
from hashlib import md5, sha1, sha256
import os


CHUNK = 256 * 1024


class FileProbe:
    def __init__(self, stream):
        self.stream = stream
        self.stat = os.fstat(stream.fileno())
        self.size = self.stat.st_size
        self.head = stream.read(min(self.size, CHUNK))
        self.coarse = self.size, sha256(self.head).hexdigest()

    def digests(self, all_algorithms=False):
        hashes = [sha256()]
        if all_algorithms:
            hashes += [md5(usedforsecurity=False), sha1(usedforsecurity=False)]
        for chunk in self.blocks():
            for digest in hashes:
                digest.update(chunk)
        return tuple(h.hexdigest() for h in hashes)

    def blocks(self):
        yield self.head
        self.stream.seek(len(self.head))
        remaining = self.size - len(self.head)
        while remaining:
            data = self.stream.read(min(remaining, 1024 * 1024))
            if not data:
                raise ValueError("asset_changed_while_reading")
            remaining -= len(data)
            yield data


@contextmanager
def probe_file(path):
    with path.open("rb") as stream:
        yield FileProbe(stream)
