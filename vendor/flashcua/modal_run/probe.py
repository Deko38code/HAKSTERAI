import os, subprocess, modal
app = modal.App("rt-vllm-probe")
GPU = os.environ.get("KIT_GPU", "B300")

@app.function(gpu=GPU, timeout=300)
def probe():
    out = subprocess.run("uname -m; nproc; free -g | sed -n 2p; nvidia-smi --query-gpu=name,memory.total,compute_cap,driver_version --format=csv,noheader; nvidia-smi | head -12; df -h / /tmp | tail -2", shell=True, capture_output=True, text=True)
    return out.stdout + out.stderr

@app.local_entrypoint()
def main():
    print(probe.remote())
