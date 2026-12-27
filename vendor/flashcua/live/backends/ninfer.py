"""Local Qwen4 inference over a persistent HTTP connection.

ninfer's route /v1/chat/serialized takes the conversation as a list of text, tokens of earlier
answers, and screenshots. ninfer turns the text into tokens itself. It knows a screenshot by its
name, so the pixels go there only once, through shared memory.

Needs numpy, Pillow and aiohttp, but neither PyTorch nor a tokenizer.
"""
import asyncio
import contextlib
import json
import math
import os
import signal
import sys
import tempfile
from pathlib import Path

import aiohttp

import session
import wire
from session import now
from . import Delta
from .rgb import RGBFrames

retry_warmup = False

# Session options that have another default here.
DEFAULTS = {
    # Screenshots become small in batches of this size. A batch of 16 at 1920x1088, as for vLLM,
    # would exceed MAX_IMAGE_TOKENS.
    "full_keep": 8,
    # ninfer keeps its state at the marks in a prompt. Nothing has to be read ahead for that.
    "ahead": False,
    # The time from an action to the next screenshot. A program takes 15 to 50 ms to draw what
    # the action did. Without a network in between, the screenshot would come before that, and the
    # model would repeat the action.
    "settle_ms": 40,
}
MAX_IMAGE_TOKENS = 32768    # in one prompt: a limit of ninfer
MIN_CONTEXT = 16384         # tokens. With less, a session forgets what it has just done
KEEP_SCREENSHOTS = 24       # that many stay in the history when the older ones are collapsed
PRIME_INTERVAL = 500        # ms. An idle session reads a changing screen no more often: the GPU is shared

ROUTE = "/v1/chat/serialized"
CACHE_MARK = {"type": "cache_boundary"}     # in a prompt: ninfer keeps its state here for later prompts
SHARED_MEMORY = Path("/dev/shm")

# One RIL event (see prompt.txt) as a GBNF grammar. It holds for the answer, not for the thought.
#
# Repeated characters must stay [...]*. With one rule for each character, ninfer types 10 to 50
# tokens per second instead of 250 to 400. tools/check_ninfer.py checks this.
#
# type! must not take an empty string. The model sometimes leaves out the quotes, as in
# type!A1:G2001. When it was held to a quote there, it closed the quote at once, typed nothing and
# tried the same again.
PLAIN = r'[^"\\«»\x00-\x1f]'
ESCAPE = r'"\\" (["\\/ntr] | "u" [0-9a-fA-F]{4})'
GRAMMAR = r'''
root ::= "«" event "»"
event ::= click | place | area | scroll | press | keyup | button | words | end | note | "noop!" | "clear!"
click ::= ("click!" | "right!") (xy held?)?
place ::= ("middle!" | "double!" | "triple!" | "move!" | "point!") xy held?
area ::= ("drag!" | "mark!" | "arrow!") xy "," xy held?
scroll ::= "scroll!" "-"? [0-9]{1,2} ("," xy)? held?
press ::= ("key!" | "keydown!") keys
keyup ::= "keyup!" keys?
button ::= ("mousedown!" | "mouseup!") (xy held?)?
words ::= "type!" "\"" (PLAIN | ESCAPE) rest | "answer!" string
end ::= ("done!" | "fail!") string?
note ::= "note!" xy "," string
xy ::= [0-9]{1,4} "," [0-9]{1,4}
held ::= ",(" keys ","? ")"
keys ::= key ("," key)*
key ::= [a-zA-Z_] [a-zA-Z0-9_]* | string
string ::= "\"" rest
rest ::= PLAIN* (ESCAPE PLAIN*)* "\""
'''.strip().replace("PLAIN", PLAIN).replace("ESCAPE", ESCAPE)


class NinferError(RuntimeError):
    """ninfer refused a request, broke off an answer, or cannot be used."""

    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status


def image_tokens(w, h):
    return (w // 32) * (h // 32)


# ---- the history

class PieceTokenizer:
    """In place of the model's tokenizer: the "tokens" of a text are the text itself, in one piece.

    So session.Context writes its prompts as lists of text, and ninfer does the tokenizing.
    """

    def encode(self, text, add_special_tokens=False):
        return [text] if text else []

    def decode(self, pieces):
        """A prompt as text, for the session viewer. The screenshots are not among its pieces."""
        text = "".join(map(str, pieces))
        return text.replace("<|vision_start|><|vision_end|>", "<|vision_start|><|image_pad|><|vision_end|>")


class Answer:
    """An answer of the model, while it arrives and later as a piece of the history."""

    def __init__(self, thinking):
        self.thinking = thinking    # its thought has not ended yet
        self.text = ""
        self.tokens = []            # what the model wrote it in. ninfer says so when it is complete
        self.finished = False
        self.cached_tokens = 0
        self.prompt_tokens = 0
        self.answer_tokens = 0

    def __str__(self):
        # A thought that was cut off is closed, so that the history stays well-formed.
        return self.text + "</think>" if self.thinking else self.text

    def add(self, event):
        """Take an event of ninfer's stream. -> the text that is new"""
        if timings := event.get("timings"):
            self.cached_tokens = timings["cache_n"]
            self.prompt_tokens = timings["cache_n"] + timings["prompt_n"]
            self.answer_tokens = timings["predicted_n"]

        choice = event["choices"][0]
        new = choice["delta"].get("reasoning_content", "")
        content = choice["delta"].get("content", "")
        if content and self.thinking:
            new += "</think>"
            self.thinking = False
        new += content
        self.text += new

        if choice["finish_reason"]:
            self.finished = True
        if choice["finish_reason"] == "stop":
            self.tokens = choice["token_ids"][:-1]      # without <|im_end|>, which session.py adds
        return new


def estimate(pieces):
    """About how many tokens the pieces have. Text counts one for three characters."""
    return sum(len(getattr(piece, "tokens", [])) or len(str(piece)) // 3 + 1 for piece in pieces)


class Context(session.Context):
    """The conversation as pieces: text and Answers. It also says where ninfer keeps its state."""

    # ninfer drops the state of a request that is cancelled. The next request then starts from the
    # last mark. Set this if all requests are cancelled at the end of their program.
    mark_newest = False

    def start(self, system, words, *options):
        # `words` keeps session.Context from opening the answer with « itself. The grammar starts there.
        super().start(system, True, *options)

    def length(self):
        """Count retained pieces with the same estimate used for trimming."""
        return estimate(self.head) + sum(map(self.turn_length, range(len(self.turns))))

    def turn_length(self, i):
        tokens = estimate(self.turns[i].reply) + 60
        picture = self.pic(i)
        if picture is not None and i >= self.cut:
            tokens += image_tokens(picture.w, picture.h)
        return tokens

    def prompt(self, upto, cut, frame=None, say="", stamp="", **options):
        pieces, shown, seen = super().prompt(upto, cut, frame, say, stamp, **options)
        self.marks = {len(self.head)}

        # When the next screenshots become small, everything before the first full-size one stays.
        # If that is the first screenshot of all, the mark after the head already serves.
        small = {id(turn.small) for turn in self.turns}
        full = next((place for place, picture in shown if id(picture) not in small), None)
        if full is not None and (cut or full != shown[0][0]):
            self.marks.add(full)

        # A mark on the newest screenshot takes 9 ms. It is worth that if the request may be
        # cancelled: after new words, as more may follow.
        if frame is not None and (say or self.mark_newest):
            self.marks.add(seen)
        return pieces, shown, seen

    def parts(self, pieces, shown):
        """What prompt() returned, with the screenshots and the marks in their places."""
        pictures = dict(shown)
        parts = []
        for place in range(len(pieces) + 1):
            if place in self.marks:
                parts.append(CACHE_MARK)
            if place in pictures:
                parts.append(pictures[place])
            if place < len(pieces):
                parts.append(pieces[place])
        return parts


# ---- the client

@contextlib.contextmanager
def shared_pixels(frames):
    """Put the pixels of `frames` into shared memory for one request. -> where ninfer finds them, by name"""
    # mkstemp makes a file that only this user can open.
    fd, path = tempfile.mkstemp(prefix=f"ninfer-flashcua-{os.getpid()}-", dir=SHARED_MEMORY)
    places, offset = {}, 0
    try:
        with open(fd, "wb") as file:
            for frame in frames:
                places[frame.ident] = {"shared_memory": Path(path).name, "offset": offset}
                offset += file.write(frame.raw)
        yield places
    finally:
        os.unlink(path)


def remove_leftovers():
    """Delete the pixels that killed processes have left in shared memory."""
    for path in SHARED_MEMORY.glob("ninfer-flashcua-*"):
        pid = path.name.split("-")[2]
        if not Path("/proc", pid).exists():
            with contextlib.suppress(OSError):      # another user's
                path.unlink()


class Engine:
    """Persistent connection to a ninfer server."""

    def __init__(self, url, model, key=""):
        self.url = url.rstrip("/")
        self.model = model
        self.headers = {"Authorization": f"Bearer {key}"} if key else {}
        self.context = math.inf     # tokens that the server takes. check() asks for it

    async def __aenter__(self):
        remove_leftovers()
        # ninfer takes 7 ms to accept a connection, so it is kept from one turn to the next.
        # ninfer closes it after 5 idle seconds, so none is used again after 4.
        connector = aiohttp.TCPConnector(keepalive_timeout=4)
        self.http = aiohttp.ClientSession(connector=connector, headers=self.headers)
        return self

    async def __aexit__(self, *error):
        await self.http.close()

    async def check(self):
        """Raise NinferError unless the server has the model, the route and enough context."""
        try:
            async with self.http.get(self.url + "/v1/models") as response:
                await self._raise_for_status(response)
                models = {model["id"]: model for model in (await response.json())["data"]}
            # An empty request is refused, but with another status where the route exists.
            async with self.http.post(self.url + ROUTE, json={}) as response:
                has_route = response.status != 404
        except (aiohttp.ClientError, TimeoutError) as error:
            raise NinferError(f"no ninfer server at {self.url}: {error}") from None

        if self.model not in models:
            raise NinferError(f"{self.url} serves {', '.join(models)}, not {self.model}")
        if not has_route:
            raise NinferError(f"the ninfer server at {self.url} has no {ROUTE}: "
                              "it must be built from the branch flashcua-live (live/README.md)")
        self.context = models[self.model]["max_model_len"]
        if self.context < MIN_CONTEXT:
            raise NinferError(f"the ninfer server at {self.url} takes {self.context} tokens, and a session needs "
                              f"at least {MIN_CONTEXT}: start it with a larger --max-context (live/README.md)")

    async def generate(self, prompt, max_tokens, sampling, thinking, grammar=None):
        """Stream the answer to Context.parts() as deltas.

        The text of an output is what is new: the thought, </think>, then the answer proper. Its
        token_ids are what session.py adds to the history. That is the Answer, once.
        """
        options = {
            "model": self.model,
            "max_tokens": max_tokens,
            "starts_in_reasoning": thinking,
            "stream": True,
            "timings_per_token": True,
            "presence_penalty": 0.0,    # ninfer's default is 1.5 for an answer without a thought
            "frequency_penalty": 0.0,   # the server's own settings can have another value
            **sampling,
        }
        if grammar:
            options["structured_outputs"] = {"grammar": grammar}

        response = await self._ask(options, prompt)
        events = self._events(response)
        answer = Answer(thinking)
        history = [answer]
        try:
            async for event in events:
                text = answer.add(event)
                if not text and not answer.finished:
                    continue
                yield Delta(
                    text=text, token_ids=history,
                    finished=answer.finished,
                    num_cached_tokens=answer.cached_tokens,
                    prompt_tokens=answer.prompt_tokens,
                    answer_tokens=answer.answer_tokens,
                )
                history = []
                if answer.finished:
                    return
            raise NinferError("the answer broke off")
        finally:
            # session.py stops reading when the program is complete. Only the end of the stream is
            # missing then. It brings the tokens and leaves the connection usable, so wait for it.
            program_complete = grammar and not answer.thinking and answer.text.endswith("»")
            if answer.finished or program_complete:
                with contextlib.suppress(TimeoutError, aiohttp.ClientError, NinferError):
                    async with asyncio.timeout(.1):
                        async for event in events:
                            answer.add(event)
            # ninfer cancels a request whose connection is closed. After the end of the stream this does nothing.
            response.close()

    async def _ask(self, options, prompt):
        """The response to a prompt."""
        try:
            return await self._post(options, prompt)
        except NinferError as error:
            if error.status != 409:
                raise
        # 409: ninfer has dropped some of these screenshots to make room for others. Send all again.
        for part in prompt:
            if isinstance(part, session.Frame):
                part.sent = False
        return await self._post(options, prompt)

    async def _post(self, options, prompt):
        """Send a prompt, with the pixels of the screenshots that ninfer does not have yet."""
        new = [part for part in prompt if isinstance(part, session.Frame) and not part.sent]
        with shared_pixels(new) as pixels:
            body = {**options, "prompt": [self._as_json(part, pixels) for part in prompt]}
            # The pixels have been read when the response begins.
            response = await self.http.post(self.url + ROUTE, json=body)
        await self._raise_for_status(response)
        for frame in new:
            frame.sent = True
        return response

    @staticmethod
    def _as_json(part, pixels):
        if isinstance(part, Answer):
            return part.tokens or str(part)
        if isinstance(part, session.Frame):
            image = {"type": "image", "id": part.ident, "width": part.w, "height": part.h}
            if part.ident in pixels:
                image["pixels"] = pixels[part.ident]
            return image
        return part     # text or a mark

    @staticmethod
    async def _raise_for_status(response):
        if response.status != 200:
            said = await response.text()
            raise NinferError(f"ninfer answered {response.status}: {said[:300]}", response.status)

    @staticmethod
    async def _events(response):
        """The JSON objects of an event stream."""
        async for line in response.content:
            if not line.startswith(b"data: {"):
                continue    # an empty line, or [DONE] at the end
            event = json.loads(line.removeprefix(b"data: "))
            if "error" in event:
                raise NinferError(f"ninfer: {event['error']['message']}")
            yield event


@contextlib.asynccontextmanager
async def client(argv=()):
    """The checked Engine for the server that the environment names. Problems with it end the program."""
    # local.sh stops server.py with SIGTERM. End as after an error, so that no pixels stay in shared memory.
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, asyncio.current_task().cancel)
    url = os.environ.get("NINFER_URL", "http://127.0.0.1:8000")
    model = os.environ.get("NINFER_MODEL", "qwen4-35b-a3b")
    try:
        async with Engine(url, model, os.environ.get("NINFER_API_KEY", "")) as engine:
            await engine.check()
            yield engine
    except NinferError as error:
        sys.exit(str(error))
    except asyncio.CancelledError:
        sys.exit()


# ---- the session

class Frames(RGBFrames):
    model = "qwen4"
    tokenizer = PieceTokenizer()

    def tokens(self, w, h):
        # Context.parts inserts the image here. The remote tokenizer expands it.
        return ()


def bind(engine, options, previous=None):
    return Session, Frames(engine)


class Session(session.Session):
    optional_audio = True
    timestamp_logs = True
    context_type = Context

    def __init__(self, engine, link, frames, o):
        super().__init__(engine, link, frames, {**DEFAULTS, **o})
        self.primed_view, self.primed_at = None, 0.0

    def _settings(self):
        super()._settings()
        self.link.send(wire.LOG, wire.ctrl(units=self.units, after_input_ms=self.settle))
        # 2500: the newest screenshot and new words. They and the answer come on top of the history.
        room = self.engine.context - int(self.o.get("max_tokens", 1500)) - 2500
        self.full = min(self.full, room)
        # The grammar allows one event and no words before it.
        self.grammar = GRAMMAR if self.one and not self.words else None
        self.ctx.mark_newest = self.grammar is None

    def _control(self, t, m, **options):
        super()._control(t, m, **options)
        if "did" in m:
            # fresh() stops waiting for the client after a while. While a long text is still being
            # typed, that time starts again with every step.
            self.need_at = now()

    def fresh(self, f):
        """As in session.py, and the program has had time to draw what the last action did."""
        if not super().fresh(f):
            return False
        done = self.done_at.get(self.need)
        return not self.after or done is None or f.t >= done + self.settle - 1     # 1 ms: the times are rounded

    def _frame(self, f, raw):
        last = self.latest
        if last is not None and last.view == f.view:
            # Nothing has changed. ninfer may already have read this picture under its earlier name.
            f.ident, f.sent = last.ident, last.sent
        super()._frame(f, raw)

    def _request(self, ids, at, max_tokens):
        read_ahead = max_tokens == 1
        if read_ahead:
            self.ctx.marks.add(len(ids))
        return self.engine.generate(
            self.ctx.parts(ids, at), max_tokens, self.sample,
            thinking=self.ctx.effort != "off",
            grammar=None if read_ahead else self.grammar)

    async def _prefetch(self):
        pass    # ninfer keeps its state at the marks. Nothing has to be read ahead for that.

    async def prime(self, f):
        """As in session.py, but sparingly."""
        if f.view == self.primed_view or now() - self.primed_at < PRIME_INTERVAL:
            self.primed = f.n
            return
        self.primed_view, self.primed_at = f.view, now()
        c = self.ctx
        if c.shown(c.cut) > self.keep[1] // 2:
            # Collapsing changes the start of the prompt. ninfer then reads all of it again, for up
            # to two seconds in a long session. Do it now, while nobody waits.
            c.cut, c.full_from = self._cut(), len(c.turns)
        try:
            await super().prime(f)
        except (NinferError, aiohttp.ClientError, TimeoutError) as error:
            # If ninfer is really gone, the next turn will say so.
            print(f"picture {f.n} was not read ahead: {error}", flush=True)

    def _cut(self):
        """Where the history starts after a collapse."""
        cut = self.ctx.cut
        while self.ctx.shown(cut) > self.keep[0]:
            cut += 1
        return cut

    async def turn(self, f):
        if f is not None and "keep" not in self.o:
            self.keep = KEEP_SCREENSHOTS, self._most_screenshots(f)
        await super().turn(f)
        self._drop_pixels()

    def _most_screenshots(self, f):
        """The number of screenshots at which the oldest are collapsed, so that ninfer takes the prompt."""
        small = image_tokens(*(self.small or (f.w, f.h)))
        full = image_tokens(f.w, f.h) * (self.full_keep + 1)
        # They are only counted when a batch becomes small. Until then, another batch can come.
        return (MAX_IMAGE_TOKENS - full) // small - self.full_keep

    def _drop_pixels(self):
        """Forget the pixels that no prompt will show again. ninfer may ask for any of the others."""
        c = self.ctx
        for i, turn in enumerate(c.turns):
            collapsed = i < c.cut
            became_small = turn.small is not None and i < c.full_from
            if turn.frame is not None and (collapsed or became_small):
                turn.frame.raw = None
            if turn.small is not None and collapsed:
                turn.small.raw = None
