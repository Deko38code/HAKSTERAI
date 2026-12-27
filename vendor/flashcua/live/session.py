"""One live session: frames, sentences and actions between the app and the engine.

V runs on every frame the moment it arrives. P starts when there is a new frame and the previous action is written; A is sent as it is written.
A sentence goes in whole: with the next frame after an action, or, if it comes while P runs, right after that frame (P's answer is dropped).
"""
import asyncio
import dataclasses
import functools
import json
import re
import threading
import time
import zlib
from collections import OrderedDict

import models
import wire
from models.common import NOTHING

now = lambda: time.perf_counter() * 1e3


FULL = 115000           # tokens of context at which it is shortened (the engine takes 131,072)
# Preserve tokenizer copies across reloads between sessions.
DUMP_TOK = globals().get("DUMP_TOK", {})
KEEP = (120, 240)       # screenshots in the context: at 240 all but 120 are collapsed (before FULL: that cut is prepared ahead, FULL's is not). Only the newest is full size; the ones before it are small (options "small", 220 tokens at 640x352)


OPEN, CLOSE = "「『《〈", "」』》〉"
EVENTS = ("click", "right", "middle", "double", "triple", "move", "drag", "scroll", "key", "keydown", "keyup", "mousedown", "mouseup", "type", "answer", "pause", "noop", "done", "fail", "point", "note", "mark", "arrow", "clear")
DRAW = ("point", "note", "mark", "arrow", "clear")             # on top of the screen, for the user (the Mac's overlay); not in the screenshots


LOOK = ("noop", "pause", "wait")


def closing(answer):
    """An answer in which no program was found: "done", if it says so at its end; "sentence", if it only speaks; "" if there is something like a command in it, or nothing at all."""
    if "«" in answer or not answer.strip(): return ""
    if re.search(r"\bdone!\W*$", answer): return "done"
    return "" if re.search(r"[A-Za-z_]{2,}![\w\"'(+-]|\b(" + "|".join(EVENTS + LOOK) + r")!", answer) else "sentence"


def program(answer, over, one=False):
    """-> the answer with its programs in « », and whether it ends here. The same program in other brackets is still one, and so is a line that begins with an event; what is inside
    strings stays as it is. One answer, one program: what follows the first is for the next screenshot. A program ends where it wants to wait or look, and after something that is no event: what follows was meant for a later screen, or builds on what was not done.
    Called again and again while the answer grows: what it has returned once never changes, so what cannot be judged yet is held back."""
    def event(rest):                                                                    # does an event begin here? None: cannot be told yet
        m = re.match(r"[ \t]*([a-z]*)(!?)", rest); name = m[1]
        if m[2]: return name in EVENTS
        return None if not over and m.end() == len(rest) and any(e.startswith(name) for e in EVENTS) else False
    out, inside, quoted, line, k, forgot, slashed, marks = [], "", False, True, 0, False, False, 0                               # inside: "" no, "«" in brackets, "-" a line without any
    begins = first = last = False                                                       # an event begins here; it is the program's first; it is the last one that counts
    while k < len(answer):
        ch = answer[k]
        if inside and not quoted and begins:
            m = re.match(r"\s*([A-Za-z_]*)(!?)", answer[k:]); whole = m[2] or k + m.end() < len(answer)
            if not whole and not over: break
            begins = False
            if inside == "<" and not first and not (m[2] and m[1] in EVENTS + LOOK): out.append("»"); return "".join(out), True      # (the > was its end)
            if m[1] in LOOK and whole: out.append("noop!»" if first else "»"); return "".join(out), True
            if not first: out.append(">")
            first, last = False, bool(m[1]) and whole and not (m[2] and m[1] in EVENTS)
            out.append(answer[k:k + m.end()]); k += m.end(); continue
        if not inside:
            if ch == "«": inside = "«"; begins = first = True
            elif ch in OPEN or (line and not ch.isspace()):
                mark = re.match(r"(?:[^\w\s\"«]{1,3}[ \t]*)?", answer[k:])[0] if line else ch; e = event(answer[k + len(mark):])      # any other mark in front of an event, at the beginning of a line, stands for «
                if e is None: break
                if e: inside = "«" if ch in OPEN else "<" if mark else "-"; begins = first = True; out.append("«"); k += len(mark); continue
            line = ch == "\n" or (line and ch.isspace())
        elif quoted:
            if ch == "\\":
                if k + 1 == len(answer) and not over: break
                if slashed and answer[k + 1:k + 2] == '"': out.append('"'); quoted = slashed = False; k += 2; continue
                out.append(answer[k:k + 2]); k += 2; continue
            if ch == "«": marks += 1; out.append("\\u00ab"); k += 1; continue               # quotation marks of the text itself, « so » or »so«: passed on in RIL's own way of writing them
            if ch == "»":
                if not marks and k + 1 == len(answer) and not over: break
                if marks or answer[k + 1:k + 2] not in ("", ">", "\n", "«", "<"): marks = max(0, marks - 1); out.append("\\u00bb"); k += 1; continue
                out.append('"»'); return "".join(out), True                               # else the closing quote was forgotten (one typed text in ten, once)
            if ch == ">":                                                               # the same before the next event: type!"text>key!return
                e = event(answer[k + 1:])
                if e is None: break
                if e: out.append('"'); quoted, forgot = False, True; continue
            quoted = ch != '"'
        elif ch == "\\" and (k + 1 == len(answer) or answer[k + 1] == '"'):                # type!\"text\" - quotes all the same
            if k + 1 == len(answer):
                if not over: break
                k += 1; continue
            out.append('"'); quoted = slashed = True; marks = 0; k += 2; continue
        elif ch == '"':
            if forgot and answer[k - 1] not in "!,": k += 1; continue                     # (there it is, too late)
            quoted = True; marks = 0
        elif ch == "!" and (answer[k - 1].isdigit() or answer[k - 1] in '")'): k += 1; continue        # click!10,20! - a stray one after the values; it never means anything there
        elif ch == ">":
            if last or one: out.append("»"); return "".join(out), True                  # one: only one event at a time (the user's rule, 2026-12-17)
            begins = True; k += 1; continue                                             # (the > is written once it is known that the next event counts)
        elif ch == "»" or ch in CLOSE:
            out.append("»"); return "".join(out), True
        elif inside in ("-", "<") and ch == "\n" or inside == "<" and ch in "<]}`›": out.append("»"); return "".join(out), True
        out.append(ch); k += 1
    return "".join(out) + (('"' if quoted else "") + "»" if over and inside and not first else ""), False      # (never left open: the app would wait for the rest and say nothing)


@dataclasses.dataclass
class Frame:
    n: int; t: float; w: int; h: int; acted: int; ident: str; item: object; at: float; view: int = 0; pointer: tuple = None; sent: bool = False; raw: object = None


@dataclasses.dataclass
class Turn:
    frame: Frame | None; say: str; reply: list; stamp: str = ""; small: Frame | None = None


class Context:
    """The conversation as tokens, in the model's own format. `cut`: turns before it show their screenshot as collapsed."""

    def __init__(self, frames):
        self.fr = frames
        self.tok = frames.tokenizer
        self.enc = lambda s: self.tok.encode(s, add_special_tokens=False)
        self.turns, self.cut, self.full_from = [], 0, 0
        self.calls = False

    def start(self, system, words=False, format="qwen4", role="tool", effort="off"):
        # Cache text only, never frames. A new timestamp makes each screenshot unique.
        self._words = functools.lru_cache(maxsize=4096)(self._encode_words)
        self.format, self.words, self.effort = format, words, effort
        self.lead = "" if words or effort != "off" else "«"
        self.htail = None
        self.style = models.PROFILES.get(format, models.qwen)
        self.style.start(self, system, role)
        self.normalize = getattr(self.style, "action", None)
        self.point = getattr(self.style, "POINT", "{},{}")

    def shown(self, cut): return sum(x.frame is not None for x in self.turns[cut:])

    def length(self):
        """Token count of the retained history, including text on collapsed screenshots."""
        return len(self.head) + sum(map(self.turn_length, range(len(self.turns))))

    def turn_length(self, i):
        x, f = self.turns[i], self.pic(i)
        count = len(self._words(i == 0, f is not None, x.say, x.stamp))
        count += len(self.tail if self.htail is None else self.htail) + len(x.reply) + len(self.nl)
        if f is None: return count
        if i < self.cut: return count + len(self.gone[i == 0])
        return count + len(self.open[i == 0]) + len(self.fr.tokens(f.w, f.h)) + len(self.close)

    def _encode_words(self, first, picture, say, stamp):
        ids = self.enc(self.style.words(self, first, picture, say, stamp))
        return ids if picture else self.enc(self.user) + ids

    def answer(self, text):
        return self.lead + text if self.effort == "off" else text.partition(self.mark)[2]

    def action(self, text, finished, one):
        answer = self.answer(text)
        if self.normalize:
            answer = self.normalize(self, answer, finished)
        return program(answer, finished, one)

    def pic(self, i, small_all=False):
        """the screenshot of turn i as the history shows it: small before `full_from` (the batch size is full_keep), full after"""
        x = self.turns[i]; return x.small if x.small is not None and (small_all or i < self.full_from) else x.frame

    def prompt(self, upto, cut, frame=None, say="", stamp="", tail=True, small_all=False):
        """-> tokens, [(offset, frame)], where the last screenshot ends: the first `upto` turns and, if `tail`, the turn that is to be answered"""
        ids, at, seen = list(self.head), [], 0
        def turn(i, f, say, stamp, shown, last=False):
            nonlocal seen
            if f is not None:
                if shown: ids.extend(self.open[i == 0]); at.append((len(ids), f)); ids.extend(self.fr.tokens(f.w, f.h)); ids.extend(self.close); seen = len(ids)
                else: ids.extend(self.gone[i == 0])
            ids.extend(self._words(i == 0, f is not None, say, stamp))
            ids.extend(self.tail if last or self.htail is None else self.htail)
        for i, x in enumerate(self.turns[:upto]): turn(i, self.pic(i, small_all), x.say, x.stamp, i >= cut); ids.extend(x.reply); ids.extend(self.nl)
        if tail: turn(upto, frame, say, stamp, True, True)
        return ids, at, seen


class Session:
    optional_audio = False
    timestamp_logs = False
    context_type = Context

    def __init__(self, engine, link, frames, o):
        self.engine, self.link, self.frames, self.o, self.loop = engine, link, frames, o, asyncio.get_running_loop()
        self.ctx = self.context_type(frames)
        self.latest = None; self.used = -1; self.said = []; self.wake = asyncio.Event(); self.closed = False; self.resting = True; self.prose = 0; self.hold = 0.0
        self.acts = []; self.n = 0; self.name = f"live{time.time_ns():x}"; self.pix = None; self.log = []; self.nreq = 0; self.next = None; self.settle = float(o.get("settle_ms", 0))
        self.base = (0, 0.0); self.errors = {}; self.dumping = []; self.ahead_done = None; self.shrunk = None; self.gaps = []; self.prime_ms = 60.0; self.last_end = 0.0
        if id(self.ctx.tok) not in DUMP_TOK: import copy; DUMP_TOK[id(self.ctx.tok)] = copy.deepcopy(self.ctx.tok)     # (the dump decodes in a thread: a tokenizer of its own)
        self.pressed = []                                                                  # what keydown! and mousedown! hold down now, for the screenshots to say
        self.done_at = OrderedDict()  # action number -> completion time on the client's clock
        self.utc_base_ms = None  # Unix milliseconds at zero on the client's monotonic clock
        self.need, self.need_at, self.after = 0, 0.0, bool(o.get("after_action", True))   # after_action: P waits for a frame taken after the last action was carried out
        self.since = None                                                                  # the action the elapsed time counts from, while the newest answers had no program (else: need)
        self._settings(); self.film, self.lost, self.have, self.resyncs = None, False, wire.NONE, 0; self.primed = -1; self.early = []; self.busy, self.held = False, None; self.view = 0
        self.sentences = []; threading.Thread(target=self._receive, daemon=True).start()

    @classmethod
    async def warm(cls, engine, frames, sizes, options, quiet):
        """Run short synthetic turns to warm the vision and generation paths."""
        import numpy as np
        for w, h in sizes:
            frames.tokens(w, h)
            s = cls(engine, quiet, frames, {"max_tokens": 24, "sizes": [[w, h]]})
            s._say(0, 0, "Click the middle of the screen, then type a long greeting.")
            r = np.random.default_rng(0)
            tiles = r.integers(0, 255, (-(-h // 32), -(-w // 32), 3), np.uint8)
            base = np.ascontiguousarray(tiles.repeat(32, 0).repeat(32, 1)[:h, :w])
            task = asyncio.create_task(s.run())
            try:
                for n in range(12):
                    base[:32 * (n + 1)] = n * 20
                    body = wire.whole(bytearray(base.tobytes()))
                    s._pixels(now(), wire.frame(n, 0, wire.NONE, w, h, 0, body))
                    await asyncio.sleep(.25)
                    s.resting = False
            finally:
                s.closed = True
                s.wake.set()
                await task
            turns = [x for x in s.log if "first" in x]
            times = ", ".join(f"{x['first'] - (x['got'] or x['p']):.0f}" for x in turns)
            print(f"warm-up {w}x{h}: {len(turns)} turns, first token after the frame: {times} ms", flush=True)

    def _history_settings(self, shots):
        # Options can change within a session. Preserve the history and its
        # resolution boundary, but recompute prefixes for the new prompt.
        self.next = self.shrunk = self.ahead_done = None
        o = self.o
        self.keep = tuple(o.get("keep", KEEP))
        self.full = int(o.get("full", FULL))
        self.shots = int(o.get("shots", shots))
        self.full_keep = int(o.get("full_keep", 16))
        self.one = bool(o.get("one", True))
        self.keep_waits = bool(o.get("keep_waits", True))
        self.small = tuple(o.get("small", models.PROFILES[self.frames.model].SMALL)) or None
        if self.small:
            self.frames.tokens(*self.small)

    def _settings(self):
        o, model = self.o, self.frames.model
        self._history_settings(models.PROFILES[model].SHOTS)
        self.words = bool(o.get("words", False))
        self.settle = float(o.get("settle_ms", 0))
        self.timing = bool(o.get("timing", True))
        self.sample = {**models.PROFILES[model].SAMPLING, **o.get("sampling", {})}
        t = self.ctx.enc("<tool_call>")
        self.never = {t[0]: -100.0} if len(t) == 1 and o.get("ban", True) else None
        self.units = models.configure(self.ctx, model, o)
        self.link.send(wire.LOG, wire.ctrl(units=self.units))

    # ---- what arrives (its own thread; everything that touches the engine is handed to the loop)
    def _receive(self):
        try:
            while not self.closed:
                m = self.link.recv(200)
                if m is None: continue
                t = now(); kind, b = m
                if kind == wire.FRAME: self._pixels(t, b)
                elif kind == wire.SAY: self.loop.call_soon_threadsafe(self._say, t, *wire.parse_say(b))
                elif kind == wire.CTRL: self.loop.call_soon_threadsafe(self._ctrl, t, b)
                elif kind == wire.AUDIO:
                    self.early.append((t, b)); h = self.o.get("audio")               # (kept until the speech process is attached)
                    if h:
                        for x in self.early: h(*x)
                        self.early.clear()
                    elif len(self.early) > 1000: self.early.pop(0)
        except ConnectionError: pass
        except Exception:
            import traceback; traceback.print_exc()
        self.closed = True
        try: self.loop.call_soon_threadsafe(self.wake.set)
        except RuntimeError: pass

    def _pixels(self, t, b):
        n, t_cap, base, w, h, acted, px, py, body = wire.parse_frame(b)
        key = f"{self.name}-{n}"
        raw = self._decode(t, n, base, w, h, body, key)
        if raw is None: return
        f = Frame(n, t_cap, w, h, acted, key, self.frames.item(w, h, raw), t, self.view, None if px == wire.OFF else (px, py), raw=raw if self.frames.raw else None); self.loop.call_soon_threadsafe(self._frame, f, raw)

    def _decode(self, t, n, base, w, h, body, key):
        header = bytes(body[:4])
        whole = header == b"KEY1" or (header == b"H265" and len(body) > 4 and body[4] and base == wire.NONE)
        if self.lost and not whole: return                                          # a fresh picture is on its way; nothing is done on a doubtful one
        try:
            if header == b"H265":
                if len(body) < 5:
                    raise wire.OutOfStep(f"frame {n}: incomplete video header")
                if self.film is None or body[4]: self.film = wire.Film()
                raw = self.frames.buffer(w * h * 3); self.film.apply(body, self.pix if not whole and self.pix is not None and len(self.pix) == w * h * 3 else None, w, h, raw)
            elif whole:
                pixels = zlib.decompress(body[4:])
                if len(pixels) != w * h * 3:
                    raise wire.OutOfStep(f"frame {n}: wrong size for {w}x{h} RGB")
                raw = self.frames.buffer(len(pixels))
                raw[:] = pixels
            elif not body:
                if self.pix is None or len(self.pix) != w * h * 3:
                    raise wire.OutOfStep(f"frame {n}: no matching base")
                raw = self.pix
            else: raw = self.frames.delta(f"{self.name}-{base}", w, h, bytes(body))
            if base not in (wire.NONE, self.have): raise wire.OutOfStep(f"frame {n} builds on {base}, here is {self.have}")
        except (wire.OutOfStep, ValueError, zlib.error) as e:
            print(f"picture {n}: {e}; asking for a fresh one", flush=True); self.lost = True; self.film = None; self.resyncs += 1; self.link.send(wire.LOG, wire.ctrl(resync=n, why=str(e))); return
        self.lost, self.have = False, n
        self.frames.store(key, w, h, raw); self.pix = raw
        self.view += len(body) > 0
        if len(body) > 20000: self.link.send(wire.LOG, wire.ctrl(seen=[n, t, now()]))
        return raw

    def _frame(self, f, raw):
        # V on every frame. One GPU queue still: while P or A runs it waits for their end, where it costs the action nothing and the next P starts at the same moment.
        self.latest = f; self.held = (f, raw)
        act = self._timed()
        if f.acted >= act and self.base[0] != act: self.base = (act, f.t)
        if not self.busy or self.o.get("v_along"): self.loop.call_soon(self._see)                               # (after everything that has arrived: of several frames only the newest counts)
        self.wake.set()

    def _see(self):
        """Backends with a separate vision pass can start it here."""
        self.held = None

    def _say(self, t, t_mac, text): self.said.append(text.strip()); self.sentences.append((t, t_mac)); self.resting = False; self.hold = 0; self.wake.set()

    def heard(self, m):
        """a sentence from ears.py"""
        self.link.send(wire.LOG, wire.ctrl(heard=m["sentence"], last=m["last"], end=m["end"])); self.log.append(dict(m, got=now())); self._say(now(), m["end"], m["sentence"])

    def _ctrl(self, t, b):
        self._control(t, json.loads(b))

    def _control(self, t, m):
        if "utc_base_ms" in m: self.utc_base_ms = m["utc_base_ms"]
        if "clock" in m: self.utc_base_ms = m["clock"]  # also sent by older clients after a ping
        if "ping" in m: self.link.send(wire.LOG, wire.ctrl(pong=m["ping"], at=now()))
        if "stop" in m: self.resting = True; self.said.clear(); self.stopped = True; self.pressed = []     # (the Mac lets go of everything held and takes the drawings away)
        if "after_action" in m: self.after = bool(m["after_action"])
        if "error" in m: self.errors.setdefault(m["act"], []).append(m["error"])
        if "clock" in m or "did" in m: self.log.append(dict(m, at=now()))             # the Mac's clocks, and when it carried out each step (viewer.py)
        if "did" in m and "done" in m:
            n = int(m["did"])
            self.done_at[n] = max(float(m["done"]), self.done_at.get(n, 0.0))
            if len(self.done_at) > 1000:
                # Waits have their own receipts but still time the last input.
                keep = self._timed()
                oldest = next(k for k in self.done_at if k != keep)
                del self.done_at[oldest]
        if "options" in m: self.o.update(m["options"]); self._settings()
        if "settle_ms" in m: self.settle = float(m["settle_ms"])
        self.wake.set()

    # ---- the loop
    def fresh(self, f):
        """Is there a frame to act on: one not used yet, and taken after the last action was carried out?"""
        return f is not None and f.n > self.used and (not self.after or f.acted >= self.need or now() - self.need_at > 1500)

    def _select_turn(self, f, t, fresh):
        if f is None or (self.resting and not self.said) or (not fresh and not self.said) or (t < self.hold and not self.said):
            return False, None
        return True, f if fresh else None

    async def run(self):
        while not self.closed:
            f, t = self.latest, now(); fresh = self.fresh(f)
            if self.o.get("prime", True) and self.resting and not self.said and f is not None and f.n > self.primed and not self.held: await self.prime(f); continue
            ready, frame = self._select_turn(f, t, fresh)
            if not ready:
                self.wake.clear()
                try: await asyncio.wait_for(self.wake.wait(), max(.001, (self.hold - t) / 1e3) if t < self.hold and fresh and not self.resting else .5)
                except asyncio.TimeoutError: pass
                continue
            self.busy = True
            if fresh and self.last_end: self.gaps = (self.gaps + [f.at - self.last_end])[-8:]      # (how long the GPU sits idle between turns)
            try: await self.turn(frame)
            finally: self.busy = False; self._see(); self.last_end = now()
            await self._prefetch()

    async def _prefetch(self):
        await self.shrink_ahead()
        await self.prepare()

    def _timed(self):
        """The last action that had a program. An answer without one carries nothing out, so it does not restart the clock."""
        return self.need if self.since is None else self.since

    def _capture_time(self, f):
        if self.utc_base_ms is None or not self.o.get("timing", True): return ""
        seconds, ms = divmod(int(self.utc_base_ms + f.t), 1000)
        return time.strftime("Captured at %Y-%m-%d %H:%M:%S", time.gmtime(seconds)) + f".{ms:03d} UTC"

    def stamp(self, f):
        if f is None: return ""
        return "\n".join(filter(None, (self._capture_time(f), self._action_status(f))))

    def _action_status(self, f):
        x, y = (f.pointer[0] * self.units[0] // 999, f.pointer[1] * self.units[1] // 999) if f.pointer else (0, 0)
        at = f"The pointer is at {self.ctx.point.format(x, y)}." if f.pointer else ""
        if not self.timing or not self.need: return at
        act = self._timed()
        if f.acted < act: return f"Taken before your last action was carried out. {at}".strip()
        if self.base[0] != act: self.base = (act, f.t)
        e = self.errors.get(self.need)
        held = f" Held down: {', '.join(self.pressed)}." if self.pressed else ""
        # Use the client clock for both events. Without a matching completion
        # time, estimate from the first post-action capture plus 50 ms.
        d = self.done_at.get(act); age = max(0.0, (f.t - d) / 1e3) if d is not None and f.t >= d - 50 else (f.t - self.base[1]) / 1e3 + .05
        taken = f"Taken {age:.2f} s after your last action.{held}" if act else ""            # (no action yet: only that the answer had no program)
        return (taken + (NOTHING if e == [NOTHING] else f" Error in it: {'; '.join(e)}. It and what came after it was not carried out." if e else "") + (f" {at}" if at else "")).strip()

    async def prime(self, f):
        """Nothing to do: P runs on every frame all the same, so that a sentence finds the newest screen already read and only has to be added to it."""
        self.primed = f.n; c = self.ctx; self.busy = True
        try:
            ids, at, seen = c.prompt(len(c.turns), c.cut, f)
            async for _ in self._request(ids[:seen], at, 1): pass
        finally: self.busy = False; self._see()

    def _request(self, ids, at, max_tokens):
        """Return a closable async stream of text and token deltas for this prompt."""
        raise NotImplementedError

    def _send(self):
        self.link.send(wire.TOKENS, wire.tokens([(n, f, fin, t.encode()) for n, f, fin, t in self.acts[-3:]]))

    def _track_held(self, command):
        for m in re.finditer(r"(?:^|[>«])\s*(keydown|keyup|mousedown|mouseup|done|fail)!([^>»]*)", command):    # what is held down from now on
            keys = [k.strip().strip('"').lower() for k in m[2].split(",") if k.strip()]
            if m[1] == "keydown": self.pressed += [k for k in keys if k not in self.pressed]
            elif m[1] == "keyup": self.pressed = [k for k in self.pressed if k == "the mouse button" or (keys and k not in keys)]
            elif m[1] == "mousedown": self.pressed = [k for k in self.pressed if k != "the mouse button"] + ["the mouse button"]
            elif m[1] == "mouseup": self.pressed = [k for k in self.pressed if k != "the mouse button"]
            else: self.pressed = []

    def _compact_history(self):
        c = self.ctx
        n_img = c.shown(c.cut); full = sum(c.turns[i].small is not None for i in range(c.full_from, len(c.turns)))
        if full >= self.full_keep:                                                      # the full screenshots in the history become small, all at once
            c.full_from = len(c.turns)
            if n_img >= self.keep[1]: c.cut = self._cut(); self.next = None                  # (prepared in the gaps, so the prefix is already in the cache)
        if c.length() > self.full:                                                           # many small turns: the oldest go, except what the user said
            c.cut = self._cut(); self.next = None
            size = c.length()
            for floor in (self.keep[0], 1):                                                  # (long turns, too few to go by the floor: it gives way, or the engine's limit is reached)
                k = 0
                while size > self.full // 2 and k < len(c.turns) - floor:
                    if c.turns[k].say: k += 1
                    else:
                        size -= c.turn_length(k)
                        del c.turns[k]
                        c.cut -= k < c.cut
                        c.full_from -= k < c.full_from
                        if k == 0: size = c.length()  # The new first turn can have a different prefix.
                if size <= self.full: break

    async def turn(self, f):
        c = self.ctx; say = " ".join(self.said); heard = list(self.sentences); self.said.clear(); self.sentences.clear(); self.stopped = False
        if f is not None: self.used = f.n
        small = None
        if f is not None and self.small and f.item is not None:
            # A cached frame can release its item while the thumbnail is being made.
            small = self.loop.run_in_executor(None, self._shrink, f, f.item)
        self._compact_history()
        if self.shots:
            # A text-only follow-up still needs the newest screenshot.
            k, cut = int(f is not None), len(c.turns)
            while cut > c.cut and k < self.shots:
                cut -= 1
                k += c.turns[cut].frame is not None
            c.cut = cut
        t_turn = now()
        if self.o.get("ahead", True) and c.full_from == len(c.turns) and not self.shots: await self.ahead()
        await self._generate_turn(f, say, heard, small, t_turn)

    async def _generate_turn(self, f, say, heard, small, t_turn):
        c, redo = self.ctx, 0
        while True:
            t_p = now(); stamp = self.stamp(f); ids, at, _ = c.prompt(len(c.turns), c.cut, f, say, stamp); gen = self._request(ids, at, int(self.o.get("max_tokens", 1500))); text, toks, t_first, again = "", [], 0, False
            async for out in gen:
                if not t_first:
                    if self.said: say = " ".join([say, *self.said]).strip(); heard += self.sentences; self.said.clear(); self.sentences.clear(); again = True; break
                    t_first = now(); cached = out.num_cached_tokens; self.n += 1; self.acts.append([self.n, f.n if f else self.used, False, c.lead]); act = self.acts[-1]; del self.acts[:-4]
                text += out.text
                toks.extend(out.token_ids)
                act[3], ends = c.action(text, out.finished, self.one)
                act[2] = out.finished; self._send()
                if self.stopped or ends: break
            await gen.aclose()
            if not again: break
            redo += 1
        # Only a sentence, no program: it speaks to the user. Once it may have forgotten the program, and is told so; twice in a row it means that it has finished.
        # An answer with anything like a command in it is never that: it wants to go on, and only its form was wrong.
        kind = "" if self.stopped else closing(act[3]); self.prose = self.prose + 1 if kind == "sentence" else 0
        if kind == "done" or self.prose == 2: act[3] = act[3].rstrip() + "\n«done!»"; self.prose = 0
        act[2] = True; self._send(); t_end = now(); body = act[3].partition("«")[2].strip(); thought = text.partition(c.mark)[0] if c.effort != "off" else ""
        if not toks or toks[-1] != c.end: toks.append(c.end)
        made = len(toks) if out.answer_tokens is None else out.answer_tokens
        thought, toks = c.style.reply(c, act[3], thought, c.answer(text), toks)
        if "«" not in act[3]: self.errors.setdefault(self.n, []).append(NOTHING)
        idle = body == "noop!»"; evs = re.findall(r'(?:^|>)\s*([a-z]+)!((?:"[^"]*"|[^>»"])*)', body)
        draw = bool(evs) and all(n in DRAW for n, _ in evs)                                 # (drawings change nothing in the screenshots: no waiting for them)
        self._track_held("«" + body)
        if not idle and not draw:
            # The next frame still waits for this answer's acknowledgment. Only
            # an answer with a program restarts the elapsed time.
            if "«" in act[3]: self.since = None
            elif self.since is None: self.since = self.need
            self.need, self.need_at = self.n, t_end
        if not idle or say or self.keep_waits: c.turns.append(Turn(f, say, toks, stamp, await small if small else None))   # a wait stays too (what it saw while waiting is remembered); the screenshot in it from now on small
        if re.search(r"(^|[>«])(done|fail|answer)!", "«" + body): self.resting = True
        self.hold = t_end + (0 if idle else self.settle)                               # (a pause!, should one come, holds nothing up: the next picture is there in a moment anyway)
        rec = dict(start=t_turn, cached=cached, cut=c.cut, est=c.length(), n=self.n, frame=f.n if f else None, t_cap=f.t if f else None, got=f.at if f else None, v=getattr(f, "v", None), p=t_p, first=t_first, end=t_end, text=act[3], thought=thought, tokens=made, prompt=len(ids) if out.prompt_tokens is None else out.prompt_tokens, say=say, stamp=stamp, heard=heard, redo=redo, rtt=self.link.rtt())
        if self.o.get("dump", True): self.dumping.append(self.loop.run_in_executor(None, lambda r=rec, ids=ids, f=f: r.update(self._dump(ids, f))))     # (beside the loop; the session waits for it at its end)
        self.log.append(rec); self.link.send(wire.LOG, wire.ctrl(turn={k: v for k, v in rec.items() if k not in ("jpg", "asked")}))

    def _shrink(self, f, item):
        """The screenshot as it stays in the history: small. (a thread of its own, while the turn runs)"""
        from PIL import Image
        W, H = self.small; im = Image.frombytes("RGB", (f.w, f.h), bytes(f.raw) if f.raw is not None else self.frames.rgb(item)).resize((W, H), Image.BILINEAR, reducing_gap=2.0)
        b = bytearray(im.tobytes()); return dataclasses.replace(f, w=W, h=H, ident=f.ident + "-s", item=self.frames.item(W, H, b), sent=False, raw=b if f.raw is not None else None)

    def _dump(self, ids, f):
        """For looking into it: the prompt as text and the newest screenshot as the model gets them."""
        import base64, io
        from PIL import Image
        import numpy as np
        pad = self.ctx.pad; a = np.asarray(ids); keep = np.ones(len(a), bool); keep[1:] = ~((a[1:] == pad) & (a[:-1] == pad))
        d = dict(asked=DUMP_TOK[id(self.ctx.tok)].decode(a[keep].tolist()))
        if f is not None: b = io.BytesIO(); px = bytes(f.raw) if f.raw is not None else self.frames.rgb(f.item); Image.frombytes("RGB", (f.w, f.h), px).save(b, "JPEG", quality=80); d["jpg"] = base64.b64encode(b.getvalue()).decode()
        return d

    # ---- the context after the next collapse, built ahead in the idle part of a tick, one screenshot at a time
    def _cut(self):
        """where the next collapse puts the cut: self.keep[1] - self.keep[0] screenshots on from the present one (the same as prepare() builds ahead)"""
        c, k, cut = self.ctx, 0, self.ctx.cut
        while cut < len(c.turns) and k < self.keep[1] - self.keep[0]: k += c.turns[cut].frame is not None; cut += 1
        return cut

    async def ahead(self):
        """The history up to where the newest screenshot goes, read as a request of its own: the linear-attention layers keep their state only where a
        prefill ends, and the next turn changes the context right there (its screenshot before is made small). So the next turn reads only what is new."""
        c = self.ctx
        if not c.turns or self.ahead_done == (len(c.turns), c.cut): return
        ids, at, _ = c.prompt(len(c.turns), c.cut, tail=False); self.ahead_done = (len(c.turns), c.cut)
        async for _ in self._request(ids, at, 1): pass

    async def shrink_ahead(self):
        """Prepare the next small-image prefix in groups of four turns.

        Use the trailing median gap and the measured prefill time to decide
        whether to start another group. The foreground turn commits the cut.
        """
        c = self.ctx; n = len(c.turns); full = sum(c.turns[i].small is not None for i in range(c.full_from, n))
        if not self.o.get("shrink_ahead", True) or self.shots or not full or self.said or self.fresh(self.latest): return     # (a frame is waiting: later; shots: the history's screenshots are collapsed anyway)
        if len(self.gaps) < 3 or sorted(self.gaps)[len(self.gaps) // 2] < self.prime_ms: return                 # only where the GPU would sit idle: else the next turn waits for it
        key = (c.full_from, c.cut)
        if self.shrunk is None or self.shrunk[0] != key: self.shrunk = (key, c.full_from)
        if n - self.shrunk[1] < 4 and not (full >= self.full_keep and n > self.shrunk[1]): return               # (and what is left, just before they are made small)
        ids, at, _ = c.prompt(n, c.cut, tail=False, small_all=True); t = now()
        async for _ in self._request(ids, at, 1): pass
        self.shrunk = (key, n); self.log.append(dict(shrunk=n, at=t, ms=now() - t)); self.prime_ms = .7 * self.prime_ms + .3 * (now() - t)
        if full >= self.full_keep: self.ahead_done = (n, c.cut)                       # (the next turn makes them small: what ahead() would read is read)

    async def prepare(self):
        c = self.ctx
        shown = c.shown(c.cut)
        if shown <= self.keep[1] - self.keep[0] or self.said: return
        if self.fresh(self.latest): return                              # a frame is waiting: later (what is not ready at the cut, the turn reads itself)
        # where the cut will be then
        k, cut = 0, c.cut
        while cut < len(c.turns) and k < self.keep[1] - self.keep[0]: k += c.turns[cut].frame is not None; cut += 1
        if self.next is None or self.next[0] != cut: self.next = (cut, cut)
        done = self.next[1]
        if done >= len(c.turns): return
        upto = min(len(c.turns), done + 4); ids, at, _ = c.prompt(upto, cut, tail=False, small_all=True); t = now()       # (4 turns at a time, in the gaps: about as quick as one)
        async for _ in self._request(ids, at, 1): pass
        self.next = (cut, upto); self.log.append(dict(prepared=upto, cut=cut, at=t, ms=now() - t))
