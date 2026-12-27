"""RIL, read while the model writes it (the Mac's Ril.swift, in Python): every event as soon as it is complete, at > or », and typed text as it
arrives. And what is wrong with a step, in words for the model (the Mac's Hands.problem): a step with a problem is not carried out at all.

A step is ("event", name, args, held keys), ("text", typed text) or ("bad", what was there)."""
import math

MODIFIERS = {"ctrl": "ctrl", "control": "ctrl", "control_l": "ctrl", "shift": "shift", "shift_l": "shift", "alt": "alt", "alt_l": "alt", "option": "alt",
             "cmd": "cmd", "command": "cmd", "super": "cmd", "super_l": "cmd", "win": "cmd", "meta": "cmd", "fn": "fn"}
KEYS = ["return", "enter", "kp_enter", "tab", "space", "backspace", "delete", "forwarddelete", "escape", "esc", "left", "right", "down", "up", "home", "end",
        "page_up", "pageup", "page_down", "pagedown", "insert"] + [f"f{i}" for i in range(1, 20)]
NAMES = {"minus": "-", "hyphen": "-", "plus": "+", "equal": "=", "equals": "=", "underscore": "_", "period": ".", "dot": ".", "comma": ",", "slash": "/", "backslash": "\\",
         "semicolon": ";", "colon": ":", "apostrophe": "'", "quote": "'", "quotedbl": '"', "grave": "`", "backtick": "`", "asciitilde": "~", "tilde": "~", "bracketleft": "[",
         "bracketright": "]", "braceleft": "{", "braceright": "}", "parenleft": "(", "parenright": ")", "asterisk": "*", "ampersand": "&", "percent": "%", "dollar": "$",
         "numbersign": "#", "at": "@", "exclam": "!", "question": "?", "less": "<", "greater": ">", "bar": "|", "pipe": "|", "asciicircum": "^"}


def character(key):
    """The one character a key name writes, or None."""
    s = NAMES.get(key.lower(), key)
    return s if len(s) == 1 else None


def is_key(k): return k.lower() in MODIFIERS or k.lower() in KEYS or character(k) is not None


class Reader:
    def __init__(self):
        self.at, self.name, self.args, self.word, self.keys, self.in_keys, self.escape, self.out, self.run = "outside", "", [], "", [], False, "", [], ""

    def feed(self, s):
        self.out = []
        for c in s: self._take(c)
        if self.run: self.out.append(("text", self.run)); self.run = ""
        return self.out

    def _end_word(self):
        w = self.word.strip(" \t"); self.word = ""
        if w: (self.keys if self.in_keys else self.args).append(w)

    def _end_event(self):
        self._end_word(); n = self.name.strip()
        if self.at != "after" and n: self.out.append(("event", n, self.args, self.keys))
        self.name, self.args, self.keys, self.in_keys = "", [], [], False

    def _in_string(self, c):
        """One character inside quotes, escapes resolved -> (the character or None while an escape is open, at the closing quote)"""
        if not self.escape:
            if c == "\\": self.escape = "\\"; return None, False
            return (None, True) if c == '"' else (c, False)
        self.escape += c
        if len(self.escape) == 2:
            if c in "ntr": self.escape = ""; return {"n": "\n", "t": "\t", "r": "\r"}[c], False
            if c == "u": return None, False
            self.escape = ""; return c, False
        if len(self.escape) == 6:
            try: v = chr(int(self.escape[2:], 16))
            except ValueError: v = ""
            self.escape = ""; return v, False
        return None, False

    def _take(self, c):
        at = self.at
        if at == "outside":
            if c == "«": self.at = "name"
        elif at == "name":
            if c == "!": self.at = "args"; self.name = self.name.strip()
            elif c == "»":
                if self.name.strip(): self.out.append(("bad", self.name))
                self.name = ""; self.at = "outside"
            elif c.isalpha() or c == "_" or c.isspace(): self.name += c
            else: self._fail(c)
        elif at == "args":
            if c == '"':
                if self.name == "type": self.at = "typed"
                else: self.at = "quoted"; self.word = ""
            elif c == ",": self._end_word()
            elif c == "(": self._end_word(); self.in_keys = True
            elif c == ")": self._end_word(); self.in_keys = False
            elif c == ">": self._end_event(); self.at = "name"
            elif c == "»": self._end_event(); self.at = "outside"
            else: self.word += c
        elif at == "quoted":
            s, done = self._in_string(c)
            if s: self.word += s
            if done: (self.keys if self.in_keys else self.args).append(self.word); self.word = ""; self.at = "args"
        elif at == "typed":
            s, done = self._in_string(c)
            if s: self.run += s
            if done:
                if self.run: self.out.append(("text", self.run)); self.run = ""
                self.at = "after"
        elif at == "after":
            if c == ">": self._end_event(); self.at = "name"
            elif c == "»": self._end_event(); self.at = "outside"
            elif not c.isspace(): self._fail(c)
        elif at == "broken":
            if c == "»": self.at = "outside"

    def _fail(self, c):
        self.out.append(("bad", self.name + c)); self.name, self.args, self.keys, self.word, self.in_keys = "", [], [], "", False
        self.at = "outside" if c == "»" else "broken"


def problem(step):
    """What is wrong with a step, in words for the model; None if it can be carried out."""
    if step[0] == "bad": return f"{step[1]} is not a RIL event"
    if step[0] != "event": return None
    _, n, a, held = step

    def num(x):
        try: v = float(x); return v if math.isfinite(v) and abs(v) < 1e5 else None
        except ValueError: return None

    def numbers(lo, hi, what):
        if lo <= len(a) <= hi and all(num(x) is not None for x in a): return None
        bad = next((x for x in a if num(x) is None), None)
        return f"{n}!{','.join(a)} is not valid" + (f': "{bad}" is not a number' if bad is not None else "") + f", {n} takes {what}"
    h = next((k for k in held if k.lower() not in MODIFIERS), None)
    if h is not None: return f"{h} is not a key that can be held"
    no_key = lambda: next((f"there is no key {k}" for k in a if not is_key(k)), None)
    if n in ("click", "right"): return None if not a else numbers(2, 2, "X,Y")
    if n in ("middle", "double", "triple", "move", "point"): return numbers(2, 2, "X,Y")
    if n in ("drag", "mark", "arrow"): return numbers(4, 4, "X1,Y1,X2,Y2")
    if n == "scroll": return numbers(1, 3, "N or N,X,Y") if len(a) in (1, 3) else "scroll takes N or N,X,Y"
    if n in ("key", "keydown"): return f"{n} needs the name of a key" if not a else no_key()
    if n == "keyup": return no_key()
    if n in ("mousedown", "mouseup"): return None if not a else numbers(2, 2, "X,Y")
    if n == "note": return None if len(a) == 3 and num(a[0]) is not None and num(a[1]) is not None else 'note takes X,Y,"text"'
    if n in ("type", "answer", "pause", "noop", "done", "fail", "clear"): return None
    return f"there is no event {n}"
