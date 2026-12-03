import sys
import unittest
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "workers" / "visual"))
from wd_tagger import Tagger, content_layout, fingerprint, has_credit_overlay, preprocess


class WdTaggerTests(unittest.TestCase):
    def test_white_letterbox_bgr_and_rgb_range(self):
        image = Image.new("RGB", (192, 108), (10, 40, 200))
        value = preprocess(image, 448)
        self.assertEqual(value.shape, (448, 448, 3))
        self.assertEqual(value.dtype, np.float32)
        np.testing.assert_array_equal(value[224, 224], [200, 40, 10])
        np.testing.assert_array_equal(value[0, 0], [255, 255, 255])

    def test_text_cards_and_credits_leave_subtitles_and_dark_scenes_available(self):
        self.assertEqual(content_layout(Image.new("RGB", (480, 270), (8, 8, 8))), "black")
        for background, ink in [("#090909", "white"), ("#fff7dd", "#202020")]:
            image = Image.new("RGB", (480, 270), background)
            font = ImageFont.load_default(size=25)
            ImageDraw.Draw(image).text((90, 239), "Just one line of subtitles", font=font, fill=ink)
            self.assertIsNone(content_layout(image))
            draw = ImageDraw.Draw(image)
            draw.text((105, 107), "Chapter twelve", font=font, fill=ink)
            self.assertEqual(content_layout(image), "text_card")
            draw.text((96, 155), "Production team", font=font, fill=ink)
            self.assertEqual(content_layout(image), "credits")
        night = Image.new("RGB", (480, 270), (11, 12, 14))
        ImageDraw.Draw(night).ellipse((158, 95, 250, 190), fill=(31, 24, 19))
        self.assertIsNone(content_layout(night))

    def test_scores_retain_frame_support_and_artifacts_require_consensus(self):
        tagger = Tagger.__new__(Tagger)
        tagger.labels = [("guts_(berserk)", 4), ("fighting", 0), ("general", 9)]
        tagger.thresholds = np.asarray([0.85, 0.35, 0.0])
        tagger.card_tags = {}
        scores = np.asarray([[0.89, 0.12, 0.98], [0.93, 0.72, 0.80], [0.7, 0.36, 0.88]])
        result = tagger.summarize(scores, ["black", None, None])
        self.assertIsNone(result["artifact"])
        self.assertEqual(result["tags"][0], {"name": "guts_(berserk)", "category": 4, "score": 0.93, "frames": 2})
        self.assertEqual(tagger.summarize(scores, ["credits", None, "credits"])["artifact"], "credits")
        self.assertEqual(tagger.summarize(scores, ["black"] * 3)["artifact"], "black")

    def test_perceptual_fingerprint_survives_a_small_resize(self):
        image = Image.new("RGB", (192, 108), "black")
        ImageDraw.Draw(image).ellipse((76, 19, 148, 87), fill="#a2ccee")
        first = int(fingerprint(image), 16)
        second = int(fingerprint(image.resize((240, 135), Image.Resampling.BICUBIC)), 16)
        self.assertLessEqual((first ^ second).bit_count(), 6)

    def test_credit_overlay_requires_multiple_lines_above_the_subtitle_region(self):
        luminance = np.repeat(np.linspace(55, 140, 480), 270).reshape(480, 270).T
        image = Image.fromarray(luminance.astype(np.uint8)).convert("RGB")
        draw = ImageDraw.Draw(image)
        font = ImageFont.load_default(size=20)
        draw.text((130, 239), "One line of subtitles", font=font, fill="white")
        self.assertFalse(has_credit_overlay(image))
        draw.text((120, 74), "Animation director", font=font, fill="white")
        draw.text((120, 132), "Production assistant", font=font, fill="white")
        self.assertTrue(has_credit_overlay(image))


if __name__ == "__main__":
    unittest.main()
