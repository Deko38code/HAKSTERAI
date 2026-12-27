"""RGB screenshots for backends that take images directly."""

import sys
from pathlib import Path

# The standalone Inkling images ship frame_codec.py beside server.py.
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ril"))
from frame_codec import apply_delta


class RGBFrames:
    """Live accepts a delta only against the most recent frame."""

    raw = True
    buffer = bytearray

    def __init__(self, engine):
        self.engine = engine
        self.previous = b""

    def store(self, key, w, h, raw):
        self.previous = raw

    def delta(self, base, w, h, payload):
        return apply_delta(payload, self.previous, w, h)

    def item(self, w, h, raw):
        # The bytes stay on Frame.raw. There is no separate engine tensor.
        return ()
