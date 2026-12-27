"""Serve one Live connection at a time on a long-lived inference engine."""

import asyncio
import importlib
import json
import os
import queue
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import backends
import runtime_files
import wire

sys.dont_write_bytecode = True


def options(run):  # settings can change between sessions without a restart
    p = run / "options.json"
    return json.loads(p.read_text()) if p.exists() else {}


class Quiet:
    """A client that sends no input during warm-up."""

    def send(self, *a):
        return 0

    def recv(self, ms):
        time.sleep(ms / 1e3)

    def rtt(self):
        return 0

    def waiting(self):
        return 0


def reload_code(backend):
    """Reload only modules in use. A subclass must see the new base class."""
    for name in (*runtime_files.MODULES, backend.__name__, *runtime_files.COMPACT_MODULES):
        if name in sys.modules:
            importlib.reload(sys.modules[name])


def version():
    root = Path(__file__).parent
    files = (root / name for name in runtime_files.reload_files(compact=True))
    return tuple(p.stat().st_mtime_ns for p in files if p.is_file())


async def touch(p):
    """Shows that somebody is connected; without that the server stops by itself after a while."""
    while True:
        p.touch()
        await asyncio.sleep(5)


async def hear(run, s):
    """Connects a session's sound to ears.py and its sentences to the session."""
    if not (run / "ears.sock").exists():
        return None
    r, w = await asyncio.open_unix_connection(str(run / "ears.sock"))
    w.write(b"\0\0\0\0")
    loop = asyncio.get_running_loop()
    s.o["audio"] = lambda t, b: loop.call_soon_threadsafe(
        w.write, len(b[4:]).to_bytes(4, "little") + b[4:]
    )  # (number, time, samples) -> (time, samples)

    async def back():
        try:
            while line := await r.readline():
                m = json.loads(line)
                if "sentence" in m:
                    s.heard(m)
                else:
                    s.link.send(wire.LOG, wire.ctrl(words=m["words"]))
        finally:
            w.close()

    return asyncio.create_task(back())


async def main(run, argv, *, backend=None, wait_for_go=True):
    if backend is None:
        backend = backends.load(os.environ.get("LIVE_ENGINE", "vllm"))
    net = wire.Net(os.environ["LIVENET"])
    listener = net.listen(int(os.environ.get("LIVE_PORT", "9000")))
    links = queue.Queue()
    serving = False
    if not listener:
        sys.exit(f"cannot listen on port {os.environ.get('LIVE_PORT', '9000')}")

    def accept():
        while True:
            l = net.accept(listener, 1000)
            if l is None:
                continue
            if serving:
                links.put(l)
            else:
                l.send(wire.LOG, wire.ctrl(error="the model is still loading"))
                time.sleep(0.3)
                l.close()

    threading.Thread(target=accept, daemon=True).start()
    while wait_for_go and not (run / "go").exists():
        await asyncio.sleep(0.1)
    t0 = time.time()
    async with backend.client(argv) as engine:
        sizes = [tuple(x) for x in options(run).get("sizes", [[1920, 1088]])]
        while True:
            try:
                opts = options(run)
                cls, frames = backend.bind(engine, opts)
                await cls.warm(engine, frames, sizes, opts, Quiet())
                break
            except Exception:
                if not backend.retry_warmup:
                    raise
                import traceback

                traceback.print_exc()
                print("warm-up failed; waiting for new code", flush=True)
                before = version()
                while version() == before:
                    await asyncio.sleep(0.3)
                await asyncio.sleep(0.3)
                reload_code(backend)
        ears_p = None

        async def ears_up():  # speech to text, its own process on the same GPU; only now, so that the engine measured an empty GPU
            nonlocal ears_p
            import subprocess

            me, sock = Path(__file__).parent / "ears.py", run / "ears.sock"
            if not os.environ.get("ASR_DIR") or (
                ears_p and ears_p.poll() is None and ears_p.m == me.stat().st_mtime
            ):
                return
            if ears_p:
                ears_p.kill()
                ears_p.wait()
            sock.unlink(missing_ok=True)
            ears_p = subprocess.Popen([sys.executable, str(me), str(sock)])
            ears_p.m = me.stat().st_mtime
            t = time.time()
            while not sock.exists() and ears_p.poll() is None and time.time() - t < 240:
                await asyncio.sleep(0.2)

        await ears_up()
        serving = True
        (run / "ready").write_text(f"{time.time() - t0:.0f}")
        print(f"ready after {time.time() - t0:.0f} s", flush=True)
        k = 0
        while True:
            try:
                link = links.get_nowait()
            except queue.Empty:
                await ears_up()
                await asyncio.sleep(0.02)
                continue
            k += 1
            reload_code(backend)
            o = options(run)
            print(f"session {k}: round trip {link.rtt():.1f} ms, options {o}", flush=True)
            cls, frames = backend.bind(engine, o, frames)
            s = cls(engine, link, frames, o)
            try:
                ears = await hear(run, s)
            except OSError:
                if not s.optional_audio:
                    raise
                print("Speech recognition unavailable", flush=True)
                ears = None
            beat = asyncio.create_task(touch(run / "active"))

            async def newest():  # a new connection (it knows the key) takes over: the old one may be dead without having said so
                while links.empty() and not s.closed:
                    await asyncio.sleep(0.02)
                s.closed = True
                s.wake.set()

            over = asyncio.create_task(newest())
            try:
                await s.run()
            except Exception:
                import traceback

                traceback.print_exc()
                s.closed = True
            beat.cancel()
            over.cancel()
            if ears:
                ears.cancel()
            if s.dumping:
                await asyncio.gather(*s.dumping, return_exceptions=True)
            # Only complete logs may be picked up by the launcher.
            log = run / f"session{k:05d}.json"
            if s.timestamp_logs and o.get("timestamp_logs"):
                log = run / f"session{time.time_ns()}.json"
            tmp = log.with_suffix(".tmp")
            tmp.write_text(json.dumps(s.log))
            tmp.replace(log)
            print(f"session {k} over: {len(s.log)} entries", flush=True)
            await asyncio.sleep(0.5)
            link.close()


if __name__ == "__main__":
    asyncio.run(main(Path(sys.argv[1]), sys.argv[2:]))
