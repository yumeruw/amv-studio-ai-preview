"""Feed timestamped FFmpeg samples to AMV Tools Search+."""

import json
import sys
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from amv_tools_analysis import FrameStatsAccumulator, aggregate_scene


def samples(origin):
    with open("samples.pgm", "rb") as images, open("timestamps.txt", encoding="ascii") as stamps:
        for line in stamps:
            if not line.startswith("frame:"):
                continue
            pts = int(line.split("pts:", 1)[1].split()[0]) - origin
            if images.readline(16) != b"P5\n":
                raise ValueError("Invalid grayscale sample")
            width, height = map(int, images.readline(32).split())
            if not (1 <= width <= 160 and 1 <= height <= 90) or images.readline(16) != b"255\n":
                raise ValueError("Invalid sample dimensions")
            pixels = images.read(width * height)
            if len(pixels) != width * height:
                raise ValueError("Truncated grayscale sample")
            yield pts, np.frombuffer(pixels, dtype=np.uint8).reshape(height, width)
        if images.read(1):
            raise ValueError("Missing timestamp")


def summarize(acc, duration_us, contrast_sum):
    if not acc.times:
        return None
    # Each accumulator already contains only samples in this half-open interval.
    metrics = aggregate_scene(acc, 0, max(1, (duration_us + 999) // 1000))
    return {
        "intensity": round(metrics.intensity, 4) if len(acc.times) >= 2 else None,
        "activity": round(metrics.activity, 4) if any(acc.p_valid) else None,
        "motion_type": metrics.motion_type if any(acc.p_valid) else None,
        "motion_magnitude": round(metrics.motion_magnitude, 4) if any(acc.p_valid) else None,
        "brightness": round(metrics.brightness, 4),
        "contrast": round(contrast_sum / len(acc.times), 4),
        "flash_count": metrics.flash_count if len(acc.times) >= 2 else None,
    }


def analyze(origin, scenes):
    frames = iter(samples(origin))
    sample = next(frames, None)
    for start, end in scenes:
        acc = FrameStatsAccumulator()
        contrast_sum = 0.0
        while sample is not None and sample[0] < end:
            pts, gray = sample
            if pts >= start:
                acc.add((pts - start) // 1000, gray)
                contrast_sum += float(gray.std()) / 255.0
            sample = next(frames, None)
        yield summarize(acc, end - start, contrast_sum)
    # Validate the frame/timestamp pairing even beyond the last scene.
    for _ in frames:
        pass


def prepare_runtime():
    if cv2.__version__ != "4.11.0" or np.__version__ != "2.2.6":
        raise RuntimeError("This worker requires OpenCV 4.11.0 and NumPy 2.2.6")
    cv2.setNumThreads(1)


if __name__ == "__main__":
    prepare_runtime()
    with open("scenes.json", encoding="utf-8") as f:
        origin, scenes = json.load(f)
    print(json.dumps(list(analyze(origin, scenes)), allow_nan=False, separators=(",", ":")))
