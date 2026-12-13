"""Preserve query positions and track playback-rate changes."""

import unittest

from mfp.audio import AudioHit
from mfp.common import Settings
from mfp.media import Frame
from mfp.timeline import Hit, describe_mapping, find_tracks, time_mapping


class TimelineTests(unittest.TestCase):
    def test_splice_uses_original_queries_and_rate(self):
        frames = [Frame(i * 500, i * 500 + 500, None) for i in range(20)]
        hits = []
        for i, frame in enumerate(frames):
            pts = 2000 + frame.pts if i < 10 else 18000 + round(1.2 * (frame.pts - 5000))
            hits.append(Hit(i, i + 1, pts, pts + 500, 40, .99, 0, pdq_distance=0))
        settings = Settings()
        panako = AudioHit("panako", 1, 18000, 24000, 5000, 10000, 50, 1.2)
        tracks = find_tracks(hits, frames, settings, [panako])
        self.assertEqual(len(tracks), 2)
        maps = [time_mapping(t, frames, 10000, 30000, [panako], settings, False) for t in tracks]
        self.assertEqual([m["query_ms"] for m in maps], [[0, 5000], [5000, 10000]])
        self.assertEqual([m["source_ms"] for m in maps], [[2000, 7000], [18000, 24000]])
        self.assertEqual(maps[1]["source_per_query"], 1.2)
        self.assertEqual(describe_mapping(maps, 10000, 30000, False, 500)[:2],
                         ("partial", "overlapping_segments"))

    def test_sampled_full_span_stays_partial(self):
        maps = [{"query_ms": [0, 6000], "source_ms": [0, 6000]}]
        self.assertEqual(describe_mapping(maps, 6000, 6000, True, 500)[:2],
                         ("partial", "sampled_overlap"))


if __name__ == "__main__":
    unittest.main()
