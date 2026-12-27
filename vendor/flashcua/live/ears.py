"""Speech to text beside the model: asr/x2 (X2Streaming-ASR-4B) as its own process on the same GPU.   python ears.py <unix socket>
In:  [u32 length][f64 time of the last sample, ms, the Mac's clock][16 kHz mono int16 samples]; length 0: a new session.
Out: JSON lines. {"words": piece}: as it is written, for good. {"sentence": text, "last": time of the last sound, "end": when the pause was long enough}."""
import json, os, socket, struct, sys, time
import numpy as np, torch

sys.path.insert(0, os.environ.get("ASR_DIR", "/asr/x2"))
LIMIT, EARLY, PUSH, KEEP = float(os.environ.get("SILENCE_MS", "200")), 100.0, 5, 300     # ms of silence that end a sentence; ms after which the model gets PUSH steps of silence at once, so that it writes what it still holds back


class Pauses:
    """Where sound is, against the room's own noise, in 10 ms pieces."""
    def __init__(self): self.floor, self.loud, self.talking, self.last, self.odd = -60.0, 0, False, 0.0, np.zeros(0, np.float32)
    def feed(self, x, t):
        x = np.concatenate([self.odd, x]); n = len(x) // 160; self.odd = x[n * 160:]
        for i in range(n):
            at = t - (len(x) - (i + 1) * 160) / 16; db = 10 * np.log10(float(np.mean(x[i * 160:(i + 1) * 160] ** 2)) + 1e-10)
            self.floor = db * .3 + self.floor * .7 if db < self.floor else min(self.floor + .02, -30.0)
            on = db > max(self.floor + 12, -52); self.loud = self.loud + 1 if on else 0
            if self.loud >= 3: self.talking = True
            if on and self.talking: self.last = at


def main(path):
    from engine import Engine, STEP
    from stream import Stream
    from transformers import AutoProcessor
    P = os.environ.get("ASR_MODEL", "/v/X2Streaming-ASR-4B-1009"); t0 = time.time(); E = Engine(P); E.thr.fill_(float(os.environ.get("WRITE_AT", "0.03"))); tk = AutoProcessor.from_pretrained(P).tokenizer
    Stream(E, tk, lambda *_: None).feed(np.zeros(32000, np.float32)); s = socket.socket(socket.AF_UNIX); s.bind(path); s.listen(1); print(f"ears ready after {time.time() - t0:.0f} s", flush=True)
    while True:
        # The model runs only while there is sound: after the push at a pause it rests, and what comes meanwhile is kept (the last KEEP ms) until somebody speaks again.
        c, _ = s.accept(); f = c.makefile("rb", buffering=1 << 16); tell = lambda **k: c.sendall((json.dumps(k) + "\n").encode()); st = p = None; text, pushed, limit, rest, kept = [], 0.0, LIMIT, True, []
        def wrote(t, heard): text.append(t); tell(words=t, at=time.perf_counter() * 1e3)
        try:
            while True:
                h = f.read(4)
                if len(h) < 4: break
                n = struct.unpack("<I", h)[0]
                if n == 0: st, p, pushed, rest, kept = Stream(E, tk, wrote), Pauses(), 0.0, True, []; text.clear(); continue
                t, = struct.unpack("<d", f.read(8)); x = np.frombuffer(f.read(n - 8), np.int16).astype(np.float32) / 32768
                if st is None: continue
                p.feed(x, t); quiet = t - p.last
                if rest:
                    kept.append(x)
                    while sum(map(len, kept)) - len(kept[0]) > KEEP * 16: kept.pop(0)
                    if p.talking and p.last > pushed: rest = False; x = np.concatenate(kept); kept.clear()
                if not rest:
                    st.feed(x)
                    if p.talking and quiet >= EARLY and pushed < p.last: pushed = p.last; st.feed(np.zeros(STEP * PUSH, np.float32)); rest = True
                if p.talking and quiet >= limit:
                    p.talking = False; z = "".join(text).strip(); text.clear()
                    if z: tell(sentence=z, last=p.last, end=t, at=time.perf_counter() * 1e3)
        except (ConnectionError, BrokenPipeError): pass
        c.close()


main(sys.argv[1])
