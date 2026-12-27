"""CPU checks of live/backends/ninfer.py: frames, history, grammar and HTTP client. No model and no ninfer needed.

Run from the repository root with python -m unittest discover -s tests.
"""
import asyncio
import json
import os
import re
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
from aiohttp import web

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "live"), str(ROOT / "ril")]
from backends import Delta, ninfer
import ril
import session
import wire
from frame_codec import delta_frame

W, H = 1280, 736
IMAGE_PAD = "<|image_pad|>"


class Link:
    def __init__(self):
        self.sent = []

    def send(self, kind, data):
        self.sent.append((kind, data))

    def rtt(self):
        return 0.0

    def logged(self):
        return [json.loads(data) for kind, data in self.sent if kind == wire.LOG]


class ScriptedEngine(ninfer.Engine):
    """Gives the same answer to every prompt and keeps the prompts."""

    def __init__(self):
        super().__init__("", "")
        self.prompts = []

    async def generate(self, prompt, max_tokens, sampling, thinking, grammar=None):
        self.prompts.append(prompt)
        answer = ninfer.Answer(thinking=False)
        answer.text = "look</think>«click!511,413»"
        yield Delta(answer.text, [answer], True, num_cached_tokens=0)


def make_session(engine, **options):
    with patch.object(session.Session, "_receive", lambda _: None):
        return ninfer.Session(engine, Link(), ninfer.Frames(engine), {"dump": False, **options})


def screenshot(n, w=W, h=H):
    """Screenshot n of a session. It was taken after action n and looks different from all others."""
    raw = bytearray(bytes((n % 256, 90, 160)) * (w * h))
    return session.Frame(n=n, t=1000.0 + 100 * n, w=w, h=h, acted=n, ident=f"f{n}", item=(), at=100.0 * n,
                         view=n, pointer=(500, 500), raw=raw)


def images(prompt):
    return [part for part in prompt if isinstance(part, session.Frame)]


def text(prompt):
    """A prompt as the model reads it."""
    out = ""
    for part in prompt:
        if isinstance(part, session.Frame):
            out += IMAGE_PAD
        elif part is not ninfer.CACHE_MARK:
            out += str(part)
    return out


class FrameTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.session = make_session(ScriptedEngine())
        self.session.busy = True
        self.old = np.random.default_rng(2).integers(0, 256, (H, W, 3), np.uint8)
        self.new = self.old.copy()
        self.new[100:140, 200:300] = 9
        await self.receive(1, wire.NONE, wire.whole(self.old.tobytes()))

    async def receive(self, n, base, payload):
        self.session._pixels(1.0, wire.frame(n, 0, base, W, H, 0, payload))
        await asyncio.sleep(0)
        return self.session.latest

    async def test_changed_frame(self):
        first = self.session.latest
        second = await self.receive(2, 1, delta_frame(self.new, self.old, "", "")[1])
        self.assertEqual(bytes(first.raw), self.old.tobytes())
        self.assertEqual(bytes(second.raw), self.new.tobytes())
        self.assertNotEqual(first.ident, second.ident)

    async def test_unchanged_frame_keeps_its_name(self):
        """Otherwise ninfer would have to read the same picture again."""
        first = self.session.latest
        first.sent = True
        second = await self.receive(2, 1, b"")
        self.assertEqual(second.n, 2)
        self.assertEqual((second.ident, second.sent), (first.ident, True))
        self.assertEqual(bytes(second.raw), self.old.tobytes())

    async def test_unknown_base(self):
        """The client is asked for a whole picture, and the session goes on with that."""
        await self.receive(4, 99, delta_frame(self.new, self.old, "", "")[1])
        self.assertTrue(self.session.lost)
        self.assertEqual(self.session.link.logged()[-1]["resync"], 4)
        fresh = await self.receive(5, wire.NONE, wire.whole(self.new.tobytes()))
        self.assertFalse(self.session.lost)
        self.assertEqual(bytes(fresh.raw), self.new.tobytes())


class CharacterTokenizer:
    """One token for each control token of Qwen4 and for each other character."""

    def encode(self, text, add_special_tokens=False):
        return re.findall(r"<\|\w+\|>|.", text, re.DOTALL)


class TokenFrames:
    """What session.Context needs of a frame adapter."""

    tokenizer = CharacterTokenizer()

    def tokens(self, w, h):
        return [IMAGE_PAD]


class HistoryTest(unittest.IsolatedAsyncioTestCase):
    async def play(self, turns, w=W, h=H, **options):
        self.engine = ScriptedEngine()
        s = make_session(self.engine, **options)
        s._say(0, 0, "Play the game.")
        for n in range(turns):
            await s.turn(screenshot(n, w, h))
            await s._prefetch()     # as Session.run() does
        return s

    async def test_same_prompt_as_the_qwen4_profile(self):
        """The parts, put together, are the text that session.Context writes in tokens for vLLM."""
        tokens = session.Context(TokenFrames())
        parts = ninfer.Context(ninfer.Frames(ScriptedEngine()))
        turns = [
            (True, "Open «it»\nnow", "The pointer is at 3,4."),
            (True, "", "Taken 0.10 s after your last action."),
            (True, "And then?", "Taken 0.20 s after your last action."),
            (False, "Stop there.", ""),
            (True, "", ""),
            (True, 'Last "one".', "Taken 9.00 s after your last action."),
        ]
        for context in (tokens, parts):
            context.start("Be quick.", False, "qwen4", "tool", "low")
            for i, (seen, say, stamp) in enumerate(turns):
                frame = small = None
                if seen:
                    frame, small = screenshot(i), screenshot(i, 448, 256)
                    small.ident += "-s"
                reply = context.enc(f"I see {i}.</think>«click!{i},7»") + [context.end]
                context.turns.append(session.Turn(frame, say, reply, stamp, small))

        newest = screenshot(50)
        for upto, cut, options in [
            (0, 0, {}),
            (1, 0, {}),
            (6, 0, {}),
            (6, 0, {"small_all": True}),
            (6, 3, {}),
            (6, 6, {"small_all": True}),
            (6, 2, {"small_all": True, "tail": False}),
        ]:
            with self.subTest(upto=upto, cut=cut, **options):
                now = (newest, "Go on.", "Taken 1.00 s after your last action.")
                ids, shown, _ = tokens.prompt(upto, cut, *now, **options)
                prompt = parts.parts(*parts.prompt(upto, cut, *now, **options)[:2])
                self.assertEqual(text(prompt), "".join(ids))
                self.assertEqual([f.ident for f in images(prompt)], [f.ident for _, f in shown])

    async def test_trim_uses_the_same_estimate_as_the_prompt(self):
        s = make_session(ScriptedEngine(), system="test", keep=[2, 4])
        c = s.ctx
        turns = [session.Turn(screenshot(i, 64, 32), "Go" if i == 0 else "", ["«noop!»"])
                 for i in range(32)]
        # Set the trim target to the first instruction and four recent turns, two with images.
        c.turns, c.cut = [turns[0], *turns[-4:]], 3
        s.full = 2 * c.length()
        c.turns, c.cut = turns, 0
        s._compact_history()
        self.assertEqual([t.frame.n for t in c.turns], [0, 28, 29, 30, 31])
        self.assertEqual(c.length(), s.full // 2)

    async def test_long_session(self):
        """ninfer takes every prompt, and nearly always goes on from the one before it."""
        for w, h, turns, collapse in [(1280, 736, 230, 216), (1920, 1088, 130, 120)]:
            with self.subTest(w=w, h=h):
                s = await self.play(turns, w, h)
                self.assertEqual(len(self.engine.prompts), turns, "no requests besides the turns")
                self.assertIn("Play the game.", text(self.engine.prompts[-1]))
                rewritten = []
                for n, prompt in enumerate(self.engine.prompts):
                    self.assertLessEqual(sum(ninfer.image_tokens(f.w, f.h) for f in images(prompt)), 32768)
                    self.assertEqual((images(prompt)[-1].w, images(prompt)[-1].h), (w, h))
                    self.assertLessEqual(prompt.count(ninfer.CACHE_MARK), 3)
                    if n and not self.goes_on(self.engine.prompts[n - 1], prompt):
                        rewritten.append(n)
                self.assertEqual(rewritten, list(range(8, turns, 8)), "only when a batch becomes small")
                collapsed = [len(images(prompt)) < n for n, prompt in enumerate(self.engine.prompts)]
                self.assertEqual(collapsed.index(True), collapse)
                self.assertEqual(s.ctx.shown(s.ctx.cut), 24 + turns - collapse)

    def goes_on(self, old, new):
        """Does `new` start with all of `old`? If not, `old` must have a mark where the two part."""
        old_parts = [part for part in old if part is not ninfer.CACHE_MARK]
        new_parts = [part for part in new if part is not ninfer.CACHE_MARK]
        same = 0
        while same < len(old_parts) and old_parts[same] == new_parts[same]:
            same += 1
        if same == len(old_parts):
            return True
        marks = [at - i for i, at in enumerate(at for at, part in enumerate(old) if part is ninfer.CACHE_MARK)]
        nearest = max(mark for mark in marks if mark <= same)
        self.assertLessEqual(same - nearest, 1, "ninfer has to read again what has not changed")
        return False

    async def test_collapse_while_idle(self):
        """Reading a long prompt anew is done while nobody waits. A short history stays as it is."""
        for turns, shown in [(100, 100), (110, 24)]:
            with self.subTest(turns=turns):
                s = await self.play(turns)
                newest = screenshot(turns)
                await s.prime(newest)
                self.assertEqual(s.ctx.shown(s.ctx.cut), shown)
                s._say(0, 0, "Again.")
                await s.turn(newest)
                read_ahead, prompt = self.engine.prompts[-2:]
                self.assertTrue(text(prompt).startswith(text(read_ahead)))

    async def test_pixels_are_kept_while_they_are_shown(self):
        """ninfer may ask for any screenshot in the prompt again. The others only take up memory."""
        s = await self.play(0, full_keep=3, keep=[4, 8])
        for n in range(40):
            await s.turn(screenshot(n))
            shown = images(self.engine.prompts[-1])
            for f in shown:
                self.assertEqual(len(f.raw), f.w * f.h * 3)
            stored = [f for turn in s.ctx.turns for f in (turn.frame, turn.small) if f.raw is not None]
            # Besides the shown ones: the small copies of the newest batch, which come next.
            self.assertLessEqual(len(stored), len(shown) + 4)

    async def test_idle_session_reads_sparingly(self):
        s = await self.play(0)
        clock = 1000.0
        with patch.object(ninfer, "now", lambda: clock):
            for n, view, clock, requests in [
                (1, 1, 2000, 1),
                (2, 1, 2900, 1),    # nothing has changed
                (3, 2, 3000, 2),
                (4, 3, 3100, 2),    # too soon
                (5, 3, 3600, 3),
            ]:
                frame = screenshot(n)
                frame.view = view
                await s.prime(frame)
                self.assertEqual((s.primed, len(self.engine.prompts)), (n, requests))

    async def test_mark_on_the_newest_screenshot(self):
        """It takes time, so it is only set where the next prompt needs it."""
        for options, every_turn in [({}, False), ({"words": True}, True)]:
            with self.subTest(options):
                s = await self.play(0, **options)
                await s.prime(screenshot(1))
                await s.turn(screenshot(2))
                await s.turn(screenshot(3))
                marked = []
                for prompt in self.engine.prompts:
                    newest = prompt.index(images(prompt)[-1])
                    marked.append(ninfer.CACHE_MARK in prompt[newest:])
                self.assertEqual(marked, [True, True, every_turn])    # read ahead, new words, neither

    async def test_dump(self):
        s = await self.play(1, dump=True)
        await asyncio.gather(*s.dumping)
        self.assertIn(f"<|vision_start|>{IMAGE_PAD}<|vision_end|>", s.log[-1]["asked"])
        self.assertIn("Play the game.", s.log[-1]["asked"])


class WaitTest(unittest.IsolatedAsyncioTestCase):
    """The first screenshot that shows what the last action did."""

    async def asyncSetUp(self):
        self.session = make_session(ScriptedEngine())
        self.session.need = 5
        self.session.need_at = ninfer.now()
        self.frame = screenshot(6)

    async def test_time_to_draw(self):
        s, f = self.session, self.frame
        self.assertIn(40, [message.get("after_input_ms") for message in s.link.logged()])
        s._ctrl(0, wire.ctrl(did=5, got=0.0, done=f.t - 10))
        self.assertFalse(s.fresh(f))
        f.t += 30
        self.assertTrue(s.fresh(f))

    async def test_long_text_is_still_being_typed(self):
        """A client that says nothing is not waited for after 1.5 s. Every step it reports starts that time again."""
        s, f = self.session, self.frame
        f.acted = 4
        s.need_at -= 1400
        self.assertFalse(s.fresh(f))
        s._ctrl(0, wire.ctrl(did=5, got=0.0, done=1.0))
        s.need_at -= 1400
        self.assertFalse(s.fresh(f))
        s.need_at -= 200
        self.assertTrue(s.fresh(f))


def grammar_pattern():
    """The grammar as a regular expression. That works because none of its rules refers to itself."""
    rules = dict(line.split(" ::= ", 1) for line in ninfer.GRAMMAR.splitlines())
    token = re.compile(r'''
        \s+
        | "(?P<literal> (?: [^"\\] | \\. )* )"
        | (?P<rule> [a-z]+ )
        | (?P<same> \[ (?: [^\]\\] | \\. )* \] | \{ [\d,]+ \} | [()|?*+] )
    ''', re.VERBOSE)

    def expand(name):
        rule, out, at = rules[name], "", 0
        while at < len(rule):
            match = token.match(rule, at)
            assert match, rule[at:]
            at = match.end()
            if match["literal"] is not None:
                out += re.escape(re.sub(r"\\(.)", r"\1", match["literal"]))
            elif match["rule"]:
                out += expand(match["rule"])
            elif match["same"]:
                out += match["same"]
        return f"(?:{out})"

    return re.compile(expand("root"))


class GrammarTest(unittest.TestCase):
    GOOD = [
        "click!128,128,(shift,)", "click!", "right!", "click!0,0", "double!1,2", "triple!640,12",
        "middle!1279,735", "move!5,5", "drag!1,2,3,4", "drag!1,2,3,4,(shift,alt)",
        "mousedown!4,5", "mousedown!", "mouseup!", "mouseup!7,8",
        "scroll!-3,500,500,(ctrl,)", "scroll!10", "scroll!0,4,5",
        "key!ctrl,a", 'key!ctrl,"+"', 'key!"1"', "key!F5", "keydown!shift,right", "keyup!", "keyup!shift",
        'type!"text"', 'type!"x"', r'type!"\n"', r'type!"a \"b\" \\ \n \u00abc\u00bb é 你好 > , !"',
        'answer!"42"', "noop!", 'done!"I did it."', "done!", 'fail!"no"',
        "point!1,2", "mark!1,2,3,4", "arrow!1,2,3,4", 'note!5,6,"here"', "clear!",
    ]
    BAD = [
        "click!1", "click!1,2,3", "click", "Click!1,2", "click!-1,2", "click!12345,2", "jump!1,2",
        "drag!1,2", "scroll!1,2",
        'type!text', 'type!""', 'type!"a', 'type!"a"b"', 'type!"«"', 'type!"\n"', r'type!"\q"', r'type!"\u12"',
        "key!", "key!1", "noop!:", "note!1,2", "click!1,2:noop!", "click!1,2>noop!",
    ]

    def test_events(self):
        pattern = grammar_pattern()
        for event in self.GOOD:
            with self.subTest(event):
                program = f"«{event}»"
                self.assertTrue(pattern.fullmatch(program))
                steps = ril.Reader().feed(program)
                self.assertTrue(steps)
                self.assertEqual([ril.problem(step) for step in steps], [None] * len(steps))
        for event in self.BAD:
            with self.subTest(event):
                self.assertFalse(pattern.fullmatch(f"«{event}»"))

    def test_has_every_event_of_the_prompt(self):
        in_prompt = set(re.findall(r"\b([a-z]+)!", (ROOT / "live/prompt.txt").read_text()))
        in_grammar = set(re.findall(r'"([a-z]+)!', ninfer.GRAMMAR))
        self.assertEqual(in_grammar, in_prompt)


END = 9     # the token of <|im_end|>


def event(finish=None, tokens=(), made=0, **delta):
    """An event of ninfer's stream."""
    choice = {"delta": delta, "finish_reason": finish}
    if finish:
        choice["token_ids"] = list(tokens)
    timings = {"cache_n": 900, "prompt_n": 40, "predicted_n": made}
    return b"data: " + json.dumps({"choices": [choice], "timings": timings}).encode() + b"\n\n"


def answer(thought="hm", action="«click!1,1»"):
    """All events of an answer."""
    return [
        event(role="assistant", content=""),
        event(made=2, reasoning_content=thought[:3]),
        event(made=4, reasoning_content=thought[3:]),
        event(made=6, content=action[:4]),
        event(made=9, content=action[4:]),
        event("stop", [7, 8, END], made=9),
        b"data: [DONE]\n\n",
    ]


def refusal(status, message="", code=""):
    return web.json_response({"error": {"message": message, "code": code}}, status=status)


class FakeNinfer:
    """ninfer's routes on a real socket. It keeps what it was sent and answers from a script."""

    def __init__(self):
        self.context = 131072
        self.delay = 0          # s before the response begins
        self.answer = lambda number: answer()   # -> bytes to write, seconds to wait in between, or a refusal
        self.requests = []
        self.ports = []         # which connection each request came on
        self.cancelled = []     # the numbers of the requests that the client did not wait for
        self.images = {}

    async def start(self):
        app = web.Application(client_max_size=1 << 28)
        app.router.add_get("/v1/models", self.models)
        app.router.add_post(ninfer.ROUTE, self.chat)
        self.runner = web.AppRunner(app, handler_cancellation=True)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        return "http://127.0.0.1:%d" % self.runner.addresses[0][1]

    async def models(self, request):
        return web.json_response({"data": [{"id": "qwen", "max_model_len": self.context}]})

    async def chat(self, request):
        body = await request.json()
        if request.headers.get("Authorization") != "Bearer secret":
            return refusal(401, "wrong key")
        if not body:
            return refusal(400, "no model")
        number = len(self.requests)
        self.requests.append(body)
        self.ports.append(request.transport.get_extra_info("peername")[1])
        if not self.read_pixels(body["prompt"]):
            return refusal(409, "pixels are needed", "missing_image")
        await asyncio.sleep(self.delay)

        script = self.answer(number)
        if isinstance(script, web.Response):
            return script
        response = web.StreamResponse()
        await response.prepare(request)
        try:
            for step in script:
                if isinstance(step, bytes):
                    await response.write(step)
                else:
                    await asyncio.sleep(step)
        except (asyncio.CancelledError, ConnectionError):
            self.cancelled.append(number)
            raise
        return response

    def read_pixels(self, prompt):
        """Take the pixels that came along. -> whether all images of the prompt are known"""
        for part in prompt:
            if isinstance(part, dict) and "pixels" in part:
                pixels, size = part["pixels"], part["width"] * part["height"] * 3
                memory = Path("/dev/shm", pixels["shared_memory"]).read_bytes()
                self.images[part["id"]] = memory[pixels["offset"]:pixels["offset"] + size]
        return all(part["id"] in self.images for part in prompt
                   if isinstance(part, dict) and part["type"] == "image")

    def sent_images(self):
        """The names of the images whose pixels came, for each request."""
        return [[part["id"] for part in body["prompt"] if isinstance(part, dict) and "pixels" in part]
                for body in self.requests]


class ClientTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.ninfer = FakeNinfer()
        self.url = await self.ninfer.start()
        self.engine = await self.enterAsyncContext(ninfer.Engine(self.url, "qwen", "secret"))

    async def asyncTearDown(self):
        await self.ninfer.runner.cleanup()

    def session(self, **options):
        s = make_session(self.engine, **options)
        s._say(0, 0, "Click it.")
        return s

    async def test_turn(self):
        stream = b"".join(answer("I see é.", "«click!511,413»"))
        self.ninfer.answer = lambda number: [x for i in range(0, len(stream), 7) for x in (stream[i:i + 7], 0)]
        s = self.session()
        await s.turn(screenshot(1))

        turn = s.log[-1]
        self.assertEqual((turn["thought"], turn["text"]), ("I see é.", "«click!511,413»"))
        self.assertEqual((turn["cached"], turn["prompt"], turn["tokens"]), (900, 940, 9))
        actions = [wire.parse_tokens(data)[-1] for kind, data in s.link.sent if kind == wire.TOKENS]
        self.assertEqual(actions[-1], (1, 1, True, "«click!511,413»"))

        body = self.ninfer.requests[0]
        prompt = body.pop("prompt")
        self.assertTrue(prompt[-2].endswith("Click it.<|im_end|>\n"))
        self.assertEqual(prompt[-1], "<|im_start|>assistant\n<think>")
        self.assertEqual(body, {
            "model": "qwen", "max_tokens": 1500, "stream": True, "timings_per_token": True, "starts_in_reasoning": True,
            "temperature": 1.0, "top_p": .95, "top_k": 20, "presence_penalty": 0.0, "frequency_penalty": 0.0,
            "structured_outputs": {"grammar": ninfer.GRAMMAR},
        })

    async def test_answers_in_the_history(self):
        """A complete answer stays the tokens that it was written in. Any other is text."""
        cut_off = [event(reasoning_content="I wonder"), event("length", [1, 2])]
        for script, action, expected in [
            (answer("so"), "«click!1,1»", [[7, 8]]),
            (answer("so", "«click!1,1"), "«click!1,1»", ["so</think>«click!1,1»"]),
            (cut_off, "", ["I wonder</think>"]),
        ]:
            with self.subTest(expected):
                self.ninfer.answer = lambda number: script
                s = self.session()
                await s.turn(screenshot(1))
                self.assertEqual(s.log[-1]["text"], action)
                await s.turn(screenshot(2))
                prompt = self.ninfer.requests[-1]["prompt"]
                start = prompt.index("<|im_start|>assistant\n<think>") + 1
                self.assertEqual(prompt[start:start + 2], expected + ["<|im_end|>"])

    async def test_pixels_are_sent_once(self):
        s = self.session(full_keep=3)
        for n in range(8):
            await s.turn(screenshot(n))
        self.assertEqual(self.ninfer.sent_images(), [
            ["f0"], ["f1"], ["f2"], ["f0-s", "f1-s", "f2-s", "f3"],
            ["f4"], ["f5"], ["f3-s", "f4-s", "f5-s", "f6"], ["f7"],
        ])
        self.assertEqual(self.ninfer.images["f4"], bytes(screenshot(4).raw))
        self.assertEqual(self.ninfer.images["f4-s"], bytes(screenshot(4, 448, 256).raw))

        self.ninfer.images.clear()      # other clients' pictures have taken the room
        await s.turn(screenshot(8))
        self.assertEqual(self.ninfer.sent_images()[-2:], [
            ["f8"], ["f0-s", "f1-s", "f2-s", "f3-s", "f4-s", "f5-s", "f6", "f7", "f8"],
        ])
        self.assertEqual(len(self.ninfer.images), 9)

    async def test_shared_memory_is_cleaned_up(self):
        """Also when the request is cancelled before ninfer answers."""
        def files():
            return list(ninfer.SHARED_MEMORY.glob(f"ninfer-flashcua-{os.getpid()}-*"))

        self.ninfer.delay = 5
        turn = asyncio.create_task(self.session().turn(screenshot(1)))
        while not self.ninfer.requests:
            await asyncio.sleep(.01)
        self.assertEqual(len(files()), 1)
        turn.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await turn
        self.assertEqual(files(), [])

    def test_leftovers_of_killed_processes(self):
        no_such_process = 99999999
        dead, alive = (ninfer.SHARED_MEMORY / f"ninfer-flashcua-{pid}-test" for pid in (no_such_process, os.getpid()))
        for path in (dead, alive):
            path.write_bytes(b"x")
            self.addCleanup(path.unlink, missing_ok=True)
        ninfer.remove_leftovers()
        self.assertEqual((dead.exists(), alive.exists()), (False, True))

    async def test_connection_is_kept(self):
        s = self.session()
        for n in range(3):
            await s.turn(screenshot(n))
        self.assertEqual(len(set(self.ninfer.ports)), 1)
        self.assertEqual(self.ninfer.cancelled, [])

        # The action is complete, but the end of the stream does not come. The turn does not wait for it.
        self.ninfer.answer = lambda number: [*answer()[:-2], 5]
        await asyncio.wait_for(s.turn(screenshot(3)), 1)
        await asyncio.sleep(.02)
        self.assertEqual(self.ninfer.cancelled, [3])

    async def test_new_words_cancel_the_request(self):
        slow = [.2] + [step for part in answer() for step in (part, .05)]
        self.ninfer.answer = lambda number: slow if number == 0 else answer("ok", "«click!2,2»")
        s = self.session()
        asyncio.get_running_loop().call_later(.05, lambda: s._say(0, 0, "No, blue."))
        await s.turn(screenshot(1))
        await asyncio.sleep(.05)
        self.assertEqual((len(self.ninfer.requests), self.ninfer.cancelled), (2, [0]))
        self.assertEqual(s.log[-1]["text"], "«click!2,2»")
        self.assertIn("Click it. No, blue.", "".join(map(str, self.ninfer.requests[1]["prompt"])))

    async def test_stop_cancels_the_request(self):
        self.ninfer.answer = lambda number: [event(reasoning_content="and "), .01] * 200
        s = self.session()
        asyncio.get_running_loop().call_later(.1, lambda: s._ctrl(0, wire.ctrl(stop=True)))
        await asyncio.wait_for(s.turn(screenshot(1)), 2)
        await asyncio.sleep(.05)
        self.assertEqual(self.ninfer.cancelled, [0])
        self.assertTrue(s.resting)

    async def test_no_thinking(self):
        self.ninfer.answer = lambda number: answer("", "«noop!»")
        s = self.session(effort="off")
        await s.turn(screenshot(1))
        self.assertFalse(self.ninfer.requests[0]["starts_in_reasoning"])
        self.assertEqual((s.log[-1]["thought"], s.log[-1]["text"]), ("", "«noop!»"))

    async def test_words_need_no_grammar(self):
        """With `words`, a sentence comes before the program."""
        await self.session(words=True).turn(screenshot(1))
        self.assertNotIn("structured_outputs", self.ninfer.requests[0])

    async def test_history_fits_the_context(self):
        self.ninfer.context = 32768
        await self.engine.check()
        self.ninfer.answer = lambda number: answer("hm " * 100)
        s = self.session()
        sizes = []
        for n in range(80):
            await s.turn(screenshot(n, 1920, 1088))
            sizes.append(s.log[-1]["est"])
        self.assertLess(max(sizes) + 1500, 32768)
        self.assertGreater(max(sizes), 16384)

    async def test_failed_requests(self):
        failures = {
            "400.*too many pictures": refusal(400, "too many pictures"),
            "out of memory": [event(reasoning_content="a"), b'data: {"error":{"message":"out of memory"}}\n\n'],
            "broke off": [event(reasoning_content="a")],
        }
        for message, script in failures.items():
            with self.subTest(message):
                self.ninfer.answer = lambda number: script
                with self.assertRaisesRegex(ninfer.NinferError, message):
                    await self.session().turn(screenshot(1))

    async def test_failed_read_ahead(self):
        """It does not end the session."""
        self.ninfer.answer = lambda number: refusal(429, "the queue is full")
        s = self.session()
        await s.prime(screenshot(1))
        self.assertEqual(s.primed, 1)

    async def test_check(self):
        await self.engine.check()

        async def assert_refused(message, engine=self.engine):
            with self.assertRaisesRegex(ninfer.NinferError, message):
                await engine.check()

        with patch.object(self.engine, "model", "other"):
            await assert_refused("serves qwen, not other")
        with patch.object(ninfer, "ROUTE", "/v1/other"):
            await assert_refused("flashcua-live")
        self.ninfer.context = 8192
        await assert_refused("takes 8192 tokens.*--max-context")
        async with ninfer.Engine("http://127.0.0.1:9", "qwen") as nobody:
            await assert_refused("no ninfer server at", nobody)


if __name__ == "__main__":
    unittest.main()
