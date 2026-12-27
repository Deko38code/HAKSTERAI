"""Speak a file (or raw 16 kHz mono int16 from stdin: "-") to the running server in real time and print the text as it comes.   asr/serve.sh say <audio file> [--json out.json]"""
import argparse, asyncio, json, shutil, subprocess, sys, time, wave
from pathlib import Path
import aiohttp
H = Path(__file__).resolve().parent; ap = argparse.ArgumentParser(); ap.add_argument("file"); ap.add_argument("--json"); ap.add_argument("--ms", type=int, default=10, help="audio per message"); a = ap.parse_args(); N = a.ms * 32


def samples(f):
    try:
        w = wave.open(f)
        if (w.getframerate(), w.getnchannels(), w.getsampwidth()) == (16000, 1, 2): return w.readframes(w.getnframes())
    except wave.Error: pass
    if not shutil.which("ffmpeg"): sys.exit("needs ffmpeg for anything but a 16 kHz mono 16-bit wav")
    return subprocess.run(["ffmpeg", "-v", "error", "-i", f, "-f", "s16le", "-ac", "1", "-ar", "16000", "-"], capture_output=True, check=True).stdout


async def main():
    x = None if a.file == "-" else samples(a.file); url, key = (H / ".endpoint").read_text().strip(), (H / ".key").read_text().strip(); ev, rtt = [], []
    async with aiohttp.ClientSession() as s, s.ws_connect(url + "/listen", headers={"Authorization": "Bearer " + key}, compress=0) as ws:
        for _ in range(20): t = time.perf_counter(); await ws.send_str("ping"); await ws.receive(); rtt.append(time.perf_counter() - t)
        T0 = time.perf_counter()
        async def send():
            if a.file == "-":
                loop = asyncio.get_running_loop()
                while d := await loop.run_in_executor(None, sys.stdin.buffer.read, N): await ws.send_bytes(d)
            else:
                for i in range(0, len(x), N):
                    await asyncio.sleep(max(0, T0 + (i + N) / 32000 - time.perf_counter())); await ws.send_bytes(x[i: i + N])  # a message leaves when its last sample has been spoken
            await ws.send_str("end")
        job = asyncio.create_task(send()); job.add_done_callback(lambda j: j.cancelled() or j.exception() and asyncio.ensure_future(ws.close())); end = {}
        async for m in ws:
            if m.type != aiohttp.WSMsgType.TEXT: break
            d = json.loads(m.data)
            if d.get("end"): end = d; break
            ev.append((time.perf_counter() - T0, d["text"], d["heard"])); print(d["text"], end="", flush=True)
        await job
    rtt.sort(); print(f"\n\nnetwork there and back: {rtt[10] * 1e3:.0f} ms | server: {end}"); a.json and json.dump(dict(ev=ev, rtt=rtt[10], end=end), open(a.json, "w"))


asyncio.run(main())
