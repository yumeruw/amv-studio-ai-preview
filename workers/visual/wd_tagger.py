"""Local batched WD v3 inference and detection of black frames and text cards."""
# WD preprocessing adapted from AMV Tools backend/models/wd_tagger.py (700a7f0).
# Copyright (c) 2025 Gabriele Peris; Copyright (c) 2026 Mark-Shun/Sonicfreak1111.
# MIT. See docs/AMV_TOOLS_LICENSE.txt.
import csv
import json
import os
import sys
import time
from pathlib import Path

MODULE_STARTED = time.perf_counter()
PROFILE = "AMV_ANALYSIS_PROFILE" in os.environ

import cv2
import numpy as np
import onnxruntime as ort
from PIL import Image


THRESHOLDS = {0: 0.35, 4: 0.85, 9: 0.0}


def inference_threads(cpu_count, cuda):
    # Keep the GPU path light. On larger CPU-only machines leave room for
    # the editor and frame decoding without increasing the image batch size.
    available = max(1, cpu_count or 1)
    # The EVA02 CPU worker benefits from 16 threads on 20-thread machines.
    # Retain at least four logical CPUs for playback on this larger tier.
    if not cuda and available >= 20:
        return 16
    limit = 4 if cuda else max(4, available * 3 // 5)
    return min(available, limit)


def preprocess(image, side):
    ratio = side / max(image.size)
    size = tuple(max(1, round(dimension * ratio)) for dimension in image.size)
    background = Image.new("RGB", (side, side), (255, 255, 255))
    background.paste(image.resize(size, Image.Resampling.BICUBIC),
                     tuple((side - dimension) // 2 for dimension in size))
    return np.asarray(background)[:, :, ::-1].astype(np.float32)


def fingerprint(image):
    gray = image.convert("L").resize((32, 32), Image.Resampling.LANCZOS)
    coefficients = cv2.dct(np.asarray(gray, dtype=np.float32))[:8, :8].flatten()[1:]
    bits = coefficients > np.median(coefficients)
    return f"{int.from_bytes(np.packbits(bits).tobytes(), 'big'):016x}"


def text_rows(mask):
    height, width = mask.shape
    _, _, stats, _ = cv2.connectedComponentsWithStats(mask, connectivity=8)
    centers = []
    for _, y, w, h, area in stats[1:]:
        if (height * 0.02 <= h <= height * 0.24 and width * 0.003 <= w <= width * 0.14
                and 0.08 <= area / (w * h) <= 0.96 and 0.06 <= (y + h / 2) / height <= 0.78):
            centers.append((y + h / 2, h))
    rows = []
    for center, height in sorted(centers):
        if not rows or center - rows[-1][0] > max(2, height * 0.35):
            rows.append([center, 1])
        else:
            rows[-1][1] += 1
    return rows


def has_credit_overlay(image):
    gray = cv2.cvtColor(np.asarray(image), cv2.COLOR_RGB2GRAY)
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (13, 7))
    for operation in (cv2.MORPH_TOPHAT, cv2.MORPH_BLACKHAT):
        contrast = cv2.morphologyEx(gray, operation, kernel)
        if sum(count >= 5 for _, count in text_rows((contrast >= 65).astype(np.uint8))) >= 2:
            return True
    return False


def solid_panel(rgb, mask):
    """A filled box alone is not evidence for a title, even if WD predicts text."""
    x, y, width, height = cv2.boundingRect(mask)
    if min(width, height) < 10 or cv2.countNonZero(mask) < width * height * 0.94:
        return False
    # Ignore ringing at compressed edges. A title printed on the panel still
    # has contrasting pixels inside it, even when the letters are joined.
    inner = rgb[y + 4:y + height - 4, x + 4:x + width - 4]
    return np.ptp(inner, axis=(0, 1)).max() < 45


def content_layout(image):
    """Require a dominant background and aligned glyph-sized components away from subtitles."""
    rgb = np.asarray(image)
    if np.mean(rgb.max(axis=2) <= 14) >= 0.99:
        return "black"
    width, height = image.size
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    active = np.flatnonzero(np.mean(gray > 18, axis=1) > 0.02)
    if len(active) and active[-1] - active[0] >= height * 0.67:
        rgb = rgb[active[0]:active[-1] + 1]
        gray = gray[active[0]:active[-1] + 1]
    height, width = gray.shape
    if min(height, width) < 80:
        return None
    background = np.median(rgb[::4, ::4], axis=(0, 1))
    distance = np.max(np.abs(rgb - background), axis=2)
    flat = np.mean(distance < 25)
    if flat < 0.52:
        return None
    mask = (distance >= 40).astype(np.uint8)
    middle = mask[round(height * 0.10):round(height * 0.78)]
    columns = np.flatnonzero(middle.any(axis=0))
    # Large logos and joined glyphs can be a single component. Use the
    # central foreground as corroboration for WD, with the subtitle area omitted.
    card_candidate = len(columns) >= width * 0.12 and middle.mean() >= 0.012
    if card_candidate and solid_panel(rgb, mask):
        return None
    if flat < 0.72:
        return "card_candidate" if card_candidate else None
    rows = text_rows(mask)
    lines = sum(count >= 5 for _, count in rows)
    if lines >= 2:
        return "credits"
    if any(count >= 6 and height * 0.20 <= y <= height * 0.72 for y, count in rows):
        return "text_card"
    return "card_candidate" if card_candidate else None


class Tagger:
    def __init__(self, model_dir, cuda_dirs):
        options = ort.SessionOptions()
        cuda = bool(cuda_dirs) and "CUDAExecutionProvider" in ort.get_available_providers()
        options.intra_op_num_threads = inference_threads(os.cpu_count(), cuda)
        options.inter_op_num_threads = 1
        providers = ["CPUExecutionProvider"]
        if cuda:
            if sys.platform == "win32":
                self.dll_dirs = [os.add_dll_directory(path) for path in cuda_dirs]
                for path in cuda_dirs:
                    ort.preload_dlls(cuda=True, cudnn=True, msvc=True, directory=path)
            providers.insert(0, ("CUDAExecutionProvider", {
                "arena_extend_strategy": "kSameAsRequested",
                "cudnn_conv_algo_search": "HEURISTIC",
            }))
        self.session = ort.InferenceSession(str(model_dir / "model.onnx"), sess_options=options, providers=providers)
        self.cuda = self.session.get_providers()[0] == "CUDAExecutionProvider"
        self.input = self.session.get_inputs()[0]
        _, height, width, channels = self.input.shape
        if not isinstance(height, int) or height != width or channels != 3:
            raise ValueError("Unexpected WD input shape")
        self.side = height
        with (model_dir / "selected_tags.csv").open(newline="", encoding="utf-8") as file:
            self.labels = [(row["name"], int(row["category"])) for row in csv.DictReader(file)]
        if self.session.get_outputs()[0].shape[-1] != len(self.labels):
            raise ValueError("WD model and label catalog do not match")
        self.thresholds = np.asarray([THRESHOLDS.get(category, 2.0) for _, category in self.labels])
        self.card_tags = {name: index for index, (name, _) in enumerate(self.labels)
                          if name in {"text_focus", "no_humans", "text_background", "credits"}}

    def predict(self, images, timings=None):
        started = time.perf_counter() if timings is not None else 0
        inputs = np.stack([preprocess(image, self.side) for image in images])
        if timings is not None:
            now = time.perf_counter()
            timings[0] += now - started
            started = now
        scores = self.session.run(None, {self.input.name: inputs})[0]
        if timings is not None:
            timings[1] += time.perf_counter() - started
        if not np.isfinite(scores).all() or np.any((scores < 0) | (scores > 1)):
            raise ValueError("Invalid WD probabilities")
        return scores

    def analyze(self, scratch, groups, output):
        started = time.perf_counter() if PROFILE else 0
        timings = [0.0, 0.0] if PROFILE else None
        output.write(b"\x01" if self.cuda else b"\x00")
        output.flush()
        # Bound decoded memory and inference batches, including on the larger EVA02 model.
        for offset in range(0, len(groups), 8):
            group_images = []
            for names in groups[offset:offset + 8]:
                images = []
                for name in names:
                    with Image.open(Path(scratch) / name, formats=("JPEG",)) as image:
                        images.append(image.convert("RGB"))
                group_images.append(images)
            flat = [image for images in group_images for image in images]
            layouts = [content_layout(image) for image in flat]
            batch = 4 if self.cuda else 2
            predictions = iter(row for start in range(0, len(flat), batch)
                               for row in self.predict(flat[start:start + batch], timings))
            cursor = 0
            for images in group_images:
                count = len(images)
                rows = layouts[cursor:cursor + count]
                cursor += count
                scores = np.asarray([next(predictions) for _ in images])
                credit = self.card_tags.get("credits")
                if credit is not None:
                    for i, image in enumerate(images):
                        if rows[i] in {None, "card_candidate"} and scores[i, credit] >= 0.70 and has_credit_overlay(image):
                            rows[i] = "credits"
                result = self.summarize(scores, rows) if count else None
                if result is not None:
                    result["fingerprints"] = [fingerprint(image) for image in images]
                output.write(json.dumps(result, separators=(",", ":"), ensure_ascii=True).encode("ascii") + b"\n")
                output.flush()
        if timings is not None:
            other = time.perf_counter() - started - sum(timings)
            print(f"AMV_PROFILE WD Tagger · préparation des tenseurs {timings[0]:.3f} s "
                  f"· inférence avec transferts {timings[1]:.3f} s · lecture, tags et empreintes {other:.3f} s",
                  file=sys.stderr, flush=True)

    def summarize(self, scores, layouts):
        peaks = scores.max(axis=0)
        support = (scores >= self.thresholds).sum(axis=0)
        tags = []
        for category, limit in [(4, 8), (0, 32), (9, 4)]:
            indices = [index for index in np.flatnonzero(support) if self.labels[index][1] == category]
            indices.sort(key=lambda i: (-support[i], -peaks[i]))
            tags.extend({"name": self.labels[i][0], "category": category, "score": round(float(peaks[i]), 4),
                         "frames": int(support[i])} for i in indices[:limit])
        count = len(layouts)
        # A fade, flash or subtitle on one sample is insufficient to discard a shot.
        black = layouts.count("black")
        def confidence(row, tag):
            index = self.card_tags.get(tag)
            return row[index] if index is not None else 0

        text = sum(layout in {"text_card", "credits"}
                   or layout == "card_candidate" and (
                       confidence(row, "credits") >= 0.75
                       or (confidence(row, "text_focus") >= 0.62 and
                           (confidence(row, "no_humans") >= 0.65 or confidence(row, "text_background") >= 0.8)))
                   for row, layout in zip(scores, layouts))
        artifact = None
        if black == count:
            artifact = "black"
        elif text >= 2 and text > count / 2:
            credit_tag = any(tag["name"] in {"credits", "ending_credits", "opening_credits"}
                             and tag["frames"] >= 2 for tag in tags)
            artifact = "credits" if credit_tag or layouts.count("credits") >= 2 else "text_card"
        return {"samples": count, "artifact": artifact, "layout_revision": 1, "tags": tags}


def main():
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from analysis_protocol import serve
    model_dir, mode, *cuda_dirs = sys.argv[1:]
    started = time.perf_counter()
    tagger = Tagger(Path(model_dir), cuda_dirs)
    if PROFILE:
        print(f"AMV_PROFILE WD Tagger · imports {started - MODULE_STARTED:.3f} s "
              f"· chargement {time.perf_counter() - started:.3f} s · {'CUDA' if tagger.cuda else 'CPU'}",
              file=sys.stderr, flush=True)
    if mode == "--check":
        tagger.predict([Image.new("RGB", (160, 90))])
    else:
        serve(lambda request, output: tagger.analyze(*request, output))


if __name__ == "__main__":
    main()
