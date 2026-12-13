"""Run the pinned TorchScript model without importing FAISS or CV libraries."""

import json
import sys

import numpy as np

from .common import OFFICIAL_SSCD_SHA256, digest_file


MEAN = np.array((0.485, 0.456, 0.406), dtype=np.float32)
STD = np.array((0.229, 0.224, 0.225), dtype=np.float32)
EDGE, DIMENSIONS = 320, 512


def reply(value, data=b""):
    sys.stdout.buffer.write(json.dumps(value).encode() + b"\n")
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def main(weight, requested, threads):
    try:
        if digest_file(weight) != OFFICIAL_SSCD_SHA256:
            reply({"error": "sscd_checksum_mismatch"})
            return 1
        import torch
        torch.set_num_threads(int(threads))
        device = requested
        if device == "mps" and not torch.backends.mps.is_available():
            reply({"error": "mps_unavailable"})
            return 1
        if device == "rocm":
            if not torch.version.hip or not torch.cuda.is_available():
                reply({"error": "rocm_unavailable"})
                return 1
            device = "cuda"
        model = torch.jit.load(weight, map_location="cpu").eval().to(device)
        info = {"status": "ready", "device": requested, "torch_device": device, "torch": torch.__version__}
        if requested == "rocm":
            info.update(hip=torch.version.hip, hardware=torch.cuda.get_device_name(0),
                        target=getattr(torch.cuda.get_device_properties(0), "gcnArchName", None))
        reply(info)
    except (OSError, ImportError, RuntimeError, ValueError):
        reply({"error": "sscd_load_failed"})
        return 1
    try:
        with torch.inference_mode():
            while header := sys.stdin.buffer.readline(16):
                count = int(header)
                if not 1 <= count <= 128:
                    raise ValueError("invalid batch length")
                raw = sys.stdin.buffer.read(count * EDGE * EDGE * 3)
                batch = np.frombuffer(raw, np.uint8).reshape(count, EDGE, EDGE, 3).astype(np.float32)
                batch = ((batch / 255.0 - MEAN) / STD).transpose(0, 3, 1, 2).copy()
                out = model(torch.from_numpy(batch).to(device))
                if device == "mps":
                    torch.mps.synchronize()
                vec = out.cpu().numpy()
                if vec.shape != (count, DIMENSIONS) or not np.isfinite(vec).all():
                    raise ValueError("unexpected SSCD descriptors")
                quantized = np.clip(np.rint(vec * 127.0), -127, 127).astype(np.int8)
                reply({"rows": count}, quantized.tobytes())
    except (OSError, RuntimeError, ValueError):
        reply({"error": "sscd_inference_failed"})
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
