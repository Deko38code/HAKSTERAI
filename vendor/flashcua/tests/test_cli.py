"""Linux client checks without a display, a server or model weights."""
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "live"))
import cli
import wire


class FrameTest(unittest.TestCase):
    def test_action_finishing_during_frame(self):
        # An action on frame 0 completes either while taking frame 1 or
        # while sending it. Only frame 2 can show the result in either case.
        for phase in ("capture", "send"):
            with self.subTest(phase=phase), tempfile.TemporaryDirectory() as tmp:
                sent = []
                pixels = np.zeros((32, 32, 3), dtype=np.uint8)

                def look():
                    taken = time.perf_counter()
                    if len(sent) == 1 and phase == "capture":
                        run.carried(1, time.perf_counter())
                    return pixels, taken

                def send(kind, data):
                    if kind != wire.FRAME:
                        return
                    sent.append(wire.parse_frame(data)[5])
                    if len(sent) == 1:
                        run.kick.set()
                    elif len(sent) == 2 and phase == "send":
                        run.carried(1, time.perf_counter())
                    elif len(sent) == 3:
                        run.finish("done")

                desk = SimpleNamespace(name="test", W=32, H=32, size=(32, 32),
                                       look=look, pointer=lambda: None, grab=lambda: None)
                run = cli.Run(SimpleNamespace(frames="none"), "test", Path(tmp), desk, None)
                run.link = SimpleNamespace(waiting=lambda: False, send=send, close=lambda: None)
                with patch.object(cli.time, "sleep"):
                    run.play(5)
                events = (Path(tmp) / "events.jsonl").read_text().splitlines()
                logged = [e["acted"] for e in map(json.loads, events) if e["kind"] == "frame"]
                self.assertEqual(sent, [0, 0, 1])
                self.assertEqual(logged, sent)
