"""Check cold audio retrieval, shared fingerprints and deletion with no retained PCM."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import wave

from check_audio import render
from mfp.catalog import Catalog
from mfp.common import Settings, atomic_json, local_output
from mfp.matcher import Matcher
from mfp.relations import export


def clip(path, audio, index):
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=256x144:r=10:d=12",
                    "-i", audio, "-t", "12", "-vf", f"hue=h={index * 33}+4*t",
                    "-c:v", "libx264", "-threads", "2", "-c:a", "aac", path], check=True)


def event(ident, path=None):
    return {"schema_version": 1, "media_id": ident, "op": "upsert", "path": path.name} if path else {
        "schema_version": 1, "media_id": ident, "op": "delete",
    }


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    settings = Settings.load(args.config)
    output = local_output(args.output)
    output.mkdir(mode=0o700, parents=True)
    media = output / "synthetic"
    media.mkdir()
    wave_path = media / "sound.wav"
    render(wave_path, "chirps")
    paths = [media / f"clip-{i}.mp4" for i in range(6)]
    for i, path in enumerate(paths):
        clip(path, wave_path, i)
    query = media / "query.wav"
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", paths[1], "-vn", "-ac", "1", "-ar", "16000", query], check=True)
    with wave.open(str(query)) as stream:
        assert stream.getnframes() >= 11 * 16000

    directory = output / "catalog"
    history = []
    with Catalog(directory, settings) as catalog:
        receipts, stats = catalog.apply(media, [event("A", paths[0]), event("ALIAS", paths[0]), event("B", paths[1])])
        assert stats["fingerprints_reused"] == 1 and all(r["status"] == "indexed" for r in receipts)
        assert catalog.asset("A")["revision"] == catalog.asset("ALIAS")["revision"]
        assert not list((directory / "audio").glob("*.wav"))
    with Catalog(directory, settings) as catalog:
        for number, path in enumerate(paths[2:], 2):
            if number == 2:
                catalog.apply(media, [event("ALIAS")])
                assert catalog.audio.panako_cache(catalog.asset("A")["revision"]).is_file()
            old = catalog.asset("A")["revision"]
            assert catalog.apply(media, [event("A", path)])[0][0]["status"] == "indexed"
            assert not catalog.audio.panako_cache(old).exists()
            assert not list((directory / "audio").glob("*.wav"))
            history.append(old)
        old = catalog.asset("A")["revision"]
        catalog.apply(media, [event("A")])
        assert not catalog.audio.panako_cache(old).exists()
        history.append(old)
    with Catalog(directory, settings) as catalog:
        matcher = Matcher(catalog)
        stages = {}
        for backend in ("olaf", "panako"):
            matches = matcher._audio(backend, [(query, 12000, 0)], stages)
            assert set(matches) == {"B"}, (backend, list(matches), stages)
            assert all(hit.revision not in history for hit in matches["B"])
        raw_olaf = {hit.revision for hit in catalog.audio.query("olaf", query, 12000)}
        raw_panako = {hit.revision for hit in catalog.audio.query("panako", query, 12000)}
        assert raw_olaf & set(history) and not (raw_panako & set(history))
        header, = list(export(catalog))
        assert header["olaf_retired_filtered"] == len(history) and header["status"] == "ready", header
        saved = {"retired": len(history), "olaf_raw_retired_hits": len(raw_olaf & set(history)),
                 "panako_raw_retired_hits": len(raw_panako & set(history)), "final_active_ids": ["B"],
                 "retained_wavs": len(list((directory / "audio").glob("*.wav"))), "stages": stages}
        # Populate a known pressure case in the real backend without re-decoding 60 video copies.
        for revision in range(100, 160):
            catalog.audio._run("olaf", "store", ["--with-ids", query, revision])
        with catalog.db:
            catalog.db.execute("UPDATE state SET value=? WHERE name='olaf_filtered_revisions'", (str(len(history) + 60),))
        assert len({h.revision for h in catalog.audio.query("olaf", query, 12000)}) >= 50
        pressured = matcher._audio("olaf", [(query, 12000, 0)], {})
        assert set(pressured) == {"B"}
        saved["additional_retired_pressure"] = 60
    (directory / "panako" / "db").rename(directory / "panako-db-before-repair")
    with Catalog(directory, settings) as catalog:
        _, repaired = catalog.apply(None, [])
        assert repaired["audio"]["panako"]["status"] == "ready", repaired
        current = Matcher(catalog)._audio("panako", [(query, 12000, 0)], {})
        assert set(current) == {"B"}
        saved["panako_cache_restore_without_wav"] = True
    atomic_json(output / "summary.json", saved)
    print(json.dumps(saved))


if __name__ == "__main__":
    main()
