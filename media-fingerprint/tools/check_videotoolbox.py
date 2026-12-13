"""Compare the optional real AV1 backend with default software ingestion."""

import argparse
from dataclasses import replace
from hashlib import sha256
import json
import os
from pathlib import Path
import sys

MODULE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MODULE))

from check_network import ff
from mfp.catalog import Catalog
from mfp.common import Settings, atomic_json, local_output
from mfp.matcher import Matcher
from mfp.media import HardwareDecodeError, decode_local


def feature_digest(catalog):
    rows = catalog.db.execute(
        """SELECT media_id,pts,until_ms,exposure,pdq,pdq_quality,embedding,thumb FROM frames
           ORDER BY media_id,pts,id"""
    )
    digest, count = sha256(), 0
    for row in rows:
        for item in row:
            value = item if isinstance(item, bytes) else str(item).encode()
            digest.update(len(value).to_bytes(8, "big"))
            digest.update(value)
        count += 1
    return {"sha256": digest.hexdigest(), "frames": count}


def geometry_case(media, settings):
    src, rotated = media / "vfr.mp4", media / "vfr-rotated.mp4"
    ff("-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=3", "-vf",
       "select='not(mod(n,3))+between(t,0.9,1.7)'", "-fps_mode", "vfr",
       "-c:v", "libsvtav1", "-preset", "10", "-svtav1-params", "lp=2",
       "-color_range", "pc", "-colorspace", "bt709", "-color_trc", "bt709",
       "-color_primaries", "bt709", src)
    ff("-display_rotation", "90", "-i", src, "-c", "copy", rotated)
    software = decode_local(rotated, settings)
    assert software.frames[0].image.shape == (320, 180, 3)
    try:
        hardware = decode_local(rotated, settings, hardware=True)
    except HardwareDecodeError as error:
        with Catalog(media.parent / "synthetic-fallback", replace(settings, index_decoder="videotoolbox_av1")) as catalog:
            results, _ = catalog.apply(media, [{"schema_version": 1, "op": "upsert", "media_id": "VFR",
                                                "path": rotated.name}])
        assert results[0]["status"] == "indexed" and results[0]["decoder"]["used"] == "software"
        return {"rotated_vfr": "software_fallback", "reason": str(error), "pts_ms": [f.pts for f in software.frames]}
    import numpy as np
    assert [f.pts for f in software.frames] == [f.pts for f in hardware.frames]
    assert [f.until for f in software.frames] == [f.until for f in hardware.frames]
    assert all(np.array_equal(a.image, b.image) for a, b in zip(software.frames, hardware.frames))
    return {"rotated_vfr": "videotoolbox_exact", "pts_ms": [f.pts for f in hardware.frames],
            "shape": list(hardware.frames[0].image.shape)}


def comparison_signature(row):
    return row["decision"], row["accepted_media_ids"], [
        (c["media_id"], c["relation"], c["direction"], c["mappings"], c.get("rejection"))
        for c in row["candidates"]
    ]


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixtures", type=Path, required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    output = local_output(args.output)
    output.mkdir(mode=0o700, parents=True)
    private = args.fixtures.resolve(strict=True) / "private"
    truth = [json.loads(line) for line in (private / "truth.jsonl").read_text().splitlines()]
    selected = [row for row in truth if row["split"] == "calibration"]
    refs = [{"schema_version": 1, "op": "upsert", "media_id": row["id"], "path": row["path"]}
            for row in selected if row["role"] == "reference"]
    queries = [(row["id"], row["path"]) for row in selected if row["role"] == "query"]
    settings = Settings.load(args.config)
    variants = {}
    for mode in ("software", "videotoolbox_av1"):
        with Catalog(output / mode, replace(settings, index_decoder=mode)) as catalog:
            rows, index = catalog.apply(private, refs)
            assert index["indexed_count"] == len(refs) and index["failed_count"] == 0
            feature = feature_digest(catalog)
            model = catalog.vision.info if settings.sscd_weight else None
        variants[mode] = {"index": index, "features": feature, "sscd": model,
                          "asset_decoders": [row["decoder"] for row in rows]}
    signatures = []
    for mode in ("software", "videotoolbox_av1"):
        # Use the same query path and model in both lanes. Only referenced assets used different decoders.
        with Catalog(output / mode, settings) as catalog:
            matcher = Matcher(catalog)
            rows = [matcher.query(private, key, path) for key, path in queries]
        (output / f"{mode}.jsonl").write_text("".join(json.dumps(row) + "\n" for row in rows))
        signatures.append([comparison_signature(row) for row in rows])
    synthetic = output / "synthetic"
    synthetic.mkdir()
    rotated_vfr = geometry_case(synthetic, settings)
    compared = sum(a == b for a, b in zip(*signatures))
    atomic_json(output / "summary.json", {
        "schema_version": 1, "backend_runs": variants, "rotated_variable_frame_rate": rotated_vfr,
        "identical_query_results": compared, "query_count": len(queries),
        "feature_identity": variants["software"]["features"] == variants["videotoolbox_av1"]["features"],
    })
    assert variants["videotoolbox_av1"]["index"]["decoders_used"].get("videotoolbox_av1", 0) >= 1
    assert compared == len(queries)
    print(f"{len(refs)} assets per lane; {compared}/{len(queries)} equivalent query results")


if __name__ == "__main__":
    main()
