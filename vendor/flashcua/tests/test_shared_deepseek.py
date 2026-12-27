"""Native DeepSeek sessions using the shared Live scheduler."""
import asyncio
import json
import re
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "live"))
from deepseek import compact_dsml as compact, live_session as session
import wire
from backends import Delta
from test_live import Frames, Link, Tokenizer
from test_live_compact import CLICK, KEY, SHOT, TYPE, dotted_screen


class NativeTokenizer(Tokenizer):
    special = {x: i + 1000 for i, x in enumerate((
        compact.EOS, compact.IMAGE, compact.USER, compact.ASSISTANT, "<think>", "</think>"))}
    pattern = re.compile("(" + "|".join(map(re.escape, special)) + ")")

    def convert_tokens_to_ids(self, text):
        return self.special[text]

    def encode(self, text, add_special_tokens=False):
        return [v for x in self.pattern.split(text) for v in (
            [self.special[x]] if x in self.special else list(x.encode()))]

    def apply_chat_template(self, messages, tools=None, **kw):
        assert kw["reasoning_effort"] == "low"
        prefix = [10, 11, 12] if tools else []
        return prefix + [self.special[compact.USER]] + list(messages[-1]["content"].encode()) + [
            self.special[compact.ASSISTANT], self.special["<think>"]]


class DSFrames(Frames):
    def __init__(self):
        super().__init__("deepseek")
        self.engine.renderer.get_tokenizer = NativeTokenizer
        self.engine.model_config = SimpleNamespace(model="/models/hf/deepseek-ai__DeepSeek-V4.1-Flash-1214")

    def template(self, w, h):
        length = 12 if w == 64 else 2
        return None, [NativeTokenizer.special[compact.IMAGE]] * length, SimpleNamespace(length=length)


def screen(i, t=None, acted=None):
    data = bytearray(64 * 32 * 3)
    return session.Frame(i, 1000 + 200 * i if t is None else t, 64, 32,
                         i if acted is None else acted, str(i), {}, 200 * i, raw=data)


def make(**opts):
    frames = DSFrames()
    with patch.object(session.Session, "_receive", lambda _: None):
        s = session.Session(frames.engine, Link(), frames, dict(
            dump=False, compact=True, sizes=[[64, 32]], small=[32, 16], **opts))
    s.requests, s.pieces = [], [SHOT]

    async def generate(ids, at, max_tokens):
        s.requests.append((list(ids), [(o, f.ident) for o, f in at], max_tokens))
        deltas = ["example hidden text</think>", *s.pieces]
        for i, text in enumerate(deltas):
            yield Delta(text, s.ctx.enc(text), i == len(deltas)-1, num_cached_tokens=0)

    s._request = generate
    return s


def down(s):
    return [wire.parse_tokens(data)[-1] for k, data in s.link.messages if k == wire.TOKENS]


class StreamTest(unittest.TestCase):
    def test_text_prefix_every_split(self):
        value = 'A<&β<ba> "»«key!enter»\\\n👩🏽‍🚀'
        raw = TYPE.replace("San Francisco", value)
        out = compact.Output((64, 32))
        prefixes = [out.feed(raw[:i], i == len(raw)) for i in range(1, len(raw)+1)]
        self.assertEqual(prefixes[-1], '«type!' + json.dumps(value, ensure_ascii=False) + '»')
        self.assertTrue(all(b.startswith(a) for a, b in zip(prefixes, prefixes[1:])))
        self.assertGreater(len(set(prefixes)), 5)

    def test_only_a_complete_valid_invocation_can_click(self):
        out = compact.Output((64, 32))
        for i in range(CLICK.index(compact.INVOKE_END) + len(compact.INVOKE_END)):
            self.assertEqual(out.feed(CLICK[:i], False), "")
        self.assertEqual(out.feed(CLICK.split(compact.END)[0], False), "«click!57,26»")
        for size, raw in [(None, CLICK), ((64, 32), CLICK.replace("[57, 26]", "57,26")),
                          ((64, 32), CLICK.replace("[57, 26]", "[64,26]"))]:
            out = compact.Output(size)
            self.assertEqual(out.feed(raw, True), "«noop!»")
            self.assertEqual(out.name, "invalid")

    def test_corrupt_type_tail_never_duplicates_input(self):
        out = compact.Output((64, 32))
        prefix = TYPE.split("Francisco")[0]
        self.assertEqual(out.feed(prefix, False), '«type!"San ')
        self.assertEqual(out.feed(prefix, True), '«type!"San "»')
        self.assertEqual(out.name, "partial_type")

    def test_oversize_answer_cannot_break_the_mac_packet(self):
        out = compact.Output((64, 32))
        self.assertEqual(out.feed("🙂" * 16384, True), "«noop!»")
        self.assertEqual(out.name, "invalid")
        self.assertIn("shorter", out.error)

    def test_mask_is_private_and_unchanged_frames_keep_it(self):
        image = dotted_screen()
        raw = bytearray(image.tobytes())
        model, masked = compact.model_pixels(raw, *image.size)
        self.assertTrue(masked)
        self.assertNotEqual(raw, model)
        self.assertEqual(raw, image.tobytes())


class SharedTest(unittest.IsolatedAsyncioTestCase):
    async def test_point_draws_without_resetting_input_clock(self):
        s = make()
        s.pieces = [CLICK.replace("left_click", "point")]
        await s.turn(screen(1))
        self.assertEqual(down(s)[-1][3], "«point!57,26»")
        self.assertEqual(s.need, 0)
        self.assertTrue(s.fresh(screen(2)))

    async def test_held_keys_across_screenshots(self):
        s = make()
        def key(name, value):
            return KEY.replace("press_key", name).replace("enter", value)
        for n, action in enumerate([
            key("key_down", "w+d"), SHOT.replace("screenshot", "wait"),
            key("key_up", "w"), key("key_up", "all"), key("key_down", "left"),
        ], 1):
            s.pieces = [action]
            await s.turn(screen(n))
            s._ctrl(0, wire.ctrl(did=n, done=1000 + n * 200))
        self.assertEqual([x[3] for x in down(s)], [
            "«keydown!w,d»", "«noop!»", "«keyup!w»", "«keyup!»", "«keydown!left»"])
        stamps = [t["stamp"] for t in s.log if "stamp" in t]
        self.assertIn("Held down: w, d.", stamps[2])
        self.assertIn("Held down: d.", stamps[3])
        self.assertNotIn("Held down", stamps[4])
        s._ctrl(0, wire.ctrl(stop=True))
        self.assertEqual(s.pressed, [])

    async def test_log_preserves_emitted_text_and_identifies_model(self):
        s = make()
        emitted = CLICK.split(compact.END)[0].rstrip()
        s.pieces = [emitted, "\n" + compact.END]
        await s.turn(screen(1))
        row = s.log[-1]
        self.assertEqual((row["format"], row["model"], row["reasoning"]),
                         ("compact", "DeepSeek-V4.1-Flash-1214", "low"))
        self.assertEqual(row["raw"], emitted)
        self.assertEqual(row["text"], "«click!57,26»")
        self.assertNotIn("example hidden text", repr(row))
        closed = s.ctx.enc(compact.END) + [s.ctx.end]
        self.assertEqual(s.ctx.turns[0].reply[-len(closed):], closed)

    async def test_compact_reasoning_only_in_saved_turn(self):
        s = make()
        s.o["dump"] = True
        s.pieces = [CLICK]
        with patch.object(s, "_dump", return_value={}):
            await s.turn(screen(1))
            await asyncio.gather(*s.dumping)
        row = s.log[-1]
        self.assertEqual(row["thought"], "example hidden text")
        self.assertEqual(row["raw"], CLICK)
        self.assertEqual(row["text"], "«click!57,26»")
        self.assertTrue(all(b"example hidden text" not in data for _, data in s.link.messages))

    async def test_pixel_units_clock_and_wait(self):
        s = make()
        self.assertEqual((s.units, s.shots, s.settle, s.keep, s.full_keep),
                         ((63, 31), 0, 100, (120, 240), 16))
        self.assertEqual(json.loads(s.link.messages[0][1])["after_input_ms"], 100)
        s._ctrl(0, wire.ctrl(utc_base_ms=1735689600000))
        s._say(1, 2, "Please work")
        await s.turn(None)
        self.assertEqual(s.log[-1]["tool"], "screenshot")
        self.assertEqual(s.log[-1]["stamp"], "")
        s.pieces = [CLICK]
        await s.turn(screen(1))
        self.assertEqual(s.need, 2)
        self.assertFalse(s.fresh(screen(2, t=9999)))
        s._ctrl(1, wire.ctrl(did=2, done=1200))
        self.assertFalse(s.fresh(screen(2, t=1300, acted=1)))
        self.assertFalse(s.fresh(screen(2, t=1299.99)))
        self.assertTrue(s.fresh(screen(2, t=1300)))
        s.pieces = [SHOT.replace("screenshot", "wait")]
        await s.turn(screen(2, t=1300))
        self.assertEqual(s.need, 2)
        self.assertEqual(s.log[-1]["since_input_ms"], 100)
        text = bytes(i for i in s.requests[-1][0] if i < 256).decode()
        self.assertIn("Captured at 2025-01-01 00:00:01.200 UTC", text)
        self.assertIn("Captured at 2025-01-01 00:00:01.300 UTC\nObserved 0.10 s", text)
        self.assertNotIn("example hidden text", repr(s.log))
        s.pieces = [KEY]
        await s.turn(screen(3, t=1600))
        self.assertEqual(s.log[-1]["since_input_ms"], 400)
        self.assertEqual(s.log[-1]["text"], "«key!enter»")
        self.assertEqual(s.need, 4)

    async def test_stream_packets_and_interrupt(self):
        s = make()
        s.pieces = [TYPE[:TYPE.index("Francisco")], TYPE[TYPE.index("Francisco"):]]
        await s.turn(screen(2))
        self.assertEqual(len(down(s)), 2)
        self.assertFalse(down(s)[0][2])
        self.assertTrue(down(s)[1][2])
        self.assertEqual(down(s)[0][0], down(s)[1][0])
        s._ctrl(4, wire.ctrl(stop=True))
        self.assertEqual(s.need, 0)
        self.assertTrue(s.resting)
        self.assertEqual(s.acts[-1][-1], "«noop!»")
        s._say(1, 2, "Continue")
        s.pieces = [SHOT]
        await s.turn(None)
        self.assertEqual(len(s.ctx.turns), 2)
        self.assertEqual(s.ctx.turns[1].say, "Continue")
        self.assertNotIn(b"San Francisco", [d for k, d in s.link.messages if k == wire.TOKENS][-1])

    async def test_long_wait_and_fresh_user_frame(self):
        s = make()
        s._say(0, 2000, "Go")
        await s.turn(None)
        self.assertFalse(s.fresh(screen(1, t=1999)))
        self.assertTrue(s.fresh(screen(1, t=2000)))
        s.pieces = [CLICK]
        await s.turn(screen(1, t=2000))
        s._ctrl(1, wire.ctrl(did=2, done=2300))
        s.pieces = [SHOT.replace("screenshot", "wait")]
        for n in range(2, 23):
            frame = screen(n, t=2300 + 105 * (n - 1))
            self.assertTrue(s.fresh(frame))
            await s.turn(frame)
            self.assertEqual(s.log[-1]["since_input_ms"], 105 * (n - 1))
            s._ctrl(0, wire.ctrl(did=n + 1, done=frame.t + 37))
        self.assertEqual(s.need, 2)
        for n in range(24, 1024):
            s._ctrl(0, wire.ctrl(did=n, done=2300 + n * 105))
        self.assertEqual(s.done_at[2], 2300)
        self.assertEqual(len(s.done_at), 1000)
        self.assertTrue(s.fresh(screen(1024, t=2300 + 1024 * 105)))

    async def test_ahead_and_history_after_240_images(self):
        s = make()
        s._say(1, 2, "Work")
        await s.turn(None)
        s.pieces, s.gaps = [CLICK], [100, 100, 100]
        for i in range(1, 242):
            await s.turn(screen(i))
            step = s.log[-1]
            s._ctrl(0, wire.ctrl(did=s.n, done=1000 + i * 200))
            self.assertEqual(s.ctx.length(), len(s.ctx.prompt(len(s.ctx.turns), s.ctx.cut, tail=False)[0]))
            await s.shrink_ahead()
            await s.prepare()
            if i == 16:
                before, pictures, budget = s.requests[-1]
                self.assertEqual(budget, 1)
                self.assertTrue(all(name.endswith("-s") for _, name in pictures))
            if i == 17:
                self.assertEqual(s.requests[-1][0][:len(before)], before)
                self.assertEqual(step["full_images"], 1)
            if i == 65:
                self.assertEqual(step["images"], 65)
        self.assertEqual(s.ctx.turns[0].say, "Work")
        self.assertEqual(s.ctx.cut, 121)
        self.assertEqual(s.ctx.shown(s.ctx.cut), 121)
        self.assertTrue(any("prepared" in step for step in s.log))
        self.assertEqual(s.n, 242)
        self.assertIsNone(s.ctx.turns[16].small)
        self.assertIsNone(s.ctx.turns[240].frame.raw)

    async def test_stop_mid_decode(self):
        s = make()
        async def generate(ids, at, max_tokens):
            s._ctrl(3, wire.ctrl(stop=True))
            yield Delta("</think>" + CLICK, [111], True, num_cached_tokens=0)
        s._request = generate
        await s.turn(screen(1))
        self.assertFalse(down(s))
        self.assertTrue(s.resting)

    async def test_redaction(self):
        s = make()
        t = NativeTokenizer()
        ids = t.encode("abc" + compact.ASSISTANT + "<think>private</think>public" +
                       compact.EOS + compact.ASSISTANT + "<think>more private")
        visible = s.ctx.native.public_ids(ids)
        self.assertEqual(bytes(x for x in visible if x < 256), b"abcpublic")
