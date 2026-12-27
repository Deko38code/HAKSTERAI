"""CPU regressions for session state, prompt construction and frame handling.

Run from the repository root with python -m unittest discover -s tests.
The renderer is a deterministic stand-in. No weights or network required.
"""
import asyncio
import hashlib
import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import torch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "live"))
import session
from backends import Delta, vllm
from models import deepseek
import wire


class Tokenizer:
    def encode(self, text, add_special_tokens=False):
        return list(text.encode())

    def convert_tokens_to_ids(self, text):
        return {"<|unused_200054|>": 1010, "<｜deepseek_image｜>": 1011}[text]

    def apply_chat_template(self, messages, **kwargs):
        return messages[0]["content"]


class Renderer:
    def get_tokenizer(self):
        return Tokenizer()


class Frames:
    def __init__(self, name="qwen4"):
        self.model = name
        self.raw = name in ("inkling", "deepseek")
        self.engine = SimpleNamespace(renderer=Renderer())
        self.stored = {}

    buffer = bytearray
    rgb = staticmethod(vllm.Frames.rgb)

    def tokens(self, w, h):
        return self.template(w, h)[1]

    @property
    def tokenizer(self):
        return self.engine.renderer.get_tokenizer()

    def store(self, key, w, h, data):
        self.stored[key] = bytes(data)

    def template(self, w, h):
        # Distinct placeholder lengths let the test distinguish the two
        # resolutions without allocating hundreds of frames.
        length = 4 if w > 448 else 1
        return None, [1000] * length, SimpleNamespace(length=length)

    def item(self, w, h, raw):
        return {"pixel_values": SimpleNamespace(data=torch.frombuffer(raw, dtype=torch.uint8))}


class Link:
    def __init__(self):
        self.messages = []

    def send(self, kind, payload):
        self.messages.append((kind, payload))

    @staticmethod
    def rtt():
        return 1.0


def make_session(name="qwen4", **options):
    frames = Frames(name)
    with patch.object(session.Session, "_receive", lambda _: None):
        s = vllm.Session(frames.engine, Link(), frames, {"dump": False, **options})
    s.requests = []
    s.response = "thinking</think>«click!511,413»"

    async def generate(ids, at, max_tokens):
        s.requests.append((list(ids), [(o, f.ident) for o, f in at], max_tokens))
        yield Delta(s.response, list(s.response.encode()), True, num_cached_tokens=0)

    s._request = generate
    return s


def frame(i, small=False):
    w, h = (448, 256) if small else (1280, 736)
    return session.Frame(i, 1000 + 100 * i, w, h, i, str(i) + ("-s" if small else ""), None, 100 * i)


def history(s, n):
    for i in range(n):
        s.ctx.turns.append(session.Turn(frame(i), "task" if i == 0 else "", [50 + i % 10], small=frame(i, True)))
    s.gaps = [90, 100, 110]


class LiveTest(unittest.IsolatedAsyncioTestCase):
    async def test_model_defaults(self):
        for name, units, small, shots, effort in [
            ("qwen4", (1279, 735), (448, 256), 0, "low"),
            ("glimmer", (999, 999), (448, 308), 0, "low"),
            ("inkling", (1279, 735), (480, 280), 0, "off"),
            ("deepseek", (999, 999), (714, 420), 1, "off"),
        ]:
            with self.subTest(name=name):
                s = make_session(name)
                self.assertEqual((s.ctx.format, s.units, s.small, s.shots, s.ctx.effort),
                                 (name, units, small, shots, effort))
                self.assertEqual(json.loads(s.link.messages[0][1])["units"], list(units))
        self.assertEqual(make_session("inkling", sizes=[[1600, 896]]).units, (1599, 895))

    async def test_waits_keep_the_last_input_time(self):
        for name in ("qwen4", "inkling", "glimmer", "deepseek"):
            with self.subTest(name=name):
                s = make_session(name)
                # First screenshot 350 ms after the click, then a wait every 100 ms.
                s.need, s.base = 1, (1, 1350)
                s._ctrl(0, wire.ctrl(did=1, done=1000))
                for n in range(2, 11):
                    s._ctrl(0, wire.ctrl(did=n, done=1350 + (n - 2) * 100))
                    f = frame(n)
                    f.t = 1350 + (n - 1) * 100
                    self.assertEqual(s.stamp(f), f"Taken {(f.t - 1000) / 1000:.2f} s after your last action.")

    async def test_completion_limit_keeps_the_timed_action(self):
        s = make_session()
        # A reply without a program advances need but leaves the timer on action 1.
        s.since, s.need = 1, 2
        s._ctrl(0, wire.ctrl(did=1, done=1010))
        s._ctrl(0, wire.ctrl(did=1, done=1000))
        for n in range(3, 1002):
            s._ctrl(0, wire.ctrl(did=n, done=n * 1000))
        self.assertEqual(len(s.done_at), 1000)
        s._ctrl(0, wire.ctrl(did=1002, done=1002000))
        self.assertEqual(len(s.done_at), 1000)
        self.assertEqual(s.done_at[1], 1010)
        self.assertNotIn(3, s.done_at)
        s.since, s.need = None, 1003
        s._ctrl(0, wire.ctrl(did=1003, done=1003000))
        self.assertNotIn(1, s.done_at)
        self.assertEqual(s.done_at[1003], 1003000)

    async def test_capture_time_in_screenshot_history(self):
        for name in ("qwen4", "inkling", "glimmer", "deepseek"):
            with self.subTest(name=name):
                s = make_session(name, effort="low", small=[], ahead=False)
                s.response = f"ok{s.ctx.mark}«click!511,413»"
                first = frame(1)
                self.assertEqual(s.stamp(first), "")
                s._ctrl(0, wire.ctrl(utc_base_ms=1735689598000))
                await s.turn(first)
                self.assertEqual(s.log[-1]["stamp"], "Captured at 2024-12-31 23:59:59.100 UTC")
                s._ctrl(0, wire.ctrl(did=1, done=1100))

                # A clock update changes UTC for new frames only. The elapsed
                # time still comes from the two monotonic timestamps.
                s._ctrl(0, wire.ctrl(clock=1735689599000, offset=500, rtt=10))
                await s.turn(frame(2))
                self.assertEqual(s.log[-1]["stamp"],
                                 "Captured at 2025-01-01 00:00:00.200 UTC\nTaken 0.10 s after your last action.")
                s.ctx.cut = 1
                ids, _, _ = s.ctx.prompt(2, s.ctx.cut, tail=False)
                self.assertEqual(s.ctx.length(), len(ids))
                text = bytes(i for i in ids if i < 256).decode()
                for turn in s.ctx.turns:
                    self.assertEqual(text.count(turn.stamp), 1)
                self.assertEqual(s.stamp(None), "")

        s = make_session(timing=False)
        s._ctrl(0, wire.ctrl(utc_base_ms=1735689598000))
        self.assertEqual(s.stamp(frame(1)), "")

    async def test_answer_without_program_keeps_elapsed_time(self):
        # An answer can be cut off while thinking, or be only a sentence.
        # Neither carries anything out, so the time since the click goes on.
        def arrive(s, n, t, acted):
            f = frame(n)
            f.t, f.acted = t, acted
            s._frame(f, None)
            return f

        async def answer(s, text, f):
            s.response = text
            await s.turn(f)

        for name in ("qwen4", "inkling", "glimmer", "deepseek"):
            with self.subTest(name=name):
                s = make_session(name, effort="low", ahead=False, shrink_ahead=False, small=[])
                s.busy = True  # These frames carry no pixels to encode.
                click = f"thinking{s.ctx.mark}«click!511,413»"
                cut, sentence = "thinking", f"thinking{s.ctx.mark}The page is loading."

                # Before any action there is no time to report, only the reminder.
                s._say(0, 0, "click")
                await answer(s, cut, arrive(s, 0, 500, 0))
                f = arrive(s, 1, 700, 1)
                self.assertEqual(s.stamp(f), session.NOTHING.strip())

                await answer(s, click, f)
                s._ctrl(0, wire.ctrl(did=2, got=1090, done=1100))
                f = arrive(s, 2, 1200, 2)
                self.assertEqual(s.stamp(f), "Taken 0.10 s after your last action.")

                for n, text, t, age in [(3, cut, 3300, "2.20"), (4, sentence, 5400, "4.30")]:
                    await answer(s, text, f)
                    # The next turn still waits for a frame that acknowledges this answer.
                    self.assertEqual(s.need, n)
                    self.assertFalse(s.fresh(arrive(s, 2 * n, t - 50, n - 1)))
                    f = arrive(s, 2 * n + 1, t, n)
                    self.assertTrue(s.fresh(f))
                    self.assertEqual(s.stamp(f), f"Taken {age} s after your last action.{session.NOTHING}")

                # Without a receipt the first capture after the click counts.
                del s.done_at[2]
                self.assertEqual(s.stamp(f), f"Taken 4.25 s after your last action.{session.NOTHING}")

                # The next action restarts the time and clears the reminder.
                await answer(s, click, f)
                s._ctrl(0, wire.ctrl(did=5, got=5490, done=5500))
                self.assertEqual(s.stamp(arrive(s, 20, 5600, 5)), "Taken 0.10 s after your last action.")

    async def test_compact_requires_deepseek(self):
        for name in ("qwen4", "inkling", "glimmer", "deepseek"):
            frames = Frames(name)
            with self.subTest(name=name), patch.object(vllm, "Frames", return_value=frames):
                cls, _ = vllm.bind(frames.engine, {"compact": name != "deepseek"})
                self.assertIs(cls, vllm.Session)

    async def test_qwen_reference_prompt(self):
        # Computed from the exact system text at 9c58fd2, before Inkling and DeepSeek.
        s = make_session()
        self.assertEqual(hashlib.sha256(bytes(s.ctx.head)).hexdigest(), "259d992307d42ccf13f7b95d88b88d72a2e0ac0cd16bb7d865de01d8fe2e7153")
        self.assertEqual(s.sample, {"temperature": 1.0, "top_p": 0.95, "top_k": 20})
        self.assertEqual((s.full_keep, s.keep, s.full), (16, (120, 240), 115000))
        self.assertEqual(bytes(s.ctx.head).count(b"at least 1 s"), 1)
        self.assertNotIn(b"proves nothing", bytes(s.ctx.head))
        self.assertIn(b"proves nothing", bytes(make_session("inkling").ctx.head))

    async def test_qwen_special_think_marker(self):
        # Exercise _request without a vLLM install. A tokenizer can give the
        # same ID to </think> but omit it when decoding with skip_special_tokens.
        modules = {
            "vllm.inputs.engine": SimpleNamespace(tokens_input=list, mm_input=None),
            "vllm.multimodal.inputs": SimpleNamespace(MultiModalKwargsItems=None),
            "vllm.sampling_params": SimpleNamespace(SamplingParams=SimpleNamespace,
                                                   RequestOutputKind=SimpleNamespace(DELTA="delta")),
        }
        s = make_session()
        s.used = 0  # A text-only follow-up to the first frame.
        del s._request
        seen = []

        async def generate(prompt, params, request_id):
            seen.append(params.skip_special_tokens)
            chunks = ["click!511,413»"] if s.ctx.lead else ["«click!0,0»", "</think>", "«click!511,413»"]
            for i, token in enumerate(chunks):
                skip = params.skip_special_tokens and token in s.ctx.tok.all_special_tokens
                part = SimpleNamespace(text="" if skip else token, token_ids=[i])
                yield SimpleNamespace(outputs=[part], finished=i == len(chunks) - 1)

        s.engine.generate = generate
        with patch.dict(sys.modules, modules), patch.object(Tokenizer, "all_special_tokens", [], create=True):
            for special, effort in [(False, "low"), (True, "low"), (True, "off")]:
                s.ctx.tok.all_special_tokens = ["</think>"] if special else []
                s._ctrl(0, wire.ctrl(options={"effort": effort}))
                s._say(0, 0, "click")
                await s.turn(None)
                self.assertEqual(s.log[-1]["text"], "«click!511,413»")
            # An explicit request to keep special tokens still takes priority.
            async for _ in s._request([1], [], 1, keep_special=True):
                pass
        self.assertEqual(seen, [True, False, True, False])
        for kind, data in s.link.messages:
            if kind == wire.TOKENS:
                for _, _, _, text in wire.parse_tokens(data):
                    self.assertNotIn("click!0,0", text)

    async def test_ahead_matches_next_turn(self):
        s = make_session()
        history(s, 16)
        await s.shrink_ahead()
        self.assertEqual(len(s.requests), 1)
        before, pictures, budget = s.requests[0]
        self.assertEqual(budget, 1)
        self.assertEqual([ident for _, ident in pictures], [f"{i}-s" for i in range(16)])
        # Preparing the cache must leave the conversation untouched.
        self.assertEqual(s.ctx.full_from, 0)
        self.assertIs(s.ctx.pic(3), s.ctx.turns[3].frame)
        await s.turn(frame(16))
        self.assertEqual(s.ctx.full_from, 16)
        self.assertEqual(len(s.requests), 2, "the prepared prefix was requested twice")
        after, actual, _ = s.requests[-1]
        self.assertEqual(after[:len(before)], before)
        self.assertEqual(actual[:-1], pictures)
        self.assertEqual(actual[-1][1], "16")
        self.assertEqual(s.log[-1]["text"], "«click!511,413»")

    async def test_foreground_has_priority(self):
        for state in ("frame", "sentence", "short_gap", "disabled", "one_shot", "no_samples"):
            with self.subTest(state=state):
                s = make_session()
                history(s, 16)
                if state == "frame":
                    s.latest = frame(16)
                if state == "sentence":
                    s.said.append("next request")
                if state == "short_gap":
                    s.gaps = [5, 15, 75]
                if state == "disabled":
                    s.o["shrink_ahead"] = False
                if state == "one_shot":
                    s.shots = 1
                if state == "no_samples":
                    s.gaps = []
                await s.shrink_ahead()
                self.assertFalse(s.requests)

    async def test_idle_chunks_and_collapse(self):
        s = make_session(keep=[4, 8], full_keep=4)
        history(s, 8)
        s.ctx.full_from = 4
        await s.prepare()
        before, images, _ = s.requests.pop()
        self.assertEqual([name for _, name in images], ["4-s", "5-s", "6-s", "7-s"])
        self.assertEqual(s.ctx.cut, 0)
        await s.turn(frame(8))
        self.assertEqual(s.ctx.cut, 4)
        after, images2, _ = s.requests[-1]
        self.assertEqual(after[:len(before)], before)
        self.assertEqual(images2[:-1], images)
        self.assertIn(b"task", bytes(x for x in before if x < 256))

    async def test_shortening_keeps_user_words(self):
        s = make_session(full=350, keep=[2, 6], system="run")
        history(s, 12)
        await s.turn(frame(12))
        self.assertEqual(s.ctx.turns[0].say, "task")
        self.assertLess(len(s.ctx.turns), 12)
        self.assertTrue(0 <= s.ctx.cut <= len(s.ctx.turns))

    async def test_trim_counts_timestamps_on_collapsed_screenshots(self):
        s = make_session(keep=[2, 6], system="run")
        s._ctrl(0, wire.ctrl(utc_base_ms=1735689600000))
        history(s, 40)
        c = s.ctx
        for x in c.turns: x.stamp = s.stamp(x.frame)
        c.turns[8] = session.Turn(None, "continue", [42])
        c.cut = len(c.turns)
        # Set the target to exactly two user messages and the last five screenshots.
        turns = c.turns
        c.turns = [turns[0], turns[8], *turns[-5:]]
        expected = c.prompt(len(c.turns), c.cut, tail=False)[0]
        c.turns = turns
        s.full = 2 * len(expected)
        s._compact_history()
        self.assertEqual(c.cut, 7)
        self.assertEqual(c.length(), len(expected))
        self.assertEqual(c.prompt(len(c.turns), c.cut, tail=False)[0], expected)

    async def test_waits_respond_to_new_input(self):
        s = make_session()
        s.response = "thinking</think>«noop!»"
        s._say(0, 0, "test request")
        await s.turn(frame(1))
        self.assertEqual(s.need, 0)
        self.assertEqual(s.ctx.turns[-1].say, "test request")
        self.assertFalse(s.fresh(frame(1)))
        self.assertTrue(s.fresh(frame(2)))
        messages = [wire.parse_tokens(d) for k, d in s.link.messages if k == wire.TOKENS]
        self.assertEqual(messages[-1][-1], (1, 1, True, "«noop!»"))

    async def test_deepseek_newest_frame_only(self):
        s = make_session("deepseek")
        history(s, 9)
        s.response = "click![[795,438]]»"
        await s.turn(frame(9))
        self.assertEqual([name for _, name in s.requests[-1][1]], ["9"])
        self.assertEqual(s.log[-1]["text"], "«click!795,438»")
        reply = bytes(s.ctx.turns[-1].reply[:-1]).decode()
        self.assertIn("<｜point｜>[[795,438]]<｜/point｜>", reply)

    async def test_compaction_survives_option_change(self):
        s = make_session()
        history(s, 18)
        s.ctx.full_from = 16
        s.shrunk, s.next, s.ahead_done = ((0, 0), 16), (0, 16), (16, 0)
        s._ctrl(0, wire.ctrl(options={"sampling": {"temperature": 0.8}}))
        self.assertEqual(s.ctx.full_from, 16)
        self.assertEqual((s.shrunk, s.next, s.ahead_done), (None, None, None))
        self.assertEqual(s.sample["temperature"], 0.8)
        await s.turn(frame(18))
        self.assertEqual(s.ctx.full_from, 16)
        self.assertEqual([i for _, i in s.requests[-1][1]][-4:], ["15-s", "16", "17", "18"])

    async def test_streaming_deepseek_points(self):
        for original, expected in [
            ("«click![[84,103]]»", "«click!84,103»"),
            ("«drag!<｜point｜>[[12,34]]<｜/point｜>,[[56,78]]»", "«drag!12,34,56,78»"),
            ('«type!"list [[12,34]]"»', '«type!"list [[12,34]]"»'),
            (r'«type!"a \" click!12,34 [[5,6]]"»', r'«type!"a \" click!12,34 [[5,6]]"»'),
            ('«scroll!-1,[[4,27]]»', '«scroll!-1,4,27»'),
        ]:
            with self.subTest(original=original):
                previous = ""
                for i in range(1, len(original) + 1):
                    emitted = deepseek.ds_points(original[:i])
                    self.assertTrue(emitted.startswith(previous), (emitted, previous))
                    self.assertTrue(expected.startswith(emitted), (i, emitted))
                    previous = emitted
                self.assertEqual(previous, expected)
                encoded = deepseek.ds_history(expected)
                self.assertEqual(deepseek.ds_points(encoded), expected)
                if "type!" in expected:
                    self.assertEqual(encoded, expected)
                else:
                    self.assertIn("<｜point｜>", encoded)

    async def test_deepseek_calls_and_results(self):
        s = make_session("deepseek", calls=True, effort="low")
        call = "<｜DSML｜ calls>\n" + deepseek._ds_call("double_click", (200, 401)) + "\n</｜DSML｜ calls>"
        self.assertEqual(deepseek.ds_calls(call[:call.index("</｜DSML｜ invoke>")]), "")
        self.assertEqual(deepseek.ds_calls(call), "«double!200,401»")
        self.assertEqual(deepseek.ds_calls("complete", True), '«done!"complete"»')
        s.response = "look</think>" + call
        await s.turn(frame(1))
        self.assertEqual(s.log[-1]["text"], "«double!200,401»")
        self.assertNotIn("look", bytes(s.ctx.turns[0].reply[:-1]).decode())
        s.response = "ok</think><calls><invoke name=\"wait\"></invoke></calls>"
        await s.turn(frame(2))
        self.assertEqual(s.log[-1]["text"], "«noop!»")
        prompt = bytes(c for c in s.requests[-1][0] if c < 256).decode()
        self.assertIn("<tool_result>", prompt)
        self.assertIn("<｜point｜>[[200,401]]<｜/point｜>", prompt)
        self.assertIn("<｜Assistant｜></think>", prompt)
        self.assertTrue(prompt.endswith("<｜Assistant｜><think>"))

    async def test_deepseek_calls_answer_without_call(self):
        # The reminder names tool calls, not RIL, with and without a time before it.
        s = make_session("deepseek", calls=True, effort="low", ahead=False, shrink_ahead=False, small=[])
        s.busy = True  # These frames carry no pixels to encode.
        click = "ok</think><｜DSML｜ calls>\n" + deepseek._ds_call("click", (200, 401)) + "\n</｜DSML｜ calls>"
        s._say(0, 0, "click")
        for n, (response, result) in enumerate([
            ("thinking", None),
            (click, deepseek.DS_CALLS_NOTHING),
            ("thinking", "Taken 0.05 s after your last action."),
            (click, f"Taken 0.15 s after your last action. {deepseek.DS_CALLS_NOTHING}"),
        ]):
            with self.subTest(turn=n):
                s.response = response
                s._frame(frame(n), None)
                await s.turn(s.latest)
                prompt = bytes(c for c in s.requests[-1][0] if c < 256).decode()
                self.assertNotIn(session.NOTHING.strip(), prompt)
                if result:
                    self.assertTrue(prompt.endswith(f"<tool_result>{result}</tool_result><｜Assistant｜><think>"), prompt[-300:])

    async def test_deepseek_no_new_picture(self):
        s = make_session("deepseek")
        history(s, 3)
        s.used = 2
        s.response = "noop!»"
        s._say(0, 0, "Which tab is open?")
        await s.turn(None)
        self.assertEqual([name for _, name in s.requests[-1][1]], ["2"])

    async def test_inkling_template(self):
        s = make_session("inkling", sizes=[[1600, 896]])
        s._say(0, 0, "click")
        s.response = "click!1100,800»"
        await s.turn(frame(1))
        self.assertEqual(s.log[-1]["text"], "«click!1100,800»")
        ids, images, _ = s.requests[-1]
        text = bytes(c for c in ids if c < 256).decode()
        self.assertIn("1600x896", text)
        self.assertTrue(text.endswith("<|message_model|><|content_text|>«"))
        self.assertEqual([x[1] for x in images], ["1"])
        self.assertEqual(bytes(s.ctx.turns[-1].reply[:-1]).decode(), "click!1100,800»<|end_message|>")

    async def test_frame_resync(self):
        s = make_session()
        # Keep execution synchronous so no vLLM process is required.
        s.busy = True
        raw = bytes(range(36))
        def send(n, pixels, base=wire.NONE):
            s._pixels(1.0, wire.frame(n, 0, base, 4, 3, 0, pixels))
        send(1, wire.whole(raw))
        await asyncio.sleep(0)
        self.assertEqual(s.latest.n, 1)
        send(2, wire.whole(raw[:-1]))
        self.assertTrue(s.lost)
        self.assertEqual(s.resyncs, 1)
        self.assertEqual(json.loads(s.link.messages[-1][1])["resync"], 2)
        send(3, b"", 2)
        await asyncio.sleep(0)
        self.assertEqual(s.latest.n, 1)
        send(4, wire.whole(raw[::-1]))
        await asyncio.sleep(0)
        self.assertFalse(s.lost)
        self.assertEqual(s.latest.n, 4)
        self.assertEqual(s.pix, raw[::-1])
        self.assertEqual(len(s.frames.stored), 2)

    async def test_screenshot_shrink(self):
        for name in ("qwen4", "inkling", "deepseek"):
            s = make_session(name, small=[32, 16])
            raw = bytearray([0, 127, 255] * 64 * 32)
            f = session.Frame(1, 0, 64, 32, 0, "frame", s.frames.item(64, 32, raw), 0,
                              raw=raw if s.frames.raw else None)
            g = s._shrink(f, f.item)
            self.assertEqual((g.ident, g.w, g.h, g.sent), ("frame-s", 32, 16, False))
            self.assertEqual(g.item["pixel_values"].data.tolist(), [0, 127, 255] * 32 * 16)
            self.assertEqual((f.w, f.h), (64, 32))


if __name__ == "__main__":
    unittest.main()
