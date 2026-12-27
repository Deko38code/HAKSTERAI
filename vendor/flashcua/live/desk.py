"""A Linux screen for the live server: pictures of an X display (mss), and its keyboard and mouse (XTest, through python-xlib). Any X server will do:
a desktop, Xvfb, a VM. No other program is needed (no xdotool, no scrot)."""
import os
import queue
import threading
import time

import numpy as np
from PIL import Image

from ril import MODIFIERS, character

SYMS = {"return": "Return", "enter": "Return", "kp_enter": "KP_Enter", "tab": "Tab", "space": "space", "backspace": "BackSpace", "delete": "Delete",
        "forwarddelete": "Delete", "escape": "Escape", "esc": "Escape", "left": "Left", "right": "Right", "up": "Up", "down": "Down", "home": "Home", "end": "End",
        "page_up": "Prior", "pageup": "Prior", "page_down": "Next", "pagedown": "Next", "insert": "Insert", **{f"f{i}": f"F{i}" for i in range(1, 20)}}
CHARS = {"\n": "Return", "\t": "Tab", " ": "space"}


class Desk:
    """The whole screen of an X display, squeezed to the size of the pictures sent (multiples of 32)."""
    def __init__(self, display=None, size=(1280, 736)):
        from Xlib import display as xd
        self.name = display or os.environ.get("DISPLAY") or ":0"; self.x = xd.Display(self.name); s = self.x.screen()
        self.W, self.H, self.root = s.width_in_pixels, s.height_in_pixels, s.root; self.size = tuple(size); self.local = threading.local()
        assert self.size[0] % 32 == 0 and self.size[1] % 32 == 0, "the picture's sides must be multiples of 32"

    def grab(self):
        """The screen at its own size, as a PIL image."""
        import mss
        g = getattr(self.local, "mss", None)
        if g is None: g = self.local.mss = mss.mss(display=self.name)                       # (an mss object belongs to the thread that made it)
        s = g.grab({"left": 0, "top": 0, "width": self.W, "height": self.H})
        return Image.frombuffer("RGB", s.size, s.bgra, "raw", "BGRX", 0, 1)

    def look(self):
        """-> (the picture to send: (h, w, 3) uint8, when it was taken (time.perf_counter() s))"""
        t = time.perf_counter(); im = self.grab()
        if im.size != self.size: im = im.resize(self.size, Image.BILINEAR)
        return np.asarray(im), t

    def pointer(self):
        """Where the pointer is, in pixels of the screen."""
        p = self.root.query_pointer(); return p.root_x, p.root_y


class Hands:
    """Carries out RIL steps in order, on a thread of their own, with XTest. `units`: the largest X and Y of the model's coordinates (the server says which).
    cmd: what the Mac's command key is here (ctrl: cmd+c copies, as on a Mac; super: the Super key)."""
    def __init__(self, desk, cmd="ctrl", typing_ms=1.0):
        from Xlib import X, XK, display as xd
        from Xlib.ext import xtest
        self.X, self.XK, self.xtest = X, XK, xtest
        self.desk, self.x = desk, xd.Display(desk.name)                                      # (a connection of its own: python-xlib is not for two threads)
        self.units, self.cmd, self.typing = (999.0, 999.0), cmd, typing_ms / 1e3
        self.q, self.epoch, self.lock = queue.Queue(), 0, threading.Lock()
        self.held_keys, self.held_mods, self.mouse_held = [], [], False
        self.at = desk.pointer(); self.spare, self.bound = self._spare_codes(), {}
        threading.Thread(target=self._loop, daemon=True, name="hands").start()

    # ---- the queue
    def run(self, step, done):
        """Carry out `step` after those before it; then done(perf_counter s when it was done)."""
        with self.lock: e = self.epoch
        self.q.put((e, step, done))

    def drop(self):
        """Everything not carried out yet is dropped, and whatever is held is let go."""
        with self.lock: self.epoch += 1
        self.q.put((None, None, None))

    def _loop(self):
        while True:
            e, step, done = self.q.get()
            if step is None: self._let_go(); continue
            with self.lock: ok = e == self.epoch
            if not ok: continue
            try: self.perform(step)
            except Exception as ex: print(f"hands: {step!r}: {ex!r}", flush=True)
            done(time.perf_counter())

    # ---- X
    def _sync(self): self.x.sync()
    def _gap(self, ms): time.sleep(ms / 1e3)
    def _move(self, p):
        # Round to the nearest X11 pixel to avoid bias toward the upper left.
        self.at = (round(p[0]), round(p[1]))
        self.xtest.fake_input(self.x, self.X.MotionNotify, x=self.at[0], y=self.at[1])
        self._sync()
    def _button(self, b, down): self.xtest.fake_input(self.x, self.X.ButtonPress if down else self.X.ButtonRelease, b); self._sync()
    def _key(self, code, down): self.xtest.fake_input(self.x, self.X.KeyPress if down else self.X.KeyRelease, code); self._sync()

    def _spare_codes(self):
        lo, hi = self.x.display.info.min_keycode, self.x.display.info.max_keycode
        m = self.x.get_keyboard_mapping(lo, hi - lo + 1)
        return [lo + i for i, syms in enumerate(m) if not any(syms)][-8:]

    def _code(self, sym):
        """-> (keycode, needs shift) for a keysym; one that no key has is put on a spare key for a while."""
        c = self.x.keysym_to_keycode(sym)
        if c: return c, self.x.keycode_to_keysym(c, 0) != sym and self.x.keycode_to_keysym(c, 1) == sym
        if sym in self.bound: return self.bound[sym], False
        if not self.spare: return None, False
        c = self.spare.pop(0); old = next((s for s, k in self.bound.items() if k == c), None)
        if old is not None: del self.bound[old]
        self.x.change_keyboard_mapping(c, [(sym, sym)]); self._sync(); self._gap(10); self.bound[sym] = c; self.spare.append(c)   # (programs must see the new map before the key)
        return c, False

    def _sym(self, name):
        s = self.XK.string_to_keysym(name)
        return s or None

    def _mod_code(self, m):
        name = {"ctrl": "Control_L", "shift": "Shift_L", "alt": "Alt_L", "cmd": "Control_L" if self.cmd == "ctrl" else "Super_L"}.get(m)
        return self.x.keysym_to_keycode(self._sym(name)) if name else None

    def _char_sym(self, ch):
        if ch in CHARS: return self._sym(CHARS[ch])
        o = ord(ch)
        return o if 0x20 <= o <= 0x7E or 0xA0 <= o <= 0xFF else 0x01000000 | o

    def _key_sym(self, k):
        """keysym of a key name of RIL (return, f5, a, minus, ...)"""
        k2 = k.lower()
        if k2 in SYMS: return self._sym(SYMS[k2])
        c = character(k)
        return self._char_sym(c) if c is not None else None

    # ---- RIL
    def point(self, a, i):
        if len(a) < i + 2: return None
        try: x, y = float(a[i]), float(a[i + 1])
        except ValueError: return None
        W, H = self.desk.W, self.desk.H
        return min(max(x, 0), self.units[0]) / self.units[0] * (W - 1), min(max(y, 0), self.units[1]) / self.units[1] * (H - 1)

    def _hold(self, mods, body):
        """Modifiers down before and up after `body`, as keys of their own; those already held stay."""
        codes = [c for c in (self._mod_code(m) for m in mods if m not in self.held_mods) if c]
        for c in codes: self._key(c, True)
        if codes: self._gap(1)
        body()
        for c in reversed(codes): self._key(c, False)

    def _click(self, p, b, n):
        if p: self._move(p); self._gap(1)
        for k in range(n):
            self._button(b, True); self._gap(4); self._button(b, False)
            if k < n - 1: self._gap(20)

    def _glide(self, p):
        s = self.at
        for k in range(1, 11): self._move((s[0] + (p[0] - s[0]) * k / 10, s[1] + (p[1] - s[1]) * k / 10)); self._gap(4)

    def _tap(self, sym, mods=()):
        c, shift = self._code(sym)
        if not c: return
        self._hold(list(mods) + (["shift"] if shift else []), lambda: (self._key(c, True), self._gap(4), self._key(c, False)))

    def type(self, text):
        for ch in text:
            c, shift = self._code(self._char_sym(ch))
            if not c: continue
            if shift and "shift" not in self.held_mods: sc = self._mod_code("shift"); self._key(sc, True); self._key(c, True); self._key(c, False); self._key(sc, False)
            else: self._key(c, True); self._key(c, False)
            if self.typing: self._gap(self.typing * 1e3)

    def _press(self, keys, held):
        mods = [MODIFIERS[k.lower()] for k in keys + held if k.lower() in MODIFIERS]
        plain = [k for k in keys if k.lower() not in MODIFIERS]
        for k in plain:
            s = self._key_sym(k)
            if s: self._tap(s, mods)
        if not plain and mods: self._hold(mods, lambda: None)                                     # (a modifier alone: pressed and let go)

    def _keydown(self, keys):
        for k in keys:
            m = MODIFIERS.get(k.lower())
            if m:
                if m not in self.held_mods and (c := self._mod_code(m)): self._key(c, True); self.held_mods.append(m)
                continue
            s = self._key_sym(k); c = self._code(s)[0] if s else None
            if c and c not in self.held_keys: self._key(c, True); self.held_keys.append(c)

    def _keyup(self, keys):
        everything = not keys
        codes = set() if everything else {self._code(s)[0] for s in (self._key_sym(k) for k in keys if k.lower() not in MODIFIERS) if s}
        mods = set() if everything else {MODIFIERS[k.lower()] for k in keys if k.lower() in MODIFIERS}
        for c in reversed(self.held_keys):
            if everything or c in codes: self._key(c, False)
        self.held_keys = [c for c in self.held_keys if not (everything or c in codes)]
        for m in reversed(list(self.held_mods)):
            if everything or m in mods: self._key(self._mod_code(m), False); self.held_mods.remove(m)

    def _let_go(self):
        self._keyup([])
        if self.mouse_held: self._button(1, False); self.mouse_held = False

    def perform(self, step):
        if step[0] == "text": self.type(step[1]); return
        if step[0] != "event": return
        _, n, a, held = step
        mods = [MODIFIERS[k.lower()] for k in held if k.lower() in MODIFIERS]
        if mods and n != "key": self._hold(mods, lambda: self._act(n, a, held))
        else: self._act(n, a, held)

    def _act(self, n, a, held):
        p = self.point(a, 0)
        if n == "click": self._click(p, 1, 1)
        elif n == "right": self._click(p, 3, 1)
        elif n == "middle": self._click(p, 2, 1)
        elif n == "double": self._click(p, 1, 2)
        elif n == "triple": self._click(p, 1, 3)
        elif n == "move" and p: self._glide(p) if self.mouse_held else self._move(p)
        elif n == "mousedown":
            if p: self._move(p); self._gap(1)
            self._button(1, True); self.mouse_held = True
        elif n == "mouseup":
            if p: self._glide(p)
            self._button(1, False); self.mouse_held = False
        elif n == "drag":
            to = self.point(a, 2)
            if p and to: self._move(p); self._gap(2); self._button(1, True); self._gap(10); self._glide(to); self._gap(10); self._button(1, False)
        elif n == "scroll":
            try: k = int(round(float(a[0])))
            except (ValueError, IndexError): return
            q = self.point(a, 1)
            if q: self._move(q); self._gap(1)
            b = 4 if k > 0 else 5
            for _ in range(min(abs(k), 10)): self._button(b, True); self._button(b, False); self._gap(8)
        elif n == "key": self._press(a, held)
        elif n == "keydown": self._keydown(a)
        elif n == "keyup": self._keyup(a)
        elif n in ("done", "fail"): self._let_go()
        # noop, pause, answer, and the drawings for a user (point, note, mark, arrow, clear): nothing for the hands
