"""Run Olaf and Panako against reproducible synthetic excerpts and distortions."""

import argparse
from dataclasses import asdict
import os
from pathlib import Path
import subprocess
import sys
import wave

import numpy as np

MODULE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(MODULE))
from mfp.audio import Audio
from mfp.common import Settings, atomic_json, local_output


RATE = 16000


def render(destination, mode):
    rng = np.random.default_rng(12)
    duration = 28
    pcm = np.zeros(duration * RATE)
    if mode == "chirps":
        for time in np.arange(0, duration - 1, .09):
            offset = int(time * RATE)
            hz, sweep, seconds = rng.uniform(200, 4200), rng.uniform(-220, 220), rng.uniform(.15, .6)
            n = int(seconds * RATE)
            x = np.arange(n) / RATE
            pcm[offset:offset + n] += np.sin(2 * np.pi * (hz * x + sweep * x * x)) * np.hanning(n)
    else:
        for time in np.arange(.03, duration - 1, .14):
            n = int(rng.uniform(.22, .75) * RATE)
            offset = int(time * RATE)
            x = np.arange(n) / RATE
            hz = 110 * 2 ** (int(rng.integers(0, 42)) / 12)
            harmonic = sum(np.sin(2 * np.pi * hz * k * x) / k for k in range(1, 9))
            pcm[offset:offset + n] += harmonic * np.hanning(n)
    with wave.open(str(destination), "wb") as result:
        result.setparams((1, 2, RATE, 0, "NONE", "not compressed"))
        result.writeframes((pcm * 24000 / np.max(np.abs(pcm))).astype("<i2").tobytes())


def clip(src, target, filter_text=None):
    args = ["ffmpeg", "-nostdin", "-v", "error", "-ss", "5", "-i", src, "-t", "12"]
    if filter_text:
        args.extend(("-af", filter_text))
    subprocess.run([*args, target], check=True, capture_output=True)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    settings = Settings.load(args.config)
    output = local_output(args.output)
    output.mkdir(parents=True, mode=0o700)
    (output / "audio").mkdir()
    audio = Audio(output, settings)
    for ident, waveform in ((101, "chirps"), (102, "harmonics")):
        render(audio.asset_path(ident), waveform)
        for name in ("olaf", "panako"):
            assert audio.update(name, "store", ident) == "ready", name
    exact, speed = output / "exact.wav", output / "speed.wav"
    clip(audio.asset_path(101), exact)
    clip(audio.asset_path(101), speed, "atempo=1.06")
    hits = [r for r in audio.query("olaf", exact, 12000) if r.revision == 101]
    assert hits and abs(hits[0].source_start - hits[0].query_start - 5000) <= 40
    tempo = [r for r in audio.query("panako", speed, 12000) if r.revision == 101]
    assert tempo and 1.03 <= tempo[0].time_factor <= 1.09
    pitch = []
    for ident in (101, 102):
        for ratio in (.96, .98, 1.0125, 1.02, 1.04):
            path = output / f"pitch-{ident}-{ratio}.wav"
            clip(audio.asset_path(ident), path, f"asetrate={round(RATE * ratio)},aresample={RATE},atempo={1/ratio:.8f}")
            matches = [r for r in audio.query("panako", path, 12000) if r.revision == ident]
            pitch.append({"expected_query_pitch_ratio": ratio, "synthetic_id": ident,
                          "hits": [asdict(r) for r in matches]})
    audio.update("olaf", "delete", 101)
    audio.update("panako", "delete", 101)
    assert 101 not in {r.revision for r in audio.query("olaf", exact, 12000)}
    assert 101 not in {r.revision for r in audio.query("panako", speed, 12000)}
    value = {"schema_version": 1, "olaf": [asdict(r) for r in hits], "panako_tempo": [asdict(r) for r in tempo],
             "panako_pitch": pitch, "deletion_verified": True}
    atomic_json(output / "summary.json", value)
    print(f"Olaf offset and Panako tempo verified; pitch {sum(bool(x['hits']) for x in pitch)}/{len(pitch)}")


if __name__ == "__main__":
    main()
