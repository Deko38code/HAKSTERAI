"""PEAR's own model server (vLLM 0.28 + their decode megakernel) on a Modal B300, serving Qwen3.8-27B with the
DFlash2 draft, measured with our trajectory replay. Third-party code (mit-han-lab/pear, Apache-2.0), run as published.

    modal run modal_pear.py
"""
import io, json, os, subprocess, tarfile, time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import modal

HERE = Path(__file__).resolve().parent
KIT = HERE.parent / "kit"
PW = "/opt/pw"
image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("curl", "git", "build-essential", "procps", "util-linux", "pciutils", "ca-certificates", "xz-utils")
    .pip_install("pillow")
    .add_local_dir(str(HERE / "pear"), "/pear", copy=True)
    .run_commands(f"mkdir -p {PW}/bin {PW}/cache && WORK_DIR={PW} bash /pear/scripts/install.sh server")
    .add_local_file(str(KIT / "data" / "episode.tar"), "/kitdata/episode.tar", copy=True)
    .add_local_file(str(KIT / "src" / "rt-main.tar.gz"), "/kitdata/rt-main.tar.gz", copy=True)
    .run_commands("mkdir -p /kitdata/episode /kitdata/src && tar -xf /kitdata/episode.tar -C /kitdata/episode --strip-components=1 "
                  "&& tar -xzf /kitdata/rt-main.tar.gz -C /kitdata/src vllm/rt_bench")
)
RIL = HERE.parent / "ril"
image = (image.add_local_dir(str(RIL / "workload"), "/ril/workload")
         .add_local_file(str(RIL / "ril_replay.py"), "/ril/ril_replay.py")
         .add_local_file(str(RIL / "passthrough.jinja"), "/ril/passthrough.jinja"))
app = modal.App("rt-pear-megakernel", image=image)
models = modal.Volume.from_name("rt-vllm-models")
NV = "/models/hf/nvidia__Qwen3.8-27B-NVFP4"; BF = "/models/hf/Qwen__Qwen3.8-27B"; DR = "/models/hf/incoai__Qwen3.8-27B-DFlash2"


@app.function(gpu="B300", cpu=16, memory=131072, timeout=2400, volumes={"/models": models})
def serve_and_replay(name: str, model: str, overrides: list, temps: list, sms: str = "", env: dict | None = None) -> dict:
    t0 = time.time()
    launcher = f"""
set -uo pipefail
export WORK_DIR={PW} LOCAL_DIR=/var/tmp/pear USER=root
RECIPE_DIR=/pear/examples/models/qwen3_8_27b_pear/deploy
source /pear/scripts/gpu_process_variables.sh {PW}/envs/server
export CUDA_VISIBLE_DEVICES=0
{chr(10).join(f'export {k}={v}' for k, v in (env or {}).items())}
{('export PEAR_NUM_SMS_DRAFT=' + sms[1:]) if sms.startswith('d') else ('export PEAR_SMS_SCAN=' + sms) if '-' in sms else ('export PEAR_NUM_SMS=' + sms) if sms else ''}
cd /pear
exec python -m pear.deploy.server.main --config-dir "$RECIPE_DIR" +qwen3_5=deploy "+gpu=gb300" \\
  "model={model}" {'' if any(o.startswith('draft=') for o in overrides) else '"draft=' + DR + '"'} "+server={{host: 0.0.0.0, port: 8000, served_model_name: qwen3_8_27b}}" \\
  hydra.run.dir=/tmp/run/hydra/x {' '.join(overrides)}
"""
    Path("/tmp/launch.sh").write_text(launcher)
    log = open("/tmp/server.log", "w")
    srv = subprocess.Popen(["bash", "/tmp/launch.sh"], stdout=log, stderr=subprocess.STDOUT)
    ready = False
    for _ in range(800):
        if srv.poll() is not None or 'PEAR_WD exiting' in open('/tmp/server.log', errors='replace').read()[-200000:] or 'PEAR_WD hard exit' in open('/tmp/server.log', errors='replace').read()[-200000:]:
            break
        if subprocess.run("curl -sf -m 2 http://127.0.0.1:8000/health", shell=True, capture_output=True).returncode == 0:
            ready = True
            break
        time.sleep(2)
    out = {"name": name, "ready": ready, "startup_s": time.time() - t0, "runs": {}, "client_log": ""}
    if ready:
        for ri, temp in enumerate(temps):
            d = f"/tmp/out/{name}_r{ri}_t{temp}"
            p = subprocess.run(["python", "/kitdata/src/vllm/rt_bench/cua_replay.py", "--port", "8000", "--out", d,
                                "--episode", "/kitdata/episode", "--turns", "40", "--temperature", str(temp),
                                "--label", name], capture_output=True, text=True)
            out["client_log"] += f"--- temp {temp}\n" + (p.stdout + p.stderr)[-2500:]
            f = Path(d) / "client.json"
            if f.exists():
                out["runs"][f"r{ri}_t{temp}"] = f.read_text()
    srv.terminate()
    out["server_log"] = "".join(open("/tmp/server.log", errors="replace").readlines()[-400:])
    out["grep"] = subprocess.run("grep -n -i -E 'megakernel|deploy kernels|error|Traceback|backend|PEAR_SMS_SCAN|PEAR_WD|^Thread|^Current thread|^  File' /tmp/server.log | cut -c1-700 | head -700",
                                 shell=True, capture_output=True, text=True).stdout
    out["seconds"] = time.time() - t0
    return out


@app.function(gpu="B300", cpu=16, memory=131072, timeout=2400, volumes={"/models": models})
def serve_and_replay_ril(name: str, model: str, overrides: list, temps: list, sms: str = "", env: dict | None = None) -> dict:
    t0 = time.time()
    launcher = f"""
set -uo pipefail
export WORK_DIR={PW} LOCAL_DIR=/var/tmp/pear USER=root
RECIPE_DIR=/pear/examples/models/qwen3_8_27b_pear/deploy
source /pear/scripts/gpu_process_variables.sh {PW}/envs/server
export CUDA_VISIBLE_DEVICES=0
{chr(10).join(f'export {k}={v}' for k, v in (env or {}).items())}
{('export PEAR_NUM_SMS_DRAFT=' + sms[1:]) if sms.startswith('d') else ('export PEAR_SMS_SCAN=' + sms) if '-' in sms else ('export PEAR_NUM_SMS=' + sms) if sms else ''}
cd /pear
exec python -m pear.deploy.server.main --config-dir "$RECIPE_DIR" +qwen3_5=deploy "+gpu=gb300" \\
  "model={model}" {'' if any(o.startswith('draft=') for o in overrides) else '"draft=' + DR + '"'} "+server={{host: 0.0.0.0, port: 8000, served_model_name: qwen3_8_27b, chat_template: /ril/passthrough.jinja, chat_template_content_format: openai, uds: /tmp/pear.sock}}" \\
  hydra.run.dir=/tmp/run/hydra/x {' '.join(overrides)}
"""
    Path("/tmp/launch.sh").write_text(launcher)
    log = open("/tmp/server.log", "w")
    srv = subprocess.Popen(["bash", "/tmp/launch.sh"], stdout=log, stderr=subprocess.STDOUT)
    ready = False
    for _ in range(800):
        if srv.poll() is not None or 'PEAR_WD exiting' in open('/tmp/server.log', errors='replace').read()[-200000:] or 'PEAR_WD hard exit' in open('/tmp/server.log', errors='replace').read()[-200000:]:
            break
        if subprocess.run("curl -sf -m 2 --unix-socket /tmp/pear.sock http://localhost/health", shell=True, capture_output=True).returncode == 0:
            ready = True
            break
        time.sleep(2)
    out = {"name": name, "ready": ready, "startup_s": time.time() - t0, "runs": {}, "client_log": ""}
    if ready:
        for ri, temp in enumerate(temps):
            d = f"/tmp/out/{name}_r{ri}_t{temp}"
            p = subprocess.run(["python", "/ril/ril_replay.py", "--uds", "/tmp/pear.sock", "--out", d, "--workload", "/ril/workload",
                                "--turns", "40", "--temperature", str(temp), "--label", name], capture_output=True, text=True)
            out["client_log"] += f"--- temp {temp}\n" + (p.stdout + p.stderr)[-2500:]
            f = Path(d) / "client.json"
            if f.exists():
                out["runs"][f"r{ri}_t{temp}"] = f.read_text()
    srv.terminate()
    out["server_log"] = "".join(open("/tmp/server.log", errors="replace").readlines()[-400:])
    out["grep"] = subprocess.run("grep -n -i -E 'megakernel|deploy kernels|error|Traceback|backend|PEAR_SMS_SCAN|PEAR_WD|^Thread|^Current thread|^  File' /tmp/server.log | cut -c1-700 | head -700",
                                 shell=True, capture_output=True, text=True).stdout
    out["seconds"] = time.time() - t0
    return out


@app.function(gpu="B300", cpu=16, memory=131072, timeout=1800, volumes={"/models": models})
def probe(script: str, pairs: str) -> dict:
    """The reference server (vLLM's kernels, no drafter) and probe_margin.py against it."""
    t0 = time.time()
    launcher = f"""
set -uo pipefail
export WORK_DIR={PW} LOCAL_DIR=/var/tmp/pear USER=root
RECIPE_DIR=/pear/examples/models/qwen3_8_27b_pear/deploy
source /pear/scripts/gpu_process_variables.sh {PW}/envs/server
export CUDA_VISIBLE_DEVICES=0
cd /pear
exec python -m pear.deploy.server.main --config-dir "$RECIPE_DIR" +qwen3_5=deploy "+gpu=gb300" \\
  "model={NV}" "+server={{host: 0.0.0.0, port: 8000, served_model_name: qwen3_8_27b}}" \\
  hydra.run.dir=/tmp/run/hydra/x kernels=null draft=null
"""
    Path("/tmp/launch.sh").write_text(launcher)
    srv = subprocess.Popen(["bash", "/tmp/launch.sh"], stdout=open("/tmp/server.log", "w"), stderr=subprocess.STDOUT)
    ready = False
    for _ in range(500):
        if srv.poll() is not None:
            break
        if subprocess.run("curl -sf -m 2 http://127.0.0.1:8000/health", shell=True, capture_output=True).returncode == 0:
            ready = True
            break
        time.sleep(2)
    res = {"ready": ready, "log": "", "out": ""}
    if ready:
        Path("/tmp/probe.py").write_text(script); Path("/tmp/pairs.json").write_text(pairs)
        p = subprocess.run(["python", "/tmp/probe.py", "/tmp/pairs.json", "/tmp/probe_out.json"], capture_output=True, text=True)
        res["log"] = (p.stdout + p.stderr)[-3000:]
        if Path("/tmp/probe_out.json").exists():
            res["out"] = Path("/tmp/probe_out.json").read_text()
    srv.terminate()
    res["seconds"] = time.time() - t0
    return res


@app.local_entrypoint()
def run_probe():
    def L(n):
        return {str(r["turn"]): r["reply"] for r in json.loads((HERE / "out" / n / "client.json").read_text())["requests"]}
    ref = L("det_nomk_nodraft_r0_t0.0")
    pairs = {"drafter_stock_kernels": {"ref": ref, "other": L("det_nomk_r0_t0.0")},
             "megakernel": {"ref": ref, "other": L("det_mk_a_r0_t0.0")},
             "no_drafter_repeat": {"ref": ref, "other": L("det_nomk_nodraft_r1_t0.0")}}
    r = probe.remote((HERE / "probe_margin.py").read_text(), json.dumps(pairs))
    print("ready", r["ready"], "gpu_s", round(r["seconds"])); print(r["log"])
    (HERE / "out" / "probe_out.json").write_text(r["out"])


@app.local_entrypoint()
def main():
    jobs = {
        "pear_mk_fp4": (NV, [], [0.0, 1.0]),                 # their megakernel, NVIDIA's 4-bit checkpoint
        "pear_mk_bf16": (BF, [], [0.0, 1.0]),                # their megakernel, bf16
        "pear_nomk_fp4": (NV, ["kernels=null"], [0.0, 1.0]),  # the same server on vLLM's own kernels
        "pear_mk_fp4_sm144": (NV, [], [0.0, 1.0], "144"),    # the megakernel's schedule built for 144 / 128 SMs
        "pear_mk_fp4_sm128": (NV, [], [0.0, 1.0], "128"),
        "pear_mk_bf16_sm144": (BF, [], [0.0, 1.0], "144"),
        "pear_mk_fp4_scan": (NV, [], [0.0, 1.0], "96-148"),
        "pear_mk_fp4_d144": (NV, [], [0.0, 1.0], "d144"),     # the step on all 148 SMs, the draft planned for 144   # try every SM count from 148 down, use the largest that builds
    }
    WD = {"PEAR_WATCHDOG_S": "50"}
    jobs["wd_d144"] = (NV, [], [1.0, 0.0], "d144", WD)      # step on 148 SMs, draft on 144, hang watchdog
    jobs["det_mk_a"] = (NV, [], [0.0, 0.0], "d144", WD)                    # megakernel, greedy twice, cold server A
    jobs["det_mk_b"] = (NV, [], [0.0, 0.0], "d144", WD)                    # the same on a second cold server
    jobs["det_nomk"] = (NV, ["kernels=null"], [0.0, 0.0])                  # vLLM's kernels + DFlash2, greedy twice
    jobs["det_nomk_nodraft"] = (NV, ["kernels=null", "draft=null"], [0.0, 0.0])  # vLLM's kernels, no drafter, greedy twice
    RILM = "/models/ril/q38_27b_ril_nothink_s260_nvfp4"
    ril_jobs = {
        "ril4_pear_mk": (RILM, [], [0.0, 0.0], "d144", WD),           # the megakernel on the 4-bit RIL model, greedy twice
        "ril4_pear_nomk": (RILM, ["kernels=null"], [0.0]),            # the same server on vLLM's own kernels
    }
    only = set(filter(None, os.environ.get("ONLY", "").split(",")))
    outdir = HERE / "out"; outdir.mkdir(exist_ok=True)
    with ThreadPoolExecutor(8) as pool:
        futs = {pool.submit(serve_and_replay.remote, n, *v): n for n, v in jobs.items() if not only or n in only}
        futs.update({pool.submit(serve_and_replay_ril.remote, n, *v): n for n, v in ril_jobs.items() if n in only})
        for fut in as_completed(futs):
            n = futs[fut]
            try:
                r = fut.result()
            except Exception as ex:  # noqa: BLE001
                print(f"{n}: FAILED {ex!r}"[:500]); continue
            (outdir / f"{n}.server.log").write_text(r["server_log"]); (outdir / f"{n}.grep.txt").write_text(r["grep"])
            (outdir / f"{n}.client.log").write_text(r["client_log"])
            for temp, txt in r["runs"].items():
                d = outdir / f"{n}_{temp}"; d.mkdir(exist_ok=True); (d / "client.json").write_text(txt)
            print(f"{n}: ready={r['ready']} startup={r['startup_s']:.0f}s gpu_s={r['seconds']:.0f} runs={list(r['runs'])}", flush=True)
