import glob, json, numpy as np, tokenizers
from tokenizers import Tokenizer
T = Tokenizer.from_file("/v/nemotron-speech-streaming-en-0.6b/tokenizer.json"); P = [T.id_to_token(i) for i in range(1024)]; print("tokenizers", tokenizers.__version__, T.encode("mister", add_special_tokens=False).tokens)
n = z = 0
for f in sorted(glob.glob("/v/ls/targets/*.npz"))[::25]:
    t = np.load(f); tok = t["tok"]; n += len(tok); z += (tok == 0).sum(); w = np.where(tok == 0)[0][:4]
    for i in w: print([P[k] for k in tok[max(0, i - 6): i + 5]], t["start"][max(0, i - 2): i + 3], t["end"][max(0, i - 2): i + 3])
print("tokens", n, "unknown", z)
