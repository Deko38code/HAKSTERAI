"""A persistent box of four B300s on Modal for DeepSeek-V4.1-Flash-1214 work: the image, kernels and weights stay warm between experiments.
    python deepseek/dev.py up [hours]           start it (its id in deepseek/.dev/sandbox)
    python deepseek/dev.py sh '<command>'       run a command in it, print the output
    python deepseek/dev.py put <local> <remote> | get <remote> <local>
    python deepseek/dev.py worker <name> <gpus> [json engine settings]     an engine that stays loaded and answers job files (worker.py)
    python deepseek/dev.py job <name> <cases.pkl> [tag]                    give it a job and wait for the answers (deepseek/out/job_*.json)
    python deepseek/dev.py tunnels | down"""
import json, os, re, shlex, sys, time
from pathlib import Path
import modal
HERE = Path(__file__).parent; ROOT = HERE.parent; STATE = HERE / ".dev"
sys.path[:0] = [str(HERE), str(ROOT / "v1"), str(ROOT.resolve())]
from tools.prepare import set_live_source

for name in ("MODAL_PROFILE", "MODAL_ENVIRONMENT"):
    setting = ROOT / ".local" / name
    if setting.is_file():
        os.environ.setdefault(name, setting.read_text().strip())


def box():
    return modal.Sandbox.from_id((STATE / "sandbox").read_text().strip())


def sh(sb, cmd, quiet=False, timeout=3600):
    p = sb.exec("bash", "-lc", cmd, timeout=timeout); out = p.stdout.read(); err = p.stderr.read(); p.wait()
    if not quiet: print(out, end=""); print(err, end="", file=sys.stderr)
    return p.returncode, out


def put(sb, local, remote):
    directory = os.path.dirname(remote)
    if directory:
        sh(sb, f"mkdir -p {shlex.quote(directory)}", quiet=True)
    sb.filesystem.write_bytes(Path(local).read_bytes(), remote)


def main(cmd, *a):
    if cmd in ("-h", "--help"):
        print(__doc__)
        return
    STATE.mkdir(exist_ok=True)
    if cmd in ("up", "serve", "bench", "worker"):
        set_live_source()
    if cmd in ("serve", "worker", "job", "stop", "ready"):
        for name in a if cmd == "ready" else a[:1]:
            if not re.fullmatch(r"[a-zA-Z0-9_-]+", name):
                raise ValueError(f"Invalid process name: {name}")
    if cmd in ("serve", "worker"):
        if not re.fullmatch(r"[0-3](,[0-3])*", a[1]) or len(set(a[1].split(","))) != len(a[1].split(",")):
            raise ValueError("Expected a comma-separated list of distinct GPU indices from 0 to 3")
    if cmd == "up":
        import live_d as I
        env = {**I.RUN, **I.ENV, "CUDA_HOME": I.CUDA, "LIBRARY_PATH": f"{I.CUDA}/lib", "PATH": f"{I.V}/bin:{I.CUDA}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "PYTHONUNBUFFERED": "1"}
        app = modal.App.lookup("rt-deepseek-dev", create_if_missing=True); t = time.time()
        sb = modal.Sandbox.create("sleep", "infinity", app=app, image=I.image, gpu="B300:4", cpu=64, memory=int(a[1]) if len(a) > 1 else 921600, timeout=int(float(a[0] if a else 10) * 3600),
                                  volumes={"/models": I.v.models}, region="us-east", env=env, unencrypted_ports=[8000, 8001, 8002, 8003])
        (STATE / "sandbox").write_text(sb.object_id); print("sandbox", sb.object_id, f"up in {time.time() - t:.0f} s")
        sh(sb, f"test -f {I.CACHE} && mkdir -p /root/.cache && tar -xzf {I.CACHE} -C /root/.cache && echo kernel cache restored; nvidia-smi --query-gpu=name,memory.total --format=csv,noheader; free -g | head -2")
    elif cmd == "sh": sys.exit(sh(box(), a[0], timeout=int(a[1]) if len(a) > 1 else 3600)[0])
    elif cmd == "put": put(box(), a[0], a[1])
    elif cmd == "get": Path(a[1]).write_bytes(box().filesystem.read_bytes(a[0]))
    elif cmd == "worker":                         # name gpus [settings]: python worker.py in the background, its log /w/<name>.log
        sb = box(); put(sb, HERE / "worker.py", "/w/worker.py"); name, gpus = a[0], a[1]; conf = a[2] if len(a) > 2 else "{}"
        if not isinstance(json.loads(conf), dict):
            raise ValueError("Expected a JSON object of worker settings")
        (STATE / f"conf_{name}.json").write_text(conf)
        sh(sb, f"mkdir -p /w/{name}/in /w/{name}/out; test -f /w/{name}.pid && kill -9 -- -$(cat /w/{name}.pid) 2>/dev/null && sleep 5; "
               f"CUDA_VISIBLE_DEVICES={gpus} setsid nohup {__import__('live_d').V}/bin/python /w/worker.py {name} {shlex.quote(conf)} > /w/{name}.log 2>&1 < /dev/null & echo $! > /w/{name}.pid; echo started $(cat /w/{name}.pid)")
    elif cmd == "job":                            # name cases.pkl [tag]: waits for the answers
        sb = box(); name, cases = a[0], a[1]; tag = a[2] if len(a) > 2 else Path(cases).stem; j = f"{time.strftime('%m%d_%H%M%S')}_{tag}"
        if not re.fullmatch(r"[a-zA-Z0-9_.-]+", tag):
            raise ValueError("Invalid job tag")
        put(sb, cases, f"/w/{name}/in/{j}.tmp"); sh(sb, f"mv /w/{name}/in/{j}.tmp /w/{name}/in/{j}.pkl", quiet=True); t = time.time()
        while sh(sb, f"test -f /w/{name}/out/{j}.json", quiet=True)[0]:
            time.sleep(5); _, tail = sh(sb, f"tail -1 /w/{name}.log", quiet=True); print(f"\r[{time.time() - t:4.0f} s] {tail.strip()[:150]}", end="", flush=True)
        (HERE / "out").mkdir(exist_ok=True); f = HERE / f"out/job_{j}_{name}.json"
        f.write_bytes(sb.filesystem.read_bytes(f"/w/{name}/out/{j}.json"))
        print(f"\nresults: {f}")
    elif cmd == "serve":                          # name gpus port [json list of extra vllm args] [json env]: vllm serve with live_d's arguments, in the background, log /w/<name>.log
        import live_d as I; sb = box(); name, gpus, port = a[0], a[1], a[2]; extra = json.loads(a[3]) if len(a) > 3 else []; env = json.loads(a[4]) if len(a) > 4 else {}
        args = I.engine_args(len(gpus.split(",")))
        if not 1 <= int(port) <= 65535 or not port.isdigit():
            raise ValueError("Expected a port number")
        if len(extra) % 2 or not all(isinstance(x, str) for x in extra):
            raise ValueError("Extra arguments must alternate flag and value strings")
        if not all(re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_]*", key) for key in env):
            raise ValueError("Invalid environment variable name")
        for k in range(0, len(extra), 2):          # an extra flag replaces the same flag of live_d's ("--speculative-config", "null" drops it)
            if extra[k] in args: j = args.index(extra[k]); del args[j:j + 2]
            if extra[k + 1] != "null": args += [extra[k], extra[k + 1]]
        q = lambda x: "'" + x.replace("'", "'\\''") + "'"; put(sb, HERE / "client.py", "/w/client.py"); (STATE / f"serve_{name}.json").write_text(json.dumps(dict(gpus=gpus, port=port, args=args, env=env)))
        envs = " ".join(f"{k}={q(str(v))}" for k, v in env.items())
        sh(sb, f"test -f /w/{name}.pid && kill -9 -- -$(cat /w/{name}.pid) 2>/dev/null && sleep 10; CUDA_VISIBLE_DEVICES={gpus} {envs} setsid nohup {I.V}/bin/vllm serve {I.M} --port {port} --served-model-name m "
               + " ".join(q(x) for x in args) + f" > /w/{name}.log 2>&1 < /dev/null & echo $! > /w/{name}.pid; echo started $(cat /w/{name}.pid)")
    elif cmd == "bench":                          # port [n] [effort] [tag]: the client's turns against a server in the box, the lines also kept in deepseek/out/dev_bench.jsonl
        sb = box(); put(sb, HERE / "client.py", "/w/client.py"); put(sb, HERE / "trace.py", "/w/trace.py"); import live_d as I
        rc, out = sh(sb, f"cd /w && {I.V}/bin/python client.py " + " ".join(a)); (HERE / "out").mkdir(exist_ok=True)
        with open(HERE / "out/dev_bench.jsonl", "a") as f: f.write(out)
    elif cmd == "stop": sh(box(), f"kill -9 -- -$(cat /w/{a[0]}.pid) 2>/dev/null; rm -f /w/{a[0]}.pid; sleep 3; nvidia-smi --query-gpu=memory.used --format=csv,noheader | tr '\\n' ' '")
    elif cmd == "ready":                          # name...: waits until each server answers /health, printing its log's last line meanwhile
        sb = box(); t = time.time()
        for name in a:
            port = json.loads((STATE / f"serve_{name}.json").read_text())["port"]
            while sh(sb, f"curl -sf localhost:{port}/health", quiet=True)[0]:
                if sh(sb, f"kill -0 $(cat /w/{name}.pid)", quiet=True)[0]: print(f"\n{name} died:"); sh(sb, f"grep -a 'Error\\|error' /w/{name}.log | tail -20"); sys.exit(1)
                print(f"\r[{time.time() - t:4.0f} s] {name}: " + sh(sb, f"tail -c 300 /w/{name}.log | tr '\\r' '\\n' | grep -v '^\\s*$' | tail -1", quiet=True)[1].strip()[:140], end="", flush=True); time.sleep(10)
            print(f"\n{name} ready in {time.time() - t:.0f} s")
    elif cmd == "tunnels": print({p: (t.host, t.port) for p, t in box().tunnels().items()})
    elif cmd == "down": box().terminate(); print("terminated")
    else: raise SystemExit(__doc__)


if __name__ == "__main__":
    main(*(sys.argv[1:] or ["--help"]))
