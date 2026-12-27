"""Compile the kernels on a B300 and run a test:   T=test_hc.py modal run q4/kern/modal_kern.py"""
import os, shlex, subprocess, sys
from pathlib import Path
import modal
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
if modal.is_local():
    from modal_q4 import image
    image = image.add_local_dir(str(HERE), "/kern", ignore=["__pycache__", "*.log"])
else:
    image = None
V = "/opt/venv"; CUDA = f"{V}/lib/python3.12/site-packages/nvidia/cu13"; SITE = f"{V}/lib/python3.12/site-packages"
app = modal.App("rt-q4-kern", image=image)
GPU = os.environ.get("GPU", "B300"); ARCH = {"B300": "103a", "B200": "100a"}[GPU]     # GPU=B200: the B200's chip version
@app.function(gpu=GPU, cpu=8, memory=32768, timeout=1200)
def run(test: str, flags: str, extra: dict) -> str:
    env = {**os.environ, **extra, "PATH": f"{V}/bin:{CUDA}/bin:" + os.environ["PATH"], "CUDA_HOME": CUDA, "LIBRARY_PATH": f"{CUDA}/lib", "Q4K_LIB": "/tmp/libq4k.so", "PYTHONPATH": "/kern"}
    subprocess.run(f"[ -d /patch/vllm ] && cp -r /patch/vllm/. {SITE}/vllm/", shell=True)
    # variants "flags | src=old/mk_v11.cu flags | ...": all compiled at once, then run one after the other on the same GPU
    vs, jobs, out = [v.strip() for v in flags.split("|")], [], ""
    for n, v in enumerate(vs):
        fl = v.split(); src = next((x[4:] for x in fl if x.startswith("src=")), "mk.cu"); envs = dict(x[4:].split("=") for x in fl if x.startswith("env:"))
        fl = [x for x in fl if not x.startswith(("src=", "env:"))]; lib = f"/tmp/libq4k{n}.so"
        jobs.append((v, envs, lib, subprocess.Popen(f"nvcc -w -O3 -std=c++20 --shared -Xcompiler -fPIC -gencode arch=compute_{extra.get("ARCH", "103a")},code=sm_{extra.get("ARCH", "103a")} -cudart shared -I/kern {shlex.join(fl)} /kern/{src} -o {lib}", shell=True, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)))
    for v, envs, lib, c in jobs:
        log = c.communicate()[0]; out += f"######## {v}\n"
        if c.returncode: out += "COMPILE FAILED\n" + log[-4000:]; continue
        try: r = subprocess.run([f"{V}/bin/python", f"/kern/{test}"], env={**env, **envs, "Q4K_LIB": lib}, capture_output=True, text=True, timeout=150)
        except subprocess.TimeoutExpired as e: out += (e.stdout or b"").decode()[-6000:] + "\nHUNG (killed after 150 s)" + (e.stderr or b"").decode()[-1500:]; break
        out += r.stdout[-12000:] + ("\nSTDERR " + r.stderr[-3500:] if r.returncode else "") + f"\nrc={r.returncode}\n"
    return out
@app.local_entrypoint()
def main():
    print(run.remote(os.environ.get("T", "test_hc.py"), os.environ.get("FLAGS", ""), {"ARCH": ARCH, **{k: os.environ[k] for k in ("PROF", "REPS", "MOE", "NL", "DETAIL", "MIX", "PROD", "EQ", "TAIL", "CUDA_LAUNCH_BLOCKING") if k in os.environ}}))
