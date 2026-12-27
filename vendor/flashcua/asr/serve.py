"""The whole live system on one GPU: every 10 ms of audio one step of the fast model and the text is updated; then, every other time, one step of the original model, which has the
final say. Audio is fed as it would arrive from a microphone; every shown text is stamped with the moment it was ready.   python serve.py --fast /v/ft/e.pt --n 20 [--rt 1: in real time]"""
import argparse, json, re, time, sys
import numpy as np, torch
sys.modules.setdefault("whisper_normalizer", type(sys)("x")); sys.modules.setdefault("whisper_normalizer.english", type(sys)("x")); sys.modules["whisper_normalizer.english"].EnglishTextNormalizer = lambda: None  # (only scoring needs it)
import shutil, os; os.makedirs("/asr/out", exist_ok=True); shutil.copy("/v/nemotron-speech-streaming-en-0.6b/tokenizer.json", "/asr/out/nemotron_tokenizer.json")
from front import Show, PIECE, clean
from live import Live, P
from net import Net, load
ap = argparse.ArgumentParser(); ap.add_argument("--fast", default="/v/ft/e.pt"); ap.add_argument("--heads", default="0:1,1:2,2:3", help="of the fast model, by place, with their weights in the vote"); ap.add_argument("--orig", type=float, default=5, help="weight of each copy of the original model"); ap.add_argument("--votes", type=float, default=2); ap.add_argument("--n", type=int, default=20); ap.add_argument("--sets", default="test_clean,test_other,voxpopuli,spgispeech,common_voice,earnings22,ami"); ap.add_argument("--rt", type=int, default=0); ap.add_argument("--name", default="serve"); a = ap.parse_args()
fast = load(a.fast); hs = [int(x.split(":")[0]) for x in a.heads.split(",")]; hw = [float(x.split(":")[1]) for x in a.heads.split(",")]; fast.heads = torch.nn.ModuleList(fast.heads[i] for i in hs); orig = Net(leads=((0, 0),)).eval().cuda(); F_, O_ = Live(fast, torch.float32), Live(orig, torch.float32); BP = {0, 2, 4, 6}; import gc; gc.collect(); gc.disable()


class Words:
    """a stream's words from its tokens"""
    def __init__(self): self.w = []
    def add(self, toks):
        for k in toks:
            p = PIECE[int(k)]
            if p.startswith("▁") or not self.w: self.w.append(clean(p))
            else: self.w[-1] += clean(p)
        return [x for x in self.w if x]


def run(x, rt=False):
    """-> [(moment it was ready, words)], the fast step's times, the original's"""
    F_.reset(); O_.reset(); keys = [(p, h) for p in range(P) for h in range(len(hs))] + [(p, 99) for p in BP]; W = {k: Words() for k in keys}; n = sum(hw) * P + a.orig * len(BP); S = Show(keys, {99: a.orig}, dict(enumerate(hw)), a.votes / n); out, last, tf, to = [], [], [], []
    s = torch.from_numpy(np.concatenate([x, np.zeros(16400, np.float32)])); F_.win[-40:] = s[:40].cuda(); O_.win[-40:] = s[:40].cuda(); buf = s.pin_memory(); free = 0.0; T0 = time.perf_counter()
    for i in range((len(s) - 400) // 160):
        at = (160 * i + 200) / 16000  # the step's last sample has arrived
        if rt:
            while time.perf_counter() - T0 < at: pass
        t = time.perf_counter(); ph, o = F_.step(buf[160 * i + 40: 160 * i + 200]); new = {(ph, h): W[ph, h].add(q) for h, q in enumerate(o) if q}; D = S.update(new) if new else last; dt = time.perf_counter() - t; tf.append(dt); start = max(at, free); free = start + dt
        if D != last: last = list(D); out.append(((time.perf_counter() - T0) if rt else free, last))
        t = time.perf_counter()
        if ph in BP: p2, o = O_.step(buf[160 * i + 40: 160 * i + 200]); D = S.update({(ph, 99): W[ph, 99].add(o[0])}) if o[0] else last
        else: O_.skip(buf[160 * i + 40: 160 * i + 200]); D = last
        dt = time.perf_counter() - t; to.append(dt); free += dt
        if D != last: last = list(D); out.append(((time.perf_counter() - T0) if rt else free, last))
    return out, tf, to


res, TF, TO = [], [], []
for s in a.sets.split(","):
    me = json.load(open(f"/v/ls/{s}.json")); au = np.load(f"/v/ls/{s}.npy", mmap_mode="r")
    for i in np.random.default_rng(0).permutation(len(me))[: a.n]: o, tf, to = run(np.asarray(au[me[i]["at"]: me[i]["at"] + me[i]["n"]], np.float32) / 32768, a.rt); res.append((s, int(i), o)); TF += tf[20:]; TO += to[20:]
    json.dump(me, open(f"/out/{s}.json", "w"))
json.dump(res, open(f"/out/{a.name}.json", "w")); q = lambda x: f"median {np.median(x) * 1e3:.2f} ms, p95 {np.percentile(x, 95) * 1e3:.2f}, p99 {np.percentile(x, 99) * 1e3:.2f}, max {max(x) * 1e3:.1f}"
print(f"{torch.cuda.get_device_name()}, {'real time' if a.rt else 'audio clock'}; {len(res)} utterances, {len(TF)} ticks of 10 ms\nfast step and text: {q(TF)}\noriginal's step and text: {q(TO)}\nboth: {q(np.array(TF) + np.array(TO))}; ticks over 10 ms: {np.mean(np.array(TF) + np.array(TO) > .01) * 100:.2f} %")
