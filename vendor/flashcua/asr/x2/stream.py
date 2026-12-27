"""A stream of any length over the engine: feed samples as they come, text comes out, for good."""
import time
import numpy as np, torch
from engine import STEP


class Stream:
    """say(text, samples heard) is called the moment a piece is known. The context holds about 100 s, so it is started anew in a pause once it is long (after `long` positions), or wherever it is when full."""
    def __init__(self, E, tk, say, long=700, quiet=10, full=1960):
        self.E, self.tk, self.say, self.long, self.quiet, self.full = E, tk, say, long, quiet, full; self.buf = torch.zeros(STEP).pin_memory(); self.b = self.buf.numpy(); self.k = 0; self.heard = 0; self.any = False; self.took = []; self.resets = 0; self.begin()

    def begin(self, tail=None):
        self.E.reset(); self.ids, self.text, self.idle = [], "", 0
        if tail is not None: self.E.wav.copy_(tail)

    def piece(self, t):
        self.ids.append(t); z = self.tk.decode(self.ids, skip_special_tokens=True)
        if z.endswith("�") or not z.startswith(self.text) or z == self.text: return
        new = z[len(self.text):]
        if not self.text and self.any: new = " " + new.lstrip()
        self.text = z; self.any = True; self.say(new, self.heard)

    def feed(self, x):
        """float32 samples at 16 kHz, any number"""
        while len(x):
            n = min(STEP - self.k, len(x)); self.b[self.k: self.k + n] = x[:n]; self.k += n; self.heard += n; x = x[n:]
            if self.k < STEP: return
            self.k = 0; t = time.perf_counter(); w = self.E.step(self.buf, self.piece); self.took.append(time.perf_counter() - t); self.idle = 0 if w else self.idle + 1
            if self.E.at > self.long and self.idle >= self.quiet or self.E.at > self.full: self.begin(self.E.wav.clone()); self.resets += 1
