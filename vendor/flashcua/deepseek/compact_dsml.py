"""DeepSeek's pixel tools and native conversation format for Live.

The scheduler, QUIC connection, frame history and vLLM engine belong to
session.py. Only this adapter knows how DSML maps onto the Mac's actions.
"""
import functools
import hashlib
import re

from . import mac_policy as policy

USER = "<｜User｜>"
ASSISTANT = "<｜Assistant｜>"
EOS = "<｜end▁of▁sentence｜>"
IMAGE = "<｜deepseek_image｜>"
END_THINK = "</think>"
CALLS = "<｜DSML｜ calls>"
INVOKE_END = "</｜DSML｜ invoke>"
END = "</｜DSML｜ calls>"
PARAM_END = "</｜DSML｜ parameter>"
TYPE = re.compile(
    r'<｜DSML｜ calls>\s*<｜DSML｜ invoke name="type_text">\s*'
    r'<｜DSML｜ parameter name="text" string="true">'
)
NO_INPUT = {"screenshot", "wait", "point", "done", "infeasible", "invalid"}


class Template:
    """Tokenize the system and tool schemas once with the deployed tokenizer."""

    def __init__(self, context, system, effort):
        self.ctx = c = context
        self.kwargs = dict(reasoning_effort=effort, add_generation_prompt=True, tokenize=True)
        self.system_hash = hashlib.sha256(system.encode()).hexdigest()
        self.user_id = c.tok.convert_tokens_to_ids(USER)
        self.assistant_id = c.tok.convert_tokens_to_ids(ASSISTANT)
        self.mark_id = c.tok.convert_tokens_to_ids(END_THINK)
        c.end = c.tok.convert_tokens_to_ids(EOS)
        c.pad = c.tok.convert_tokens_to_ids(IMAGE)
        c.format, c.lead, c.mark, c.effort = "deepseek", "", END_THINK, effort
        msgs = [dict(role="system", content=system), dict(role="user", content="Live")]
        ids = c.tok.apply_chat_template(msgs, tools=policy.TOOLS, **self.kwargs)
        c.head = ids[:ids.index(self.user_id)]
        c.tail = ids[ids.index(self.assistant_id):]
        self.gone = c.enc("This screenshot has been collapsed.")
        self.prefix = functools.lru_cache(maxsize=1024)(self._prefix)

    def _prefix(self, say, stamp, picture):
        c = self.ctx
        if not picture:
            # Use the tokenizer's ordinary user-text escaping, including for
            # literal strings which look like special tokens or DSML.
            text = "\n\n".join(x for x in (say, stamp) if x)
            ids = c.tok.apply_chat_template([dict(role="user", content=text)], **self.kwargs)
            return ids[ids.index(self.user_id):ids.index(self.assistant_id)]
        ids = [self.user_id]
        ids.extend(c.enc(f"<tool_result>{stamp}</tool_result>\n\n"))
        if say:
            ids.extend(self.prefix(say, "", False)[1:])
            ids.extend(c.enc("\n\n"))
        ids.extend(c.enc("Image(s) from tool result #1 (computer):\n\n"))
        return ids

    def prompt(self, upto, cut, frame=None, say="", stamp="", tail=True, small_all=False):
        c = self.ctx
        ids, at = c.head.copy(), []
        for i in range(upto + int(tail)):
            if i == upto:
                f, words, timing = frame, say, stamp
            else:
                x = c.turns[i]
                f, words, timing = c.pic(i, small_all), x.say, x.stamp
            ids.extend(self.prefix(words, timing, f is not None))
            if f is not None:
                if i < cut:
                    ids.extend(self.gone)
                else:
                    at.append((len(ids), f))
                    ids.extend(c.fr.tokens(f.w, f.h))
            ids.extend(c.tail)
            if i < upto:
                ids.extend(x.reply)
        return ids, at, len(ids) - len(c.tail) if tail else len(ids)

    def turn_length(self, i):
        c = self.ctx
        x, f = c.turns[i], c.pic(i)
        count = len(self.prefix(x.say, x.stamp, f is not None)) + len(c.tail) + len(x.reply)
        if f is not None:
            count += len(self.gone) if i < c.cut else len(c.fr.tokens(f.w, f.h))
        return count

    def public_ids(self, ids):
        # Only the in-memory vLLM prefix needs previous reasoning. Strip the
        # entire reasoning segment before decoding a prompt for the viewer.
        public, private = [], False
        for token in ids:
            if private:
                if token in (self.mark_id, self.ctx.end):
                    private = False
                continue
            public.append(token)
            if token == self.assistant_id:
                private = True
        return public


def model_pixels(raw, w, h):
    """Keep the transport's delta base unmodified, even on masked frames."""
    from PIL import Image
    image = Image.frombytes("RGB", (w, h), raw)
    if not policy.mask_corner_dot(image):
        return raw, False
    return bytearray(image.tobytes()), True


def partial_type(raw, size):
    """An unambiguous text prefix, never an incomplete DSML delimiter."""
    start = raw.find("<｜DSML｜")
    match = TYPE.match(raw, start) if start >= 0 else None
    if not match or not size:
        return ""
    value = raw[match.end():].split(PARAM_END, 1)[0]
    if "<｜DSML｜" in value or "</｜DSML｜" in value:
        return ""
    pos = value.rfind("<")
    if pos != -1 and any(marker.startswith(value[pos:]) for marker in (PARAM_END, "<｜DSML｜")):
        value = value[:pos]
    if not value:
        return ""
    try:
        return policy.command("type_text", {"text": value}, size)[:-2]
    except ValueError:
        return ""


class Output:
    """Translate exactly one native call, incrementally, with prefix-only updates."""

    def __init__(self, size):
        self.size = size
        self.raw = self.text = self.error = ""
        self.name = None
        self.closed = False

    def feed(self, answer, finished):
        if self.closed:
            return self.text
        raw = answer.removesuffix(EOS)
        # Stop at the first complete invocation. The outer calls tag carries
        # no arguments and Live accepts exactly one action per observation.
        start = raw.find(CALLS)
        end = raw.find(INVOKE_END, start) if start >= 0 else -1
        if end >= 0:
            raw = raw[:end + len(INVOKE_END)] + "\n" + END
        elif not finished:
            prefix = partial_type(raw, self.size)
            if prefix.startswith(self.text):
                self.text = prefix
            return self.text
        self.closed = True
        self.raw = raw
        try:
            name, args, _ = policy.parse(raw)
            command = policy.command(name, args, self.size) or "«noop!»"
            # The action length in the shared Mac wire protocol is a UInt16.
            if len(command.encode()) > 65535:
                raise ValueError("Use a shorter answer.")
            if not command.startswith(self.text):
                raise ValueError("The text changed after typing started.")
            self.name, self.text = name, command
        except ValueError as exc:
            self.name = "invalid"
            self.error = str(exc)
            if self.text:
                # Never retry a partially delivered string as a new action.
                self.name = "partial_type"
                self.text += '"»'
                self.error = "Only a prefix was typed. Check the current field before continuing."
            else:
                self.text = "«noop!»"
        return self.text
