"""Live speech to text: WebSocket /listen. In: binary messages of 16 kHz mono int16 samples, any size; the text message "end" closes the speech.
Out, the moment it is known: {"text": piece, "heard": seconds of audio received so far}. The pieces put together are the text; nothing is ever taken back. One stream at a time."""
import asyncio, gc, hmac, json, os, sys, time
from concurrent.futures import ThreadPoolExecutor
import numpy as np, torch
sys.path.insert(0, "/asr/x2")
from aiohttp import web, WSMsgType
from transformers import AutoProcessor
from engine import Engine
from stream import Stream
P = "/v/X2Streaming-ASR-4B-1009"; KEY = os.environ["ASR_KEY"]; one = ThreadPoolExecutor(1)


def load():
    global E, tk
    E = Engine(P); E.thr.fill_(float(os.environ.get("WRITE_AT", "0.03"))); tk = AutoProcessor.from_pretrained(P).tokenizer; s = Stream(E, tk, lambda *_: None); s.feed(np.zeros(32000, np.float32)); gc.collect(); gc.freeze()


async def listen(q):
    if not hmac.compare_digest(q.headers.get("Authorization", ""), "Bearer " + KEY): return web.Response(status=401, text="unauthorized\n")
    if q.app["busy"].locked(): return web.Response(status=503, text="another stream is open\n")
    async with q.app["busy"]:
        ws = web.WebSocketResponse(compress=False, max_msg_size=1 << 22); await ws.prepare(q); loop = asyncio.get_running_loop(); out = asyncio.Queue()
        async def send():
            while (m := await out.get()) is not None: await ws.send_str(m)
        job = asyncio.create_task(send()); say = lambda t, h: loop.call_soon_threadsafe(out.put_nowait, json.dumps({"text": t, "heard": h / 16000})); st = await loop.run_in_executor(one, lambda: Stream(E, tk, say)); odd = b""
        try:
            async for m in ws:
                if m.type == WSMsgType.BINARY: d = odd + m.data; k = len(d) & ~1; odd = d[k:]; await loop.run_in_executor(one, st.feed, np.frombuffer(d[:k], np.int16).astype(np.float32) / 32768)
                elif m.type == WSMsgType.TEXT and m.data == "end": break
                elif m.type == WSMsgType.TEXT and m.data.startswith("ping"): await ws.send_str(json.dumps({"pong": m.data[4:]}))
            await loop.run_in_executor(one, st.feed, np.zeros(16000, np.float32)); await asyncio.sleep(0); t = np.array(st.took or [0]) * 1e3; out.put_nowait(json.dumps({"end": True, "steps": len(st.took), "step_ms_median": round(float(np.median(t)), 2), "step_ms_max": round(float(t.max()), 2), "restarts": st.resets})); out.put_nowait(None); await job
        finally: job.cancel(); await ws.close()
        return ws


if __name__ == "__main__":
    one.submit(load).result(); a = web.Application(); a["busy"] = asyncio.Lock(); a.router.add_get("/listen", listen)
    async def health(q): return web.Response(text="ok\n")
    a.router.add_get("/health", health); web.run_app(a, host="0.0.0.0", port=8000, print=None)
