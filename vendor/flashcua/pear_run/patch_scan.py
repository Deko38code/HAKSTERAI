base = "pear/pear/models/qwen3_5/deploy/blackwell/nvfp4/"
p = base + "draft/speculator.py"; s = open(p).read()
a = '''        # the 4-bit draft everywhere: vLLM's own draft paths (prefill, other shapes) run on the kernel's weights
        weights.write_back(proposal.fp4_weights)'''
assert s.count(a) == 1
s = s.replace(a, '''        if probe:  # (a scan of SM counts: the proposal alone, the draft model left as it is)
            return proposal
''' + a)
a = "    def build(speculator: DFlash2Speculator, target_model: torch.nn.Module) -> DraftProposal:"
assert s.count(a) == 1
s = s.replace(a, "    def build(speculator: DFlash2Speculator, target_model: torch.nn.Module, probe: bool = False) -> DraftProposal:")
open(p, "w").write(s)

p = base + "runner.py"; s = open(p).read()
a = "            proposal = ProposalLaunch.ensure(runner)\n"
assert s.count(a) == 1
s = s.replace(a, '''            # PEAR_SMS_SCAN=lo-hi: which SM counts this kernel's schedules can be built for on this GPU (its layout
            # was tuned on another SM count); the largest one that builds is then used
            import os as _os
            if _os.environ.get("PEAR_SMS_SCAN"):
                lo, hi = map(int, _os.environ["PEAR_SMS_SCAN"].split("-"))
                BlackwellNvfp4Extension.load()
                res = {}
                for n in range(hi, lo - 1, -1):
                    _os.environ["PEAR_NUM_SMS"] = str(n)
                    try:
                        probe = ProposalLaunch.build(runner.speculator, runner.model, probe=True)
                        DecodeStep(view, runner.device, probe)
                        res[n] = "ok"
                    except AssertionError as e:
                        res[n] = "assert " + (str(e)[:50] or "?")
                    except Exception as e:  # noqa: BLE001
                        res[n] = repr(e)[:70]
                    probe = None
                    torch.cuda.empty_cache()
                    print(f"PEAR_SMS_SCAN {n}: {res[n]}", flush=True)
                good = [n for n, r in res.items() if r == "ok"]
                print(f"PEAR_SMS_SCAN ok: {good}", flush=True)
                if not good:
                    raise RuntimeError("PEAR_SMS_SCAN: no SM count builds")
                _os.environ["PEAR_NUM_SMS"] = str(max(good))
''' + a)
open(p, "w").write(s)

p = "modal_pear.py"; s = open(p).read()
s = s.replace("{('export PEAR_NUM_SMS=' + sms) if sms else ''}", "{('export PEAR_SMS_SCAN=' + sms) if '-' in sms else ('export PEAR_NUM_SMS=' + sms) if sms else ''}")
s = s.replace("megakernel|deploy kernels|error|Traceback|backend", "megakernel|deploy kernels|error|Traceback|backend|PEAR_SMS_SCAN")
s = s.replace('''        "pear_mk_bf16_sm144": (BF, [], [0.0, 1.0], "144"),''', '''        "pear_mk_bf16_sm144": (BF, [], [0.0, 1.0], "144"),
        "pear_mk_fp4_scan": (NV, [], [0.0, 1.0], "96-148"),   # try every SM count from 148 down, use the largest that builds''')
s = s.replace("head -60", "head -140")
open(p, "w").write(s)
