"""The way of a picture from the app to the engine, with the real code (CPU): frames as tiles and as whole pictures, kept by a growing conversation. Is what the engine rebuilds what was sent?"""
import hashlib, os, sys
from pathlib import Path
os.environ.update(VLLM_RT_TENSOR_DELTA="1", VLLM_RT_PREENCODE="1", CUDA_VISIBLE_DEVICES="")
if os.getenv("LIVE_VLLM_PATH"):
    sys.path.insert(0, os.environ["LIVE_VLLM_PATH"])
import msgspec, numpy as np, torch
from vllm import rt_frame_hints as hints
from vllm.multimodal.media import image as mi
from vllm.v1.serial_utils import MsgpackDecoder, MsgpackEncoder
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ril"))
from frame_codec import delta_frame
W, H = 1920, 1088; r = np.random.default_rng(int(sys.argv[1]) if len(sys.argv) > 1 else 0); enc, dec = MsgpackEncoder(), MsgpackDecoder(torch.Tensor); kept, wrong, first = [], 0, None; raw = bytearray(W * H * 3); cur = np.frombuffer(raw, np.uint8).reshape(H, W, 3).copy(); mi._store_raw_frame("0", W, H, raw)
N = int(sys.argv[2]) if len(sys.argv) > 2 else 160; import time; T0 = time.time(); print("modules loaded", flush=True)
if N < 2:
    raise SystemExit("Need at least two frames")
compared = 0
for n in range(1, N):
    new = cur.copy(); whole = r.random() < .35
    if whole: new[:] = r.integers(0, 255, 3)                                            # the whole screen changes colour
    y, x = r.integers(0, 30), r.integers(0, 50); new[y * 32:(y + 3) * 32, x * 32:(x + 8) * 32] = r.integers(0, 255, 3)
    if whole:                                                                           # as session.py does for H.265
        raw = mi._frame_buffer(W * H * 3); np.frombuffer(raw, np.uint8).reshape(H, W, 3)[:] = new
    else: raw = mi._apply_frame_delta(str(n - 1), W, H, delta_frame(new, cur, "x", "y")[1])
    mi._store_raw_frame(str(n), W, H, raw); px = torch.frombuffer(raw, dtype=torch.uint8).view(-1, 768); cur = new
    if not np.array_equal(px.numpy().reshape(H, W, 3), new):
        raise AssertionError(f"tile reconstruction differs from input at frame {n}")
    if r.random() < .4: kept.append((px, hashlib.sha256(new).digest()))                                                  # a turn of the conversation holds on to its picture
    if n % 40 == 0: print(n, f"{time.time() - T0:.0f} s", "wrong so far", wrong, "held", len(kept), flush=True)
    if r.random() < .8:                                                                  # (some are replaced by a newer one before they are sent)
        got = dec.decode([bytes(b) for b in enc.encode(px)])
        compared += 1
        if not np.array_equal(got.numpy().reshape(H, W, 3), new):
            wrong += 1
            first = first or (n, len(kept))
if not compared:
    raise SystemExit("No frames were serialized. Increase the frame count.")
for i, (saved, checksum) in enumerate(kept):
    if hashlib.sha256(saved.numpy()).digest() != checksum:
        raise AssertionError(f"held frame {i} changed during later updates")
print(f"{N - 1} frame updates, {len(kept)} held, {compared} serialized, {wrong} rebuilt WRONG" + (f", the first at picture {first[0]}, with {first[1]} pictures held by the conversation" if first else ""))

if wrong:
    raise SystemExit(1)
