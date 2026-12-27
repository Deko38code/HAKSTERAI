"""DeepSeek Live with native DSML actions and screenshot requests."""
import dataclasses
import uuid
from pathlib import Path

import torch

import session
from backends import vllm
import wire
from session import Turn, now
from . import compact_dsml as ds


def ds_patches(raw, w, h, gh, gw, rh, rw, oy, ox, dtype):
    """Match DeepSeek's ImageOps.pad and row-major RGB patch order exactly."""
    from PIL import Image
    import numpy as np
    image = Image.frombytes("RGB", (w, h), raw)
    if (rw, rh) != (w, h):
        image = image.resize((rw, rh), Image.Resampling.BICUBIC)
    if (rw, rh) != (gw, gh):
        padded = Image.new("RGB", (gw, gh), (127, 127, 127))
        padded.paste(image, (ox, oy))
        image = padded
    rgb = np.asarray(image, dtype=np.uint8)
    patches = rgb.reshape(gh // 14, 14, gw // 14, 14, 3).transpose(0, 2, 4, 1, 3)
    out = torch.from_numpy(np.ascontiguousarray(patches.reshape(-1, 3, 14, 14)))
    return out if dtype == torch.uint8 else ((out.float() / 255 - 0.5) / 0.5).to(dtype)


@dataclasses.dataclass
class Frame(session.Frame):
    masked: bool = False


class Context(session.Context):
    def turn_length(self, i):
        return self.native.turn_length(i)

    def prompt(self, upto, cut, frame=None, say="", stamp="", tail=True, small_all=False):
        return self.native.prompt(upto, cut, frame, say, stamp, tail, small_all)


class Session(vllm.Session):
    optional_audio = True
    timestamp_logs = True
    context_type = Context

    def __init__(self, engine, link, frames, o):
        self.start_task = self.stopped = False
        self.capture_after = self.awaiting_since = 0.0
        self.idle_prefix = None
        self.previous_pixels = None
        self.correction = ""
        self.last_video = None
        self.last_video_at = None
        super().__init__(engine, link, frames, o)

    def _settings(self):
        o = self.o
        self._history_settings(0)
        self.settle = float(o.get("settle_ms", 100))
        model = getattr(getattr(self.engine, "model_config", None), "model", "")
        self.model_name = Path(model).name.split("__", 1)[-1] if model else "DeepSeek"
        self.size = tuple(o.get("sizes", [[1600, 896]])[0])
        self.units = tuple(x - 1 for x in self.size)
        self.link.send(wire.LOG, wire.ctrl(units=self.units, after_input_ms=self.settle, stop_ack=True))
        self.sample = {"temperature": 1.0, **o.get("sampling", {})}
        self.never = None
        self.idle_prefix = None
        self.ctx.native = ds.Template(
            self.ctx, o.get("system") or ds.policy.SYSTEM, o.get("effort", "low"))

    def _pixels(self, t, b):
        n, t_cap, base, w, h, acted, px, py, body = wire.parse_frame(b)
        if (w, h) != self.size:
            self.link.send(wire.LOG, wire.ctrl(error=f"Live requires a {self.size[0]}x{self.size[1]} capture"))
            raise ConnectionError("wrong capture dimensions")
        if self.have != wire.NONE and n <= self.have: return
        key = f"{self.name}-{n}"
        raw = self._decode(t, n, base, w, h, body, key)
        if raw is None: return
        pointer = None if px == wire.OFF else (px, py)
        if not body and self.previous_pixels is not None:
            # An unchanged observation still advances the client's clock. Reuse
            # the visual identity and its exact pixels, never its timestamp.
            f = dataclasses.replace(self.previous_pixels, n=n, t=t_cap, acted=acted, at=t, pointer=pointer)
        else:
            pixels, masked = ds.model_pixels(raw, w, h)
            f = Frame(n, t_cap, w, h, acted, key, self.frames.item(w, h, pixels), t, self.view,
                      pointer, raw=pixels if self.frames.raw else None, masked=masked)
            self.previous_pixels = f
        self.loop.call_soon_threadsafe(self._frame, f, raw)

    def _frame(self, f, raw):
        # Coalesce pending frames while the main engine is busy.
        if f.ident == self.last_video:
            f.v = self.last_video_at
        super()._frame(f, raw)

    def _see(self):
        if self.held is None: return
        f, _ = self.held
        self.held = None
        if self.last_video == f.ident or "patches" not in f.item: return
        # The existing engine codec operates on rows of bytes. Repack
        # neither coordinates nor colors on the way to the TP workers.
        patches = f.item["patches"].data
        grid = tuple(f.item["vit_grid"].data.tolist())
        raw = memoryview(patches.view(torch.uint8).numpy()).cast("B")
        from vllm import rt_frame_hints as hints
        if hints.preencode_sender is None: return
        f.v = now()
        hints.preencode_sender(raw, (f.w, f.h), grid, f.ident)
        self.last_video, self.last_video_at = f.ident, f.v

    def _say(self, t, t_mac, text):
        self.capture_after = max(self.capture_after, t_mac)
        if self.resting:
            self.start_task = True
            self.correction = ""
        super()._say(t, t_mac, text)

    def _control(self, t, m):
        super()._control(t, m)
        if "stop" in m:
            self.sentences.clear()
            self.need = 0
            self.awaiting_since = self.capture_after = 0
            self.start_task = False
            for a in self.acts:
                a[2:] = [True, "«noop!»"]
            self.log.append(dict(stopped=t))
            self.link.send(wire.LOG, wire.ctrl(stopped_at=self.n))
        if "error" in m:
            self.correction = "Live could not carry out that action. Check the current screen."
            self.log.append(dict(m, at=t))
        if "settle_ms" in m:
            self.link.send(wire.LOG, wire.ctrl(units=self.units, after_input_ms=self.settle, stop_ack=True))

    def fresh(self, f):
        if f is None or f.n <= self.used or f.t < self.capture_after: return False
        if not self.need: return True
        done = self.done_at.get(self.need)
        return done is not None and f.acted >= self.need and f.t >= done + self.settle

    def _select_turn(self, f, t, fresh):
        if self.awaiting_since and not self.resting and not fresh and t - self.awaiting_since > 8000:
            self._fail("No fresh screen or action confirmation from Live.")
            return False, None
        if self.start_task and (self.said or self.correction):
            return True, None
        if not fresh:
            return False, None
        return super()._select_turn(f, t, fresh)

    async def _prefetch(self):
        if self.stopped or self.closed or self.ctx.length() > self.full:
            return
        await super()._prefetch()

    async def prime(self, f):
        self.primed = f.n
        c = self.ctx
        # The very first model turn must request its screenshot. Before
        # that call only completed history and the system prefix are known.
        # The image itself is encoded independently by _see().
        key = (len(c.turns), c.cut, c.full_from)
        if self.idle_prefix == key: return
        self.idle_prefix = key
        ids, at, _ = c.prompt(len(c.turns), c.cut, tail=False)
        if len(ids) < self.full:
            t = now()
            async for _ in self._request(ids, at, 1): pass
            self.log.append(dict(primed=len(ids), at=t, ms=now() - t))

    def _request(self, ids, at, max_tokens):
        return super()._request(ids, at, max_tokens, keep_special=True, keep_pixels=True)

    def _compact_history(self):
        super()._compact_history()
        c = self.ctx
        # Evict the pixels replaced by a thumbnail or a collapsed marker.
        # Preserve the frame metadata and the user's words at each turn.
        for i in range(max(c.cut, c.full_from)):
            old = c.turns[i]
            if old.frame and (i < c.cut or old.small) and old.frame.raw is not None:
                old.frame = dataclasses.replace(old.frame, raw=None, item=None)
            if i < c.cut: old.small = None

    def _fail(self, message):
        self.pressed.clear()
        self.n += 1
        text = ds.policy.quoted("fail", message)
        self.acts.append([self.n, max(0, self.used), True, text])
        self._send()
        self.log.append(dict(n=self.n, failure=message, text=text, at=now()))
        self.resting, self.need, self.awaiting_since = True, 0, 0

    async def _generate_turn(self, f, say, heard, small, start):
        """One native model answer, inside the same frame and history loop."""
        c = self.ctx
        elapsed = None
        stamp = self.correction
        frame_id = None
        if f:
            frame_id = str(uuid.uuid4())
            if self.need:
                elapsed = f.t - self.done_at[self.need]
            held = f" Held down: {', '.join(self.pressed)}." if self.pressed else ""
            stamp = "\n".join(x for x in (
                stamp, self._capture_time(f), ds.policy.stamp(elapsed) + held,
                f"screenshot {f.w}x{f.h} (screen 0, frameId {frame_id})") if x)
        self.correction = ""
        redo = 0
        while True:
            if self.stopped or self.closed: return
            ids, at, _ = c.prompt(len(c.turns), c.cut, f, say, stamp)
            budget = min(int(self.o.get("max_tokens", 16384)), int(self.o.get("max_model_len", 131072)) - len(ids))
            if budget < 1:
                self._fail("The instruction is too long for the model context.")
                return
            output = ds.Output((f.w, f.h) if f else None)
            tokens, text, first, cached = [], "", None, None
            act, again, sends, first_send = None, False, 0, None
            p = now()
            gen = self._request(ids, at, budget)
            try:
                async for out in gen:
                    if self.stopped or self.closed: return
                    # The user's correction supersedes a prediction that has
                    # sent no input. Already streamed text must not be replayed.
                    if self.said and act is None:
                        say = " ".join([say, *self.said]).strip()
                        heard.extend(self.sentences)
                        self.said.clear()
                        self.sentences.clear()
                        again = True
                        break
                    if first is None:
                        first = now()
                        cached = out.num_cached_tokens
                    tokens.extend(out.token_ids)
                    text += out.text
                    _, boundary, answer = text.partition(c.mark)
                    if not boundary and not out.finished: continue
                    emitted = answer
                    if out.finish_reason == "length" and ds.INVOKE_END not in answer:
                        answer = ""
                    command = output.feed(answer, out.finished)
                    if not command or (act and command == act[3] and not output.closed): continue
                    if act is None:
                        self.n += 1
                        act = [self.n, f.n if f else max(self.used, 0), False, ""]
                        self.acts.append(act)
                        del self.acts[:-3]
                        first_send = now()
                    act[2:] = [output.closed, command]
                    self._send()
                    sends += 1
                    if output.closed:
                        end = now()
                        break
            finally:
                await gen.aclose()
            if self.stopped or self.closed: return
            if not again: break
            redo += 1
        if not output.closed:
            self._fail("DeepSeek ended before completing the action.")
            return
        if output.name in ("key_down", "key_up"):
            self._track_held(act[3])
        if output.name not in ds.NO_INPUT:
            self.need, self.need_at = self.n, end
        self.awaiting_since = end
        self.start_task = f is None and output.name == "invalid"
        if output.name in ("done", "infeasible"):
            self.pressed.clear()
            self.resting = not self.said
            self.need = self.awaiting_since = 0
        self.correction = output.error
        # Keep the actual generated prefix in GPU-cache order. If we stopped
        # decoding early, close the DSML wrapper in the model history only.
        final = text.partition(c.mark)
        if final[1]:
            reply = c.enc(final[0] + c.mark + output.raw) + [c.end]
        else:
            reply = [c.native.mark_id, c.end]
        c.turns.append(Turn(f, say, reply, stamp, await small if small else None))
        rec = dict(start=start, cached=cached, cut=c.cut, full_from=c.full_from, est=c.length(),
                   n=self.n, frame=f.n if f else None, t_cap=f.t if f else None,
                   got=f.at if f else None, v=getattr(f, "v", None), p=p, first=first,
                   first_send=first_send, sends=sends, end=end, text=act[3], thought="",
                   model=self.model_name, format="compact", reasoning=c.effort,
                   tool=output.name, raw=emitted, error=output.error, frame_id=frame_id,
                   vision_id=f.ident if f else None,
                   images=len(at), full_images=sum((x.w, x.h) == self.size for _, x in at),
                   corner_dot_masked=bool(f and getattr(f, "masked", False)), settle_ms=self.settle,
                   since_input_ms=elapsed, tokens=len(tokens), prompt=len(ids),
                   say=say, stamp=stamp, heard=heard, redo=redo, rtt=self.link.rtt(),
                   effort=c.effort, system_sha256=c.native.system_hash)
        self._record(rec, ids, f, dump_thought=final[0] if final[1] else "")

    def _record(self, rec, ids, f, *, dump_thought=""):
        self.log.append(rec)
        self.link.send(wire.LOG, wire.ctrl(turn=rec))
        if self.o.get("dump", True):
            # Keep compact DeepSeek reasoning in the saved session, off the Mac link.
            if dump_thought:
                rec["thought"] = dump_thought
            self.dumping.append(self.loop.run_in_executor(None, lambda: rec.update(self._dump(ids, f))))

    def _dump(self, ids, f):
        return super()._dump(self.ctx.native.public_ids(ids), f)

    @classmethod
    async def warm(cls, engine, frames, sizes, opts, quiet):
        """Prepare both the full image and thumbnail paths before serving."""
        for w, h in sizes:
            s = cls(engine, quiet, frames, {**opts, "sizes": [[w, h]], "dump": False})
            try:
                frames.template(w, h)
                times = []
                for i, (width, height) in enumerate([(w, h), s.small or (w, h), (w, h), (w, h)]):
                    raw = bytearray([32 * i]) * (width * height * 3)
                    f = Frame(i, 0, width, height, 0, f"{s.name}-{i}",
                                      frames.item(width, height, raw), now(), raw=raw)
                    if (width, height) == (w, h):
                        s.held = f, raw
                        s._see()
                    ids, at, _ = s.ctx.prompt(0, 0, f, stamp="No mouse or keyboard action yet.")
                    t = now()
                    async for _ in s._request(ids, at, 8): pass
                    times.append(round(now() - t, 1))
                print(f"warm-up {w}x{h}, 8-token requests (ms): {times}", flush=True)
            finally:
                s.closed = True
