"""Compile glimmer/kern/*.cu on a B300 and run a test:   T=test_w4.py FLAGS="-DX=1 | -DX=2" modal run glimmer/kern/modal_k.py"""
import os, shlex, subprocess, sys
from pathlib import Path
import modal
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent.parent / "q4"))
if modal.is_local():
    from modal_q4 import image
    image = image.add_local_dir(str(HERE), "/kern", ignore=["__pycache__", "*.log"])
else:
    image = None
V = "/opt/venv"; SITE = f"{V}/lib/python3.12/site-packages"; CUDA = f"{SITE}/nvidia/cu13"
app = modal.App("rt-glimmer-kern", image=image)


@app.function(gpu="B300", cpu=8, memory=65536, timeout=1200, volumes={"/models": modal.Volume.from_name("rt-vllm-models")})
def run(test: str, flags: str, extra: dict) -> str:
    env = {**os.environ, **extra, "PATH": f"{V}/bin:{CUDA}/bin:" + os.environ["PATH"], "CUDA_HOME": CUDA, "LIBRARY_PATH": f"{CUDA}/lib", "LD_LIBRARY_PATH": f"{CUDA}/lib", "PYTHONPATH": "/kern"}
    vs, jobs, out = [v.strip() for v in flags.split("|")], [], ""
    for n, v in enumerate(vs):
        fl = v.split(); src = next((x[4:] for x in fl if x.startswith("src=")), "w4.cu"); fl = [x for x in fl if not x.startswith("src=")]
        lib = f"/tmp/libk{n}.so"
        jobs.append((v, lib, subprocess.Popen(f"nvcc -w -O3 -std=c++20 --shared -Xcompiler -fPIC -gencode arch=compute_103a,code=sm_103a -cudart shared -I/kern {shlex.join(fl)} /kern/{src} -o {lib}",
                                              shell=True, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)))
    for v, lib, c in jobs:
        log = c.communicate()[0]; out += f"######## {v}\n"
        if c.returncode: out += "COMPILE FAILED\n" + log[-4000:]; continue
        try: r = subprocess.run([f"{V}/bin/python", f"/kern/{test}"], env={**env, "K_LIB": lib}, capture_output=True, text=True, timeout=900)
        except subprocess.TimeoutExpired as e: out += (e.stdout or b"").decode()[-6000:] + "\nHUNG"; continue
        out += r.stdout[-12000:] + ("\nSTDERR " + r.stderr[-3500:] if r.returncode else "") + f"\nrc={r.returncode}\n"
    return out


@app.local_entrypoint()
def main():
    print(run.remote(os.environ.get("T", "test_w4.py"), os.environ.get("FLAGS", ""), {k: os.environ[k] for k in ("REPS", "SHAPES", "CTAS", "SPLIT", "ONLY", "TOK", "DBG", "ATT", "SEQ") if k in os.environ}))
