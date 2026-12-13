"""Real PDQ, official SSCD int8 descriptors, and local geometric verification."""

from dataclasses import dataclass
import json
from pathlib import Path
import subprocess
import sys

import cv2
import numpy as np
from PIL import Image
import pdqhash

EMBED_DIM = 512
INPUT_EDGE = 320


def oriented(image, angle=0):
    if angle >= 4:
        image = image[:, ::-1]
    return np.ascontiguousarray(np.rot90(image, angle % 4))


def trim_matte(image):
    """Remove dark letterbox rows or columns while retaining the full content."""
    dark = cv2.inRange(image, (0, 0, 0), (23, 23, 23))
    rows = np.flatnonzero(np.count_nonzero(dark, axis=1) / image.shape[1] < 0.985)
    cols = np.flatnonzero(np.count_nonzero(dark, axis=0) / image.shape[0] < 0.985)
    if len(rows) and len(cols):
        top, bottom, left, right = rows[0], rows[-1] + 1, cols[0], cols[-1] + 1
        if (bottom - top >= image.shape[0] * .6 and right - left >= image.shape[1] * .6):
            return np.ascontiguousarray(image[top:bottom, left:right])
    return image


def pdq(image):
    bits, quality = pdqhash.compute(image)
    return np.packbits(bits, bitorder="big"), quality


def pdq_dihedral(image):
    """Return native DCT transforms in oriented() order, with the original quality."""
    bits, quality = pdqhash.compute_dihedral(image)
    order = (0, 1, 2, 3, 5, 6, 4, 7)
    return np.packbits(np.asarray(bits)[list(order)], axis=1, bitorder="big"), quality


def thumbnail(image):
    ok, data = cv2.imencode(".jpg", cv2.cvtColor(image, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 91])
    if not ok:
        raise ValueError("thumbnail encoding failed")
    return data.tobytes()


def decode_thumb(data):
    bgr = cv2.imdecode(np.frombuffer(data, dtype=np.uint8), cv2.IMREAD_COLOR)
    if bgr is None:
        raise ValueError("corrupt thumbnail")
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)


class Unavailable(RuntimeError):
    """A configured backend could not be used."""


class SSCD:
    def __init__(self, settings):
        self.settings = settings
        self.process = None
        self._info = None
        self.error = None

    @property
    def info(self):
        if self._info is not None:
            return self._info
        if self.error:
            raise Unavailable(self.error)
        settings = self.settings
        if not settings.sscd_weight:
            raise Unavailable("sscd_not_configured")
        try:
            # Torch and FAISS macOS wheels each ship an OpenMP runtime.
            self.process = subprocess.Popen(
                [sys.executable, "-B", "-m", "mfp.sscd_worker", settings.sscd_weight,
                 settings.device, str(settings.threads)],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                env={"PYTHONPATH": str(Path(__file__).resolve().parents[1])},
            )
            self._info = self._reply()
            return self._info
        except (OSError, ValueError, Unavailable) as error:
            self.error = str(error) if isinstance(error, Unavailable) else "sscd_worker_start_failed"
            self.close()
            raise Unavailable(self.error) from None

    def _reply(self):
        line = self.process.stdout.readline(8192)
        if not line:
            raise Unavailable("sscd_worker_exited")
        value = json.loads(line)
        if value.get("error"):
            raise Unavailable(value["error"])
        return value

    def close(self):
        if self.process:
            try:
                self.process.stdin.close()
            except BrokenPipeError:
                pass
            try:
                self.process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait()
            self.process.stdout.close()
        self.process, self._info = None, None

    def embed(self, images):
        _ = self.info
        rows = []
        try:
            for start in range(0, len(images), self.settings.model_batch):
                batch = [
                    Image.fromarray(image).resize((INPUT_EDGE, INPUT_EDGE), Image.Resampling.BILINEAR).tobytes()
                    for image in images[start:start + self.settings.model_batch]
                ]
                self.process.stdin.write(f"{len(batch)}\n".encode())
                for data in batch:
                    self.process.stdin.write(data)
                self.process.stdin.flush()
                reply = self._reply()
                raw = self.process.stdout.read(len(batch) * EMBED_DIM)
                if reply.get("rows") != len(batch) or len(raw) != len(batch) * EMBED_DIM:
                    raise Unavailable("sscd_invalid_descriptors")
                rows.append(np.frombuffer(raw, np.int8).reshape(-1, EMBED_DIM))
        except (OSError, ValueError, Unavailable) as error:
            self.error = str(error) if isinstance(error, Unavailable) else "sscd_worker_failed"
            self.close()
            raise Unavailable(self.error) from None
        return np.concatenate(rows) if rows else np.empty((0, EMBED_DIM), dtype=np.int8)


@dataclass(frozen=True)
class Geometry:
    inliers: int
    inlier_ratio: float
    spread: float
    overlap: float
    tile_agreement: float
    median_error: float
    difference: float
    chroma_error_p85: float | None = None

    @property
    def verified(self):
        return (self.inliers >= 10 and self.inlier_ratio >= .44 and self.spread >= .05
                and self.overlap >= .50 and self.tile_agreement >= .74 and self.median_error <= 13
                and self.difference <= 27)

    @property
    def strong_still(self):
        # Near-full frames from a burst can have an excellent homography across static background.
        return self.verified and (self.overlap < .90 or self.inliers < 100 or self.inlier_ratio >= .978)


def geometric_verify(query, reference, *, check_color=False):
    query_rgb, reference_rgb = query, reference
    query = cv2.cvtColor(query_rgb, cv2.COLOR_RGB2GRAY)
    reference = cv2.cvtColor(reference_rgb, cv2.COLOR_RGB2GRAY)
    sift = cv2.SIFT_create(nfeatures=1400, contrastThreshold=.018)
    qk, qd = sift.detectAndCompute(query, None)
    rk, rd = sift.detectAndCompute(reference, None)
    if qd is None or rd is None or min(len(qd), len(rd)) < 2:
        return None
    matches = cv2.BFMatcher(cv2.NORM_L2).knnMatch(qd, rd, k=2)
    good = [pair[0] for pair in matches if len(pair) == 2 and pair[0].distance < .75 * pair[1].distance]
    if len(good) < 8:
        return None
    q = np.float32([qk[m.queryIdx].pt for m in good])
    r = np.float32([rk[m.trainIdx].pt for m in good])
    matrix, mask = cv2.findHomography(q, r, cv2.RANSAC, 3.0, maxIters=1600, confidence=.995)
    if matrix is None or mask is None or not np.isfinite(matrix).all():
        return None
    inliers = mask[:, 0].astype(bool)
    if inliers.sum() < 4:
        return None
    spread = cv2.contourArea(cv2.convexHull(q[inliers])) / query.size
    warped = cv2.warpPerspective(query, matrix, reference.shape[::-1])
    valid = cv2.warpPerspective(np.ones(query.shape, dtype=np.uint8), matrix, reference.shape[::-1])
    valid = cv2.erode(valid, np.ones((9, 9), dtype=np.uint8)).astype(bool)
    if not valid.any():
        return None
    scaled_error = cv2.absdiff(cv2.GaussianBlur(warped, (5, 5), 0),
                              cv2.GaussianBlur(reference, (5, 5), 0))
    signed = warped.astype(np.int16) - reference
    centered_error = np.abs(signed - np.median(signed[valid]))
    tile_errors = []
    for row in np.array_split(np.arange(reference.shape[0]), 8):
        for column in np.array_split(np.arange(reference.shape[1]), 8):
            tile = np.ix_(row, column)
            available = valid[tile]
            if available.size and available.mean() >= .65:
                tile_errors.append(float(np.median(centered_error[tile][available])))
    chroma_error = None
    if check_color:
        color = cv2.warpPerspective(query_rgb, matrix, reference.shape[::-1])
        warped_chroma = cv2.cvtColor(color, cv2.COLOR_RGB2YCrCb)[:, :, 1:].astype(np.int16)
        reference_chroma = cv2.cvtColor(reference_rgb, cv2.COLOR_RGB2YCrCb)[:, :, 1:]
        errors = np.max(np.abs(warped_chroma - reference_chroma), axis=2)
        chroma_error = float(np.quantile(errors[valid], .85))
    return Geometry(
        int(inliers.sum()), float(inliers.mean()), float(spread), float(valid.mean()),
        sum(x <= 18 for x in tile_errors) / max(1, len(tile_errors)),
        float(np.median(scaled_error[valid])), float(np.quantile(centered_error[valid], .82)), chroma_error,
    )


def direct_agreement(query, reference):
    """Cheap pixel test used as a second check on strong, uncropped PDQ hits."""
    dims = (96, 96)
    a = cv2.resize(query, dims, interpolation=cv2.INTER_AREA)
    b = cv2.resize(reference, dims, interpolation=cv2.INTER_AREA)
    err = np.abs(a.astype(np.int16) - b)
    return float(np.quantile(err, .85))
