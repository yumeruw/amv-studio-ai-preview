"""Run with the optional visual Python environment."""

from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "workers" / "visual"))
import cuts_worker
from amv_tools_shotdetect import H, W


class ShotScanTest(unittest.TestCase):
    def test_flash_and_non_uniform_timestamps(self):
        # A one-frame flash returns to the same dark scene. The hard cut at
        # frame 25 stays white. PTS have an offset and a non-uniform cadence.
        levels = [24] * 12 + [240] + [24] * 12 + [240] * 10
        origin = 4_000_000
        timestamps = [origin + i * 40_000 + (i // 3) * 5_000 for i in range(len(levels))]
        frames = [
            (pts, cuts_worker.np.full((H, W), level, dtype="uint8"), None)
            for pts, level in zip(timestamps, levels)
        ]
        end = timestamps[-1] - origin + 80_000
        output = io.StringIO()
        with patch.object(cuts_worker, "frames", return_value=iter_fixture(frames)), redirect_stdout(output):
            cuts_worker.scan("fixture", "cpu", [], origin, end, 40, True, "nv12")
        events = [json.loads(line) for line in output.getvalue().splitlines()]
        scenes = [event for event in events if event[0] == "scene"]
        cut = timestamps[25] - origin
        self.assertEqual([scene[1:3] for scene in scenes], [[0, cut], [cut, end]])
        self.assertTrue(all(scene[3] is not None for scene in scenes))
        self.assertEqual(events[-1], ["timing", 0, timestamps[-1] - origin])


def iter_fixture(frames):
    yield from frames


if __name__ == "__main__":
    unittest.main()
