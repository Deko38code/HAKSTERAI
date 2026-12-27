# Build the kit image without starting a GPU: a CPU function that only reports what the image holds.
from pathlib import Path
import sys, subprocess
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "kit"))
import modal
import modal_app as m
app = m.app

@app.function(cpu=2, timeout=600)
def check():
    return subprocess.run("ls /opt/work /opt/work/model | head -30; ls /opt/work/model_fp4 | head; du -sh /opt/work/model /opt/work/model_fp4 /opt/work/.venv; tail -5 /opt/work/kernels.log 2>/dev/null",
                          shell=True, capture_output=True, text=True).stdout

@app.local_entrypoint()
def go():
    print(check.remote())
