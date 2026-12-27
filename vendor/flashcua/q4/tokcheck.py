"""Do the recorded prompts get the same token ids from the 27B's fast tokenizer and from Qwen4's own tokenizer?"""
import modal
from modal_q4 import image, models, V, M
app = modal.App("rt-q4-tok", image=image.add_local_python_source("modal_q4"))
@app.function(cpu=4, memory=16384, volumes={"/models": models}, timeout=900)
def check(code: str):
    import subprocess
    r = subprocess.run([f"{V}/bin/python", "-c", code], capture_output=True, text=True); return (r.stdout + r.stderr[-3000:])
@app.local_entrypoint()
def main():
    print(check.remote(open(__file__.replace("tokcheck.py", "tokcheck_remote.py")).read()))
