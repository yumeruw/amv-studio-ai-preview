"""Run with the optional visual Python environment."""

from contextlib import closing, redirect_stdout
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "workers" / "visual"))
import cuts_worker
from amv_tools_shotdetect import H, W


class ShotScanTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("ffmpeg"), "requires FFmpeg")
    def test_hybrid_decode_preserves_color_and_luminance(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "red.mkv"
            subprocess.run([
                "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=30",
                "-frames:v", "1", "-c:v", "ffv1", str(source),
            ], check=True, timeout=15)
            with closing(cuts_worker.frames(str(source), "cpu", [], None, False)) as classical:
                expected_pts, expected_gray, _ = next(classical)
            with closing(cuts_worker.frames(str(source), "cpu", [], None, True)) as hybrid:
                pts, gray, rgb = next(hybrid)
            self.assertEqual(pts, expected_pts)
            self.assertTrue(cuts_worker.np.array_equal(gray, expected_gray))
            red, green, blue = rgb[0, 0].tolist()
            self.assertGreater(red, 240)
            self.assertLess(max(green, blue), 12)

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

    def test_nvdec_falls_back_only_before_the_first_frame(self):
        request = ["fixture", "nvdec", [], 0, 40_000, 24, True, "nv12"]
        network = object()
        events = []
        with patch.object(cuts_worker, "scan", side_effect=[cuts_worker.DecoderStartupError("unsupported"), None]) as scan:
            cuts_worker.scan_with_decode_fallback(request, network, lambda *event: events.append(event))
        self.assertEqual([call.args[1] for call in scan.call_args_list], ["nvdec", "cpu"])
        self.assertTrue(all(call.kwargs["network"] is network for call in scan.call_args_list))
        self.assertEqual(events, [("fallback", 0)])

        with patch.object(cuts_worker, "scan", side_effect=RuntimeError("broken midstream")) as scan:
            with self.assertRaisesRegex(RuntimeError, "broken midstream"):
                cuts_worker.scan_with_decode_fallback(request, network, lambda *event: None)
            self.assertEqual(scan.call_count, 1)


def iter_fixture(frames):
    yield from frames


if __name__ == "__main__":
    unittest.main()
