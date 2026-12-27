"""Compile the megakernel's CUDA extensions ahead of time for sm_103 (no GPU needed)."""
import time, torch
torch.cuda.get_device_capability = lambda *a, **k: (10, 3)
from pear.models.qwen3_5.deploy.blackwell.nvfp4.extension import BlackwellNvfp4Extension
from pear.models.qwen3_5.deploy.blackwell.nvfp4.draft.extension import BlackwellNvfp4DraftExtension
for e in (BlackwellNvfp4DraftExtension, BlackwellNvfp4Extension):
    t = time.time(); e.load(); print(e.__name__, f"built and loaded in {time.time() - t:.0f} s", flush=True)
