"""Build Modal app definitions with the SDK, without credentials or deployment.

Run after live/net/build.sh and tools/prepare.py all. Each app gets a fresh
interpreter because Python imports and Modal app registries are process-wide.
"""
import json
import os
import runpy
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LIVE = "live/modal_live.py"
DEV = "deepseek/dev.py"
CASES = [
    (LIVE, {}),
    (DEV, {}),
    (LIVE, {"GPU": "B300", "LIVE_ASR": "0", "LIVE_QWEN_PROCESSOR": "/models/processor"}),
    (LIVE, {"GPU": "B200"}),
    (LIVE, {"LIVE_MODEL": "inkling"}),
    (LIVE, {"LIVE_MODEL": "inkling", "SIZES": "[[1600,896]]"}),
    (LIVE, {"LIVE_MODEL": "deepseek"}),
    (LIVE, {"LIVE_MODEL": "deepseek", "DS_TP": "2"}),
    (LIVE, {"LIVE_MODEL": "glimmer"}),
]
APPS = """
q4/modal_dl.py q4/modal_q4.py q4/kern/modal_kern.py q4/tokcheck.py
glimmer/modal_g.py glimmer/kern/modal_k.py
inkling/download.py inkling/modal_i.py inkling/replay.py
inkling/tinker/modal_stock.py inkling/tinker/modal_tinker.py
deepseek/download.py deepseek/modal_d.py deepseek/replay.py
asr/modal_asr.py asr/modal_live.py
live/net/hosts.py live/real/bench.py live/real/lag.py live/real/probe.py
kit/modal_app.py kit/modal_mk.py kit/modal_quant.py
modal_run/build_only.py modal_run/probe.py
ril/modal_merge.py ril/modal_quant27.py ril/modal_ril.py ril/modal_train.py ril/nettest/modal_net.py
""".split()


def check_live(mod, mounts):
    name = os.getenv("LIVE_MODEL", "qwen4")
    model = mod["v1"]
    opts = mod["launch_options"]()
    args = mod["engine_args"](opts["maxlen"])
    reload_options = mod["session_options"]
    get = lambda flag: args[args.index(flag) + 1]
    assert get("--max-model-len") == "131072"
    assert json.loads(get("--limit-mm-per-prompt")) == {"image": 1024}
    assert "--chat-template" not in args and "--chat-template-content-format" not in args
    assert "/live/session.py" in mounts and "/livenet.so" in mounts
    ds_files = {"/live/deepseek/mac_policy.py", "/live/deepseek/compact_dsml.py", "/live/deepseek/live_session.py"}
    assert {p for p in mounts if p.startswith("/live/deepseek/")} == (ds_files if name == "deepseek" else set())
    assert "/live/compact.py" not in mounts
    if name != "deepseek":
        assert "compact" not in opts and "settle_ms" not in opts
    if name != "glimmer":
        from tools.prepare import PROFILES, digest, read_tree
        profile = "deepseek" if name == "deepseek" else "live"
        assert digest(read_tree(Path(os.environ["V1_SRC"]) / "vllm_patch")) == PROFILES[profile]["sha256"]
    spec = json.loads(get("--speculative-config"))
    gpu = model.B300["gpu"]
    assert ("/v" in mod["VOLUMES"]) == bool(opts["env"]["ASR_DIR"]) == (os.getenv("LIVE_ASR") != "0")
    assert opts["processor"] == os.getenv("LIVE_QWEN_PROCESSOR")
    sizes = opts["sizes"]
    original = {"sizes": sizes}
    assert reload_options(original, {}) == original
    assert reload_options(original, {"options": {"shots": 1}}) == {**original, "shots": 1}
    assert reload_options(original, {"options": {"sizes": [[640, 320]]}})["sizes"] == [[640, 320]]
    assert original["sizes"] == sizes
    if name == "qwen4":
        assert gpu == os.getenv("GPU", ["B300", "B200"])
        assert sizes == [[1280, 736], [1920, 1088]]
        assert model.MODEL.endswith("Qwen4-35B-A3B-NVFP4")
        assert spec["method"] == "mtp" and spec["num_speculative_tokens"] == 5
        assert model.ENV["VLLM_Q4_MONO"] == "1" and model.TOKENS == 6
        assert model.COMMIT == (ROOT / "live/VLLM_BASE").read_text().strip()
    elif name == "inkling":
        assert gpu == "B300:2" and get("--tensor-parallel-size") == "2"
        assert spec["method"] == "dspark" and spec["num_speculative_tokens"] == 7
        assert model.serving_dir().endswith("Inkling-2-Small") and "/ilive/live_i.py" in mounts
        assert sizes == json.loads(os.getenv("SIZES", "[[1280,736]]"))
    elif name == "deepseek":
        tp = os.getenv("DS_TP", "4")
        assert gpu == f"B300:{tp}" and get("--tensor-parallel-size") == tp
        assert spec["method"] == "dspark" and sizes == [[1600, 896]]
        assert model.serving_dir().endswith("DeepSeek-V4.1-Flash-1214") and "/dlive/live_d.py" in mounts
        assert opts["compact"] and opts["effort"] == "low" and opts["settle_ms"] == 100
        assert model.ENV["VLLM_RT_PREENCODE"] == "1"
        assert ("--additional-config" in args) == (tp == "4")
        if tp == "4":
            assert json.loads(get("--additional-config"))["decode_backend"] == "latency_specialized"
            assert get("--kv-cache-dtype") == "fp8"
    else:
        assert name == "glimmer" and gpu == "B300" and sizes == [[1344, 896]]
        assert spec["method"] == "dflash" and spec["num_speculative_tokens"] == 15
        assert "/glive/live_g.py" in mounts and "/patch/vllm" in mounts
    return f"{name} {gpu} {sizes}"


def check_coordinator(mod):
    """Exercise the local part of the launcher with in-memory workers."""
    import contextlib
    import io
    import secrets
    from types import SimpleNamespace
    from unittest.mock import patch

    run = mod["run_live"]
    g = run.__globals__
    with tempfile.TemporaryDirectory() as tmp, contextlib.redirect_stdout(io.StringIO()):
        d = Path(tmp)
        save = mod["save_session"]
        with patch("time.strftime", return_value="session_123456"):
            first = save(d, [1], ["1"])
            second = save(d, [2], ["2"])
        assert first.name == "session_123456.json" and first != second
        for k, path in enumerate([first, second], 1):
            assert json.loads(path.read_text()) == [k]
            assert (path.with_suffix("") / "events.gpu.jsonl").read_text() == f"{k}\n"

        # Keep the lower RTT and exercise an explicit stop after saving a log.
        def worker(run_id, k, hours, idle):
            if k == 2:
                raise RuntimeError("not scheduled")
            yield {"relay": f"host{k}:9000", "gpu": "test"}
            yield {"ready": 0, "log": ""}
            yield {"session": [k], "log": ""}
            yield {"stopped": True}

        def probe(hosts):
            assert set(hosts) == {"host0:9000", "host1:9000"}
            return SimpleNamespace(stdout="host2:9000 1\nhost1:9000 4.0\nhost0:9000 10.2\n")

        endpoint = d / "endpoint"
        box = {}
        remote = SimpleNamespace(remote_gen=worker)
        settings = {"RUN_ID": "test", "LIVE_RUN": tmp, "LIVE_KEY": secrets.token_hex(12)}
        with patch.dict(os.environ, settings), patch.dict(g, server=remote, box=box, probe=probe):
            calls = []
            with patch.dict(g, tell_mac=calls.append):
                run(3, 1.0, 0)
            assert calls == ["host1:9000"]
            assert [box[f"test/{k}"] for k in range(3)] == [False, True, False]
            assert not endpoint.exists() and len(list(d.glob("session*.json"))) == 3

            def fail(endpoint):
                raise OSError("failed to deliver endpoint")

            with patch.dict(g, tell_mac=fail):
                try:
                    run(3, 1.0, 0)
                except OSError:
                    pass
                else:
                    raise AssertionError("lost the endpoint delivery error")
            assert box["test/ctl"]["stop"] and not endpoint.exists()

            remote.remote_gen = lambda *args: iter(())
            try:
                run(2, 1.0, 0)
            except SystemExit as exc:
                assert "probe stage" in str(exc)
            else:
                raise AssertionError("no workers available")
            assert not box["test/0"] and not box["test/1"]

        # Verify privacy of both the refreshed file and the transfer commands.
        expected = settings["LIVE_KEY"]
        settings["MAC"] = "test"
        path = d / "endpoint.json"
        path.touch(mode=0o644)
        path.chmod(0o644)
        commands = []

        def fake_run(args, **kwargs):
            commands.append(args)
            assert expected not in " ".join(args)
            if args[:2] == ["ut", "cp"]:
                assert expected in Path(args[2]).read_text()
            return SimpleNamespace(stdout="/test/live/.ufv.12345678")

        with patch.dict(os.environ, settings), patch("subprocess.run", fake_run):
            mod["tell_mac"]("test:9000")
            mod["probe"](["test:9000"])
        assert path.stat().st_mode & 0o777 == 0o600
        assert json.loads(path.read_text()) == dict(relay="test:9000", key=expected, asr=mod["ASR"])
        assert sum(cmd[:2] == ["ut", "cp"] for cmd in commands) == 2


def check_dev(mod):
    """Build the dev worker and HTTP commands without a Sandbox or GPU."""
    from unittest.mock import patch
    main = mod["main"]
    script = main.__globals__
    commands = []

    def record(sb, cmd, **kwargs):
        subprocess.run(["bash", "-n", "-c", cmd], check=True)
        commands.append(cmd)
        return 0, ""

    with tempfile.TemporaryDirectory() as tmp, patch.dict(
        script, box=object, STATE=Path(tmp), put=lambda *args: None, sh=record,
    ):
        main("worker", "worker", "0,1", '{"label":"test"}')
        assert "/bin/python /w/worker.py" in commands[-1]
        for devices in ("0,1", "0,1,2,3"):
            main("serve", "test", devices, "8000")
            args = json.loads((Path(tmp) / "serve_test.json").read_text())["args"]
            tp = len(devices.split(","))
            assert args[args.index("--tensor-parallel-size") + 1] == str(tp)
            assert ("--additional-config" in args) == (tp == 4)
            assert ("--kv-cache-dtype" in args) == (tp == 4)
        assert len(commands) == 3


def check_server_files(script, sources):
    """Import only what the launcher ships and reload it between connections."""
    if script == LIVE:
        adapter = "backends.vllm"
    elif script == "inkling/tinker/modal_tinker.py":
        adapter = "engine"
    elif script == "inkling/tinker/modal_stock.py":
        adapter = "engine_vllm"
    else:
        return

    with tempfile.TemporaryDirectory() as tmp:
        for remote, source in sources.items():
            dest = Path(tmp) / remote.lstrip("/")
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, dest)
        subprocess.run([sys.executable, "-I", "-B", "-c", """
import importlib, sys
from pathlib import Path
sys.path[:0] = [str(Path("live").resolve()), str(Path("itk").resolve())]
import runtime_files, session, server
adapter = importlib.import_module(sys.argv[1])
compact = sys.argv[2] == "deepseek"
if compact:
    from deepseek import live_session
for name in runtime_files.reload_files(compact):
    assert (Path("live") / name).is_file(), name
server.reload_code(adapter)
assert issubclass(adapter.Session, session.Session)
if compact:
    assert issubclass(live_session.Session, adapter.Session)
""", adapter, os.environ.get("LIVE_MODEL", "")], cwd=tmp, check=True)


def check_one(script):
    def deny_network(event, args):
        if event in {"socket.connect", "socket.getaddrinfo"}:
            raise RuntimeError("Launcher checks must work offline")

    sys.addaudithook(deny_network)
    import modal

    mounts = set()
    sources = {}
    commands = []
    run_commands = modal.Image.run_commands

    def record(self, *steps, **kwargs):
        commands.extend(step for step in steps if isinstance(step, str))
        return run_commands(self, *steps, **kwargs)

    modal.Image.run_commands = record

    def checked(method, directory):
        def wrapper(self, local_path, remote_path, *args, **kwargs):
            path = Path(local_path)
            if not (path.is_dir() if directory else path.is_file()):
                raise FileNotFoundError(f"{path} for {remote_path}")
            mounts.add(str(remote_path))
            if not directory and str(remote_path).startswith(("/live/", "/itk/")):
                sources[str(remote_path)] = path
            return method(self, local_path, remote_path, *args, **kwargs)
        return wrapper

    modal.Image.add_local_file = checked(modal.Image.add_local_file, False)
    modal.Image.add_local_dir = checked(modal.Image.add_local_dir, True)
    source = ROOT / script
    sys.path.insert(0, str(source.parent))
    mod = runpy.run_path(str(source), run_name=source.stem)
    if script == DEV:
        check_dev(mod)
        print(f"OK {DEV} worker, TP2 and TP4")
        return
    assert isinstance(mod["app"], modal.App)
    check_server_files(script, sources)
    info = check_live(mod, mounts) if script == LIVE else ""
    if script == LIVE:
        # The decoder is part of the image. Test its smoke check locally too.
        python = mod["v1"].PY
        pin = next(line for line in (ROOT / "tools/requirements-test.txt").read_text().splitlines()
                   if line.startswith("av=="))
        install = next(shlex.split(cmd) for cmd in commands if pin in cmd)
        assert install[install.index("--python") + 1] == python
        check = next(shlex.split(cmd) for cmd in commands if "av.CodecContext.create" in cmd)
        assert check[:2] == [python, "-c"] and "hevc" in check[2]
        subprocess.run([sys.executable, "-I", "-c", check[2]], check=True)
    if script == LIVE and not os.getenv("LIVE_MODEL"):
        check_coordinator(mod)
    print(f"OK {script} {info} ({len(mounts)} mount paths)")


def main():
    if not __debug__:
        sys.exit("Run this check without Python optimization flags")
    if len(sys.argv) > 1:
        check_one(sys.argv[1])
        return
    keys = ("PATH", "TMPDIR", "CARGO_TARGET_DIR", "UFV_BUILD_DIR", "VLLM_SOURCE")
    common = {k: os.environ[k] for k in keys if k in os.environ}
    cases = CASES + [(script, {}) for script in APPS]
    failed = []
    with tempfile.TemporaryDirectory() as home:
        common.update(HOME=home, MODAL_CONFIG_PATH=f"{home}/empty.toml", UFV_OFFLINE="1")
        for script, settings in cases:
            status = subprocess.run([sys.executable, "-I", "-B", __file__, script],
                                    cwd=ROOT, env={**common, **settings})
            if status.returncode:
                failed.append((script, settings))
    if failed:
        raise SystemExit(f"{len(failed)} failed: {failed}")
    print(f"{len(cases)} launcher checks passed")


if __name__ == "__main__":
    main()
