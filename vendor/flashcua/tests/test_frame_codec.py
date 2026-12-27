"""Check that apply_delta() undoes delta_frame()."""
import sys
import unittest
import zlib
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ril"))
from frame_codec import apply_delta, delta_frame

W, H = 128, 96


class DeltaTest(unittest.TestCase):
    def setUp(self):
        self.base = np.random.default_rng(1).integers(0, 256, (H, W, 3), np.uint8)

    def test_round_trip(self):
        nothing = self.base.copy()
        two_tiles = self.base.copy()
        two_tiles[33, 70] ^= 255
        two_tiles[95, 127] ^= 255
        noise = 255 - self.base
        flat = np.full_like(self.base, 7)
        for name, frame in dict(nothing=nothing, two_tiles=two_tiles, noise=noise, flat=flat).items():
            with self.subTest(name):
                _, payload, _ = delta_frame(frame, self.base, "new", "base")
                self.assertEqual(apply_delta(payload, self.base.tobytes(), W, H), frame.tobytes())

    def test_payload_that_does_not_fit(self):
        base = self.base.tobytes()
        flat = np.full_like(self.base, 7)
        _, payload, _ = delta_frame(flat, self.base, "new", "base")
        damaged = {
            "empty": b"",
            "header only": payload[:4],
            "cut off in the tile map": payload[:13],
            "cut off in the pixels": payload[:-9],
            "another format": b"XXXX" + payload[4:],
        }
        for name, bad in damaged.items():
            with self.subTest(name), self.assertRaises((ValueError, zlib.error)):
                apply_delta(bad, base, W, H)
        with self.assertRaises(ValueError):
            apply_delta(payload, base[:-3], W, H)


if __name__ == "__main__":
    unittest.main()
