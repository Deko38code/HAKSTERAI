"""What goes over the connection, and the connection itself (net/, through ctypes). Used by the server and the test client."""
import ctypes as C
import json
import struct
import threading
import time
import zlib

# up
FRAME, AUDIO, SAY, CTRL = 1, 130, 131, 132
# down
LOG, TOKENS = 133, 193           # TOKENS: the newest message replaces the older ones, so each carries the last actions' whole text

_frame = struct.Struct("<IdIHHIHH")   # number, capture time (ms, the Mac's clock), base frame (NONE: a whole one), width, height, last action that was carried out, the pointer in RIL's 0..999 (OFF: not on this screen)
NONE, OFF = 0xFFFFFFFF, 0xFFFF
_act = struct.Struct("<IIBH")       # action number, frame it answers, final, length of the text


def frame(n, t, base, w, h, acted, payload, x=OFF, y=OFF): return _frame.pack(n, t, base, w, h, acted, x, y) + payload
def parse_frame(b): return (*_frame.unpack_from(b), memoryview(b)[_frame.size:])
def whole(pixels): return b"KEY1" + zlib.compress(pixels, 1)
class OutOfStep(Exception):
    """The two ends do not have the same picture any more: a fresh one is needed."""


class Film:
    """H.265 pictures of one session, each into the changed tiles of the picture before."""
    def __init__(self):
        import av
        self.c = av.CodecContext.create("hevc", "r"); self.c.thread_count = 4; self.c.thread_type = "SLICE"; self.av = av; self.next = 0

    def apply(self, body, prev, w, h, out):
        """body: "H265", alone, tile size, number (u16), changed tiles (bits), stream. `out`: w*h*3 bytes to fill. -> the rows (of 768 bytes) that changed"""
        import numpy as np
        if len(body) < 8:
            raise OutOfStep("incomplete video header")
        T = body[5]
        if not T or w % T or h % T:
            raise OutOfStep("video tiles do not cover the frame")
        n = body[6] | body[7] << 8
        th, tw = h // T, w // T
        k = 8 + (th * tw + 7) // 8
        if len(body) <= k:
            raise OutOfStep("incomplete video payload")
        m = np.unpackbits(np.frombuffer(body, np.uint8, k - 8, 8), bitorder="little")[: th * tw].astype(bool).reshape(th, tw)
        if n != self.next: raise OutOfStep(f"picture {n} came, {self.next} was due")
        self.next = (n + 1) & 0xFFFF
        try: f = self.c.decode(self.av.Packet(bytes(body[k:])))
        except Exception as e: raise OutOfStep(f"it does not decode: {e!r}"[:120])
        if len(f) != 1 or f[0].is_corrupt or (f[0].width, f[0].height) != (w, h): raise OutOfStep(f"{len(f)} pictures came out" + (", damaged" if f and f[0].is_corrupt else ""))
        new = f[-1].reformat(format="rgb24", src_colorspace="ITU709", dst_colorspace="ITU709", src_color_range="MPEG", dst_color_range="JPEG").to_ndarray(); o = np.frombuffer(out, np.uint8).reshape(h, w, 3)
        if prev is None or m.all(): o[:] = new; return None
        o[:] = np.frombuffer(prev, np.uint8).reshape(h, w, 3)
        for y in np.flatnonzero(m.any(1)):
            x = np.flatnonzero(m[y]); a, b = x[0], x[-1] + 1; s = slice(y * T, (y + 1) * T)
            if m[y, a:b].all(): o[s, a * T:b * T] = new[s, a * T:b * T]
            else:
                for i in x: o[s, i * T:(i + 1) * T] = new[s, i * T:(i + 1) * T]
        return None


def utc_base_ms(t):
    """Add this offset to a frame's capture time to get Unix milliseconds."""
    return time.time() * 1000 - t


def say(t, text): return struct.pack("<d", t) + text.encode()
def parse_say(b): return struct.unpack_from("<d", b)[0], bytes(b[8:]).decode()
def tokens(acts): return b"".join([bytes([len(acts)])] + [_act.pack(n, f, fin, len(t)) + t for n, f, fin, t in acts])
def ctrl(**k): return json.dumps(k).encode()


def parse_tokens(b):
    out, i = [], 1
    for _ in range(b[0]):
        n, f, fin, k = _act.unpack_from(b, i); i += _act.size
        out.append((n, f, bool(fin), bytes(b[i:i + k]).decode())); i += k
    return out


class Info(C.Structure): _fields_ = [("kind", C.c_uint32), ("id", C.c_uint32), ("len", C.c_uint64), ("took_us", C.c_uint64)]


class Net:
    def __init__(self, lib):
        l = self.l = C.CDLL(lib)
        for f, res, args in (("ln_connect", C.c_void_p, [C.c_char_p]), ("ln_probe", C.c_int64, [C.c_char_p]), ("ln_listen", C.c_void_p, [C.c_uint16]),
                             ("ln_accept", C.c_void_p, [C.c_void_p, C.c_uint64]), ("ln_send", C.c_uint32, [C.c_void_p, C.c_uint32, C.c_char_p, C.c_uint64]),
                             ("ln_recv", C.c_int32, [C.c_void_p, C.c_void_p, C.c_uint64, C.c_uint64, C.POINTER(Info)]), ("ln_waiting", C.c_uint64, [C.c_void_p]),
                             ("ln_rtt_us", C.c_uint64, [C.c_void_p]), ("ln_close", None, [C.c_void_p])):
            x = getattr(l, f); x.restype, x.argtypes = res, args

    def connect(self, relay):
        p = self.l.ln_connect(relay.encode())
        if not p: raise ConnectionError("could not connect")
        return Link(self.l, p)

    def listen(self, port): return self.l.ln_listen(port)
    def accept(self, listener, ms): p = self.l.ln_accept(listener, ms); return Link(self.l, p) if p else None


class Link:
    def __init__(self, l, p):
        self.l, self.p = l, p
        self.buf = C.create_string_buffer(8 << 20)
        # wire.py may have been reloaded since the library was bound.
        self.info = l.ln_recv.argtypes[4]._type_()
        # ctypes releases the GIL during each call. Closing must wait for
        # outstanding calls, while sends must be able to run during a receive.
        self._sending = threading.Lock()
        self._receiving = threading.Lock()

    def _ptr(self):
        if self.p is None:
            raise ConnectionError("closed")
        return self.p

    def send(self, kind, data):
        with self._sending:
            return self.l.ln_send(self._ptr(), kind, bytes(data), len(data))

    def waiting(self):
        with self._sending:
            return self.l.ln_waiting(self._ptr())

    def rtt(self):
        with self._sending:
            return self.l.ln_rtt_us(self._ptr()) / 1e3

    def recv(self, ms):
        """(kind, bytes), None if nothing came, ConnectionError once closed."""
        with self._receiving:
            r = self.l.ln_recv(self._ptr(), self.buf, len(self.buf), int(ms * 1e3), C.byref(self.info))
            if r == -1:
                raise ConnectionError("closed")
            if r == 1:
                # buf.raw copies the full 8 MiB even for a single control byte.
                return self.info.kind, C.string_at(self.buf, self.info.len)
            return None

    def close(self):
        with self._receiving, self._sending:
            if self.p is not None:
                self.l.ln_close(self.p)
                self.p = None
