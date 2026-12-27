"""The app's online RIL parser and hands, for an X11 desktop (the Mac's are in mac/Sources/Live: Ril.swift, Hands.swift)."""
import re
import time

from Xlib import X, XK, display
from Xlib.ext import xtest

MODS = {"ctrl": "Control_L", "control": "Control_L", "control_l": "Control_L", "shift": "Shift_L", "shift_l": "Shift_L", "alt": "Alt_L", "alt_l": "Alt_L", "option": "Alt_L", "super": "Super_L", "super_l": "Super_L", "cmd": "Super_L", "win": "Super_L", "meta": "Super_L"}
KEYS = {"return": "Return", "enter": "Return", "tab": "Tab", "space": "space", "backspace": "BackSpace", "delete": "Delete", "escape": "Escape", "esc": "Escape", "left": "Left", "right": "Right", "up": "Up", "down": "Down", "home": "Home", "end": "End", "page_up": "Page_Up", "pageup": "Page_Up", "page_down": "Page_Down", "pagedown": "Page_Down", "insert": "Insert", "print": "Print", "menu": "Menu", **{f"f{i}": f"F{i}" for i in range(1, 13)}}
NAMES = {"minus": "-", "hyphen": "-", "plus": "+", "equal": "=", "equals": "=", "underscore": "_", "period": ".", "dot": ".", "comma": ",", "slash": "/", "backslash": "\\", "semicolon": ";", "colon": ":", "apostrophe": "'", "quote": "'", "quotedbl": "\"", "grave": "`", "backtick": "`", "asciitilde": "~", "tilde": "~", "bracketleft": "[", "bracketright": "]", "braceleft": "{", "braceright": "}", "parenleft": "(", "parenright": ")", "asterisk": "*", "ampersand": "&", "percent": "%", "dollar": "$", "numbersign": "#", "at": "@", "exclam": "!", "question": "?", "less": "<", "greater": ">", "bar": "|", "pipe": "|", "asciicircum": "^"}                                  # the usual names of the keys with a sign on them
EVENT = re.compile(r'\s*([a-z_]*)!((?:"(?:[^"\\]|\\.)*"|\([^)]*\)|[^>»"(])*)([>»])', re.S)


class Reader:
    """Events as soon as they are complete, typed text as it arrives."""
    def __init__(self): self.b, self.inside = "", False
    def feed(self, s):
        self.b += s; out = []
        while True:
            if not self.inside:
                i = self.b.find("«")
                if i < 0: self.b = ""; return out
                self.b, self.inside = self.b[i + 1:], True
            m = EVENT.match(self.b)
            if not m:
                if "»" in self.b and not self.b.count('"') % 2: out.append(("bad", self.b.split("»")[0], ())); self.b, self.inside = self.b.split("»", 1)[1], False; continue
                return out
            self.b = self.b[m.end():]; self.inside = m[3] != "»"; a, held = m[2].strip(), ()
            if (p := re.search(r"\(([^)]*)\)", a)) and '"' not in a[:p.start()]: held = tuple(x.strip() for x in p[1].split(",") if x.strip()); a = (a[:p.start()] + a[p.end():]).strip(", ")
            if m[1] in ("type", "answer") or a.startswith('"') and a.endswith('"') and a.count('"') == 2: args = [re.sub(r"\\(u[0-9a-fA-F]{4}|.)", lambda q: {"n": "\n", "t": "\t", "r": "\n"}.get(q[1], chr(int(q[1][1:], 16)) if q[1][0] == "u" and len(q[1]) == 5 else q[1]), a.strip()[1:-1], flags=re.S)]
            else: args = [x.strip().strip('"') for x in a.split(",")] if a else []
            out.append((m[1], args, held))


def number(x):
    try: return abs(float(x)) < 1e5
    except ValueError: return False


class Hands:
    def __init__(self, w, h): self.units = (999, 999); self.d = display.Display(); self.r = self.d.screen().root; self.w, self.h = w, h; self.spare = self._spare()
    def _spare(self): m = self.d.get_keyboard_mapping(8, 248); return [8 + i for i, k in enumerate(m) if not any(k)][:1][0]
    def problem(self, e):
        n, a, held = e
        if n == "bad": return f"{a[:60]} is not a RIL program"
        num = {"click": (0, 2), "right": (0, 2), "middle": (0, 2), "double": (2,), "triple": (2,), "move": (2,), "drag": (4,), "scroll": (1, 3)}
        if n in num:
            try: ok = len(a) in num[n] and all(abs(float(x)) < 1e5 for x in a)
            except ValueError: ok = False
            return None if ok else f"{n}!{','.join(a)} is not valid" + next((f': "{x}" is not a number' for x in a if not number(x)), "")
        if n == "key": a = [NAMES.get(k.lower(), k) for k in a]
        if n == "key": return next((f"there is no key {k}" for k in a if k.lower() not in MODS and k.lower() not in KEYS and len(k) != 1), None) if a else "key needs the name of a key"
        return None if n in ("type", "answer", "pause", "noop", "done", "fail") else f"there is no event {n}"
    def _k(self, sym, down): c = self.d.keysym_to_keycode(XK.string_to_keysym(sym)); xtest.fake_input(self.d, X.KeyPress if down else X.KeyRelease, c)
    def _to(self, a, i=0): xtest.fake_input(self.d, X.MotionNotify, x=round(min(max(float(a[i]), 0), self.units[0]) / self.units[0] * (self.w - 1)), y=round(min(max(float(a[i + 1]), 0), self.units[1]) / self.units[1] * (self.h - 1))); self.d.sync()
    def _b(self, b, n=1):
        for _ in range(n): xtest.fake_input(self.d, X.ButtonPress, b); self.d.sync(); time.sleep(.004); xtest.fake_input(self.d, X.ButtonRelease, b); self.d.sync(); time.sleep(.02 if n > 1 else 0)
    def _char(self, c):
        k = 0xFF0D if c == "\n" else 0xFF09 if c == "\t" else ord(c) if ord(c) < 256 else 0x1000000 + ord(c); codes = [x for x in self.d.keysym_to_keycodes(k) if x[1] < 2]
        if codes: code, sh = codes[0]
        else: self.d.change_keyboard_mapping(self.spare, [(k, k)]); self.d.sync(); time.sleep(.02); code, sh = self.spare, 0
        if sh: self._k("Shift_L", True)
        xtest.fake_input(self.d, X.KeyPress, code); xtest.fake_input(self.d, X.KeyRelease, code)
        if sh: self._k("Shift_L", False)
        self.d.sync()
    def run(self, e):
        n, a, held = e
        for m in held: self._k(MODS[m.lower()], True)
        if n in ("click", "right", "middle", "double", "triple"):
            if a: self._to(a); time.sleep(.002)
            self._b({"right": 3, "middle": 2}.get(n, 1), {"double": 2, "triple": 3}.get(n, 1))
        elif n == "move": self._to(a)
        elif n == "drag":
            self._to(a); xtest.fake_input(self.d, X.ButtonPress, 1); self.d.sync(); time.sleep(.03); x, y, u, v = map(float, a)
            for k in range(1, 13): self._to([x + (u - x) * k / 12, y + (v - y) * k / 12]); time.sleep(.012)
            time.sleep(.03); xtest.fake_input(self.d, X.ButtonRelease, 1)
        elif n == "scroll":
            if len(a) == 3: self._to(a, 1)
            self._b(5 if float(a[0]) < 0 else 4, min(30, abs(round(float(a[0])))))
        elif n == "type":
            for c in a[0]: self._char(c)
        elif n == "key":
            low = [MODS[k.lower()] for k in a if k.lower() in MODS]; rest = [NAMES.get(k.lower(), k) for k in a if k.lower() not in MODS]
            for m in low: self._k(m, True)
            for k in rest:
                if k.lower() in KEYS: self._k(KEYS[k.lower()], True); self._k(KEYS[k.lower()], False)
                else: self._char(k)
            if not rest: self.d.sync(); time.sleep(.01)
            for m in reversed(low): self._k(m, False)
        for m in held: self._k(MODS[m.lower()], False)
        self.d.sync()
