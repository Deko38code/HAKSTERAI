"""In the box: are the points the server returns what the model itself predicts? Each case twice: the server's normal greedy answer
(decoded with the DSpark draft + verify), and the same answer built one token at a time with max_tokens=1 (every token from the target's own
prefill, no draft involved). python stepwise.py <port> <dir> <cases.json> <case name> <modes>   (modes as in histab.py)"""
import json, sys, uuid, re
import histab
port, D, F, NAME, modes = sys.argv[1:6]
for mode in modes.split(","):
    for c in histab.cases:
        m = histab.build(c, mode); salt = uuid.uuid4().hex; fast = histab.ask(m, salt)
        lead = m[-1]["content"] if m[-1]["role"] == "assistant" else ""; got = ""
        for _ in range(10):
            t = histab.ask(m[:-1] + [{"role": "assistant", "content": lead + got}], salt, 1); got += t
            if "]]" in got or not t: break
        print(json.dumps(dict({k: v for k, v in c.items() if k != "messages"}, name=mode, greedy=fast, step=got, samples=[])), flush=True)
