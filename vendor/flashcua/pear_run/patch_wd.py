import re
p = "pear/pear/models/qwen3_5/deploy/blackwell/nvfp4/step.py"
s = open(p).read()
if "_pear_watchdog" not in s:
    helper = '''

def _pear_watchdog(step) -> None:
    """PEAR_WATCHDOG_S: after that many seconds, if the launch's counters stand still short of complete, print which
    ops have not finished (per counter: its op, descriptor, the SMs holding its instructions) and exit."""
    import os, threading, time
    secs = float(os.environ.get("PEAR_WATCHDOG_S", "0"))
    n = getattr(step, "_wd_n", 0)
    step._wd_n = n + 1
    if not secs or n >= int(os.environ.get("PEAR_WATCHDOG_LAUNCHES", "4")):
        return

    def snap():
        with torch.cuda.stream(step._wd_stream):
            c = step.tensors["counters"].to("cpu", copy=True)
            e = step.tensors["epoch"].to("cpu", copy=True)
            step._wd_stream.synchronize()
        return c.tolist(), e.tolist()

    def run():
        try:
            time.sleep(secs)
            if step._wd_n != n + 1:
                return  # a later launch: this one finished
            c1, e1 = snap()
            time.sleep(3)
            c2, e2 = snap()
            cnt = step.tensors["ctr_count"].to("cpu").tolist()
            top = max(v // max(k, 1) for v, k in zip(c2, cnt))
            bad = [i for i, (v, k) in enumerate(zip(c2, cnt)) if v < top * k or v % max(k, 1)]
            print(f"PEAR_WD launch {n + 1}: epoch {e2} (3 s earlier {e1}), counters {len(cnt)}, top {top}, "
                  f"incomplete {len(bad)}, still moving {sum(a != b for a, b in zip(c1, c2))}", flush=True)
            if not bad:
                return
            sch = step.schedule
            by = {}
            for sm, lst in enumerate(sch.sm_instrs):
                for pos, raw in enumerate(lst):
                    f = INSTR.unpack(raw)
                    by.setdefault(f[3], []).append((sm, pos, f[0], f[1], f[2], f[4], f[5]))
            for i in bad[:60]:
                ins = by.get(i, [])
                ops = sorted({(x[2], x[3]) for x in ins})
                d = ""
                if ops and ops[0][1] < len(sch.descs):
                    try:
                        df = DESC.unpack(sch.descs[ops[0][1]])
                        d = f" K {df[18]} n_out {df[19]} kind {df[20]} pro {df[21]} n_inst {df[24]}"
                    except Exception as ex:  # noqa: BLE001
                        d = f" (desc: {ex!r})"
                deps = sorted({x[4] for x in ins})
                print(f"PEAR_WD ctr {i}: {c2[i]} of {top * cnt[i]} (count {cnt[i]}) ops(op,desc) {ops[:4]} instrs {len(ins)} "
                      f"sms {sorted({x[0] for x in ins})[:6]}.. pos {sorted({x[1] for x in ins})[:4]} deps {deps[:4]}{d}", flush=True)
            first = min(bad)
            print(f"PEAR_WD first incomplete counter {first}; list lengths min {min(map(len, sch.sm_instrs))} "
                  f"max {max(map(len, sch.sm_instrs))} nsm {len(sch.sm_instrs)}", flush=True)
        except Exception as ex:  # noqa: BLE001
            import traceback
            print("PEAR_WD failed:", repr(ex), traceback.format_exc()[-1500:], flush=True)
        finally:
            if os.environ.get("PEAR_WATCHDOG_EXIT", "1") == "1" and step._wd_n == n + 1:
                print("PEAR_WD exiting", flush=True)
                os._exit(7)

    if not hasattr(step, "_wd_stream"):
        step._wd_stream = torch.cuda.Stream()
    threading.Thread(target=run, daemon=True).start()
'''
    # the helper before the first class definition
    i = s.index("\nclass ")
    s = s[:i] + helper + s[i:]
    # arm it right before the launch
    j = s.index("        tensors = self.tensors\n        torch.ops.pear_deploy_blackwell_nvfp4.run(")
    s = s[:j] + "        _pear_watchdog(self)\n" + s[j:]
    open(p, "w").write(s)
print("ok", s.count("_pear_watchdog"))
