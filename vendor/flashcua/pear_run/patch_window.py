for v in ("bf16", "nvfp4"):
    p = f"pear/pear/models/qwen3_5/deploy/blackwell/{v}/draft/proposal.py"; s = open(p).read()
    a = "        window_left = window - 1\n"
    assert s.count(a) == 1
    s = s.replace(a, '''        # This B300 reports 148 SMs: 18 attention items a KV head, so 2016 keys at most, under the draft's window of
        # 2048. The draft then attends over its 2009 latest tokens (drafts are verified by the target either way).
        window = min(window, ATT_MAXK * self.n_splits - QB + 1)
''' + a)
    open(p, "w").write(s)
    print(p, "patched")
