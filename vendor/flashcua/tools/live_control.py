"""Local session storage and Mac endpoint delivery for the Live launchers."""
import json
import os
import shlex
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path, PurePosixPath

HERE = Path(__file__).resolve().parents[1] / "live"
NET = Path(os.getenv("CARGO_TARGET_DIR", HERE.parent / ".target")) / "release"


def save_session(folder, records, events):
    """Keep the historical filenames. A new session must never replace an older log."""
    stem = time.strftime("session_%H%M%S")
    existing = [HERE / ".run", HERE.parent / "inkling/.run", HERE.parent / "deepseek/.run"]
    candidate = folder / (stem + ".json")
    while True:
        if not any((d / candidate.name).exists() for d in existing):
            try:
                output = candidate.open("x")
                break
            except FileExistsError:
                pass
        candidate = folder / f"{stem}_{time.time_ns()}.json"
    with output:
        json.dump(records, output)
    if events:
        directory = candidate.with_suffix("")
        directory.mkdir(exist_ok=True)
        (directory / "events.gpu.jsonl").write_text("\n".join(events) + "\n")
    return candidate


def write_private(path, value):
    """Write a complete, owner-only client configuration, including on refresh."""
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as tmp:
        try:
            tmp.write(value)
            tmp.close()
            Path(tmp.name).replace(path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def mac_exec(mac, command, timeout=30):
    return subprocess.run(["ut", "exec", f"@{mac}", command], capture_output=True,
                          text=True, check=True, timeout=timeout)


@contextmanager
def mac_file(mac, source):
    """Copy through a private directory. No key in the command or its error text."""
    setup = 'umask 077; mkdir -p "$HOME/live" && mktemp -d "$HOME/live/.ufv.XXXXXXXX"'
    folder = PurePosixPath(mac_exec(mac, setup).stdout.strip())
    if not folder.is_absolute() or not folder.name.startswith(".ufv.") or "\n" in str(folder):
        raise RuntimeError("Could not create the transfer directory on the Mac")
    dest = folder / "config"
    path = shlex.quote(str(dest))
    try:
        subprocess.run(["ut", "cp", str(source), f"{mac}:{dest}"], capture_output=True,
                       check=True, timeout=30)
        yield path
    finally:
        mac_exec(mac, f"rm -f {path} && rmdir {shlex.quote(str(folder))}")


def probe(hosts):
    if command := os.getenv("PROBE"):
        return subprocess.run([*shlex.split(command), "probe", *hosts], capture_output=True,
                              text=True, timeout=60)
    if mac := os.getenv("MAC"):
        with tempfile.NamedTemporaryFile("w") as key:
            key.write(os.environ["LIVE_KEY"])
            key.flush()
            with mac_file(mac, key.name) as path:
                cmd = f'LIVE_KEY="$(cat {path})" "$HOME/live/net/target/release/livenet" probe '
                return mac_exec(mac, cmd + shlex.join(hosts), timeout=60)
    return subprocess.run([str(NET / "livenet"), "probe", *hosts], capture_output=True,
                          text=True, timeout=60)


def tell_mac(relay, *, folder=None, asr=None):
    """The app reads the address, key and speech mode from ~/live/endpoint.json."""
    if mac := os.environ.get("MAC"):
        folder = Path(folder or os.environ.get("LIVE_RUN", HERE / ".run"))
        path = folder / "endpoint.json"
        if asr is None:
            asr = os.environ.get("LIVE_ASR", "1")
        write_private(path, json.dumps(dict(relay=relay, key=os.environ["LIVE_KEY"], asr=asr)))
        with mac_file(mac, path) as remote:
            mac_exec(mac, f'chmod 600 {remote} && mv -f {remote} "$HOME/live/endpoint.json"')
