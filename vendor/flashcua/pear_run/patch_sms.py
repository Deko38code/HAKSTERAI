import re
for v in ("bf16", "nvfp4"):
    for f in ("step.py", "runner.py", "draft/proposal.py"):
        p = f"pear/pear/models/qwen3_5/deploy/blackwell/{v}/{f}"; s = open(p).read()
        a = "torch.cuda.get_device_properties(device).multi_processor_count"
        assert s.count(a) == 1, p
        # PEAR_NUM_SMS: build the schedule for fewer SMs than the GPU has (the rest stay idle)
        s = s.replace(a, '__import__("os").environ.get("PEAR_NUM_SMS") and int(__import__("os").environ["PEAR_NUM_SMS"]) or ' + a)
        open(p, "w").write(s)
p = "modal_pear.py"; s = open(p).read()
s = s.replace("def serve_and_replay(name: str, model: str, overrides: list, temps: list) -> dict:",
              "def serve_and_replay(name: str, model: str, overrides: list, temps: list, sms: str = \"\") -> dict:")
s = s.replace("export CUDA_VISIBLE_DEVICES=0\n", "export CUDA_VISIBLE_DEVICES=0\n{('export PEAR_NUM_SMS=' + sms) if sms else ''}\n")
s = s.replace('''        "pear_nomk_fp4": (NV, ["kernels=null"], [0.0, 1.0]),  # the same server on vLLM's own kernels
    }''', '''        "pear_nomk_fp4": (NV, ["kernels=null"], [0.0, 1.0]),  # the same server on vLLM's own kernels
        "pear_mk_fp4_sm144": (NV, [], [0.0, 1.0], "144"),    # the megakernel's schedule built for 144 / 128 SMs
        "pear_mk_fp4_sm128": (NV, [], [0.0, 1.0], "128"),
        "pear_mk_bf16_sm144": (BF, [], [0.0, 1.0], "144"),
    }''')
s = s.replace("futs = {pool.submit(serve_and_replay.remote, n, m, o, t): n for n, (m, o, t) in jobs.items() if not only or n in only}",
              "futs = {pool.submit(serve_and_replay.remote, n, *v): n for n, v in jobs.items() if not only or n in only}")
open(p, "w").write(s)
