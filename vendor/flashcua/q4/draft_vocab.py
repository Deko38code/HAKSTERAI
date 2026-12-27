"""How many tokens of the replies (recorded and generated) a smaller draft vocabulary covers."""
from pathlib import Path
import collections, glob, json, sys
from tokenizers import Tokenizer
T = Tokenizer.from_file(sys.argv[1]); V = T.get_vocab_size(); text = {"recorded": set(), "generated": set()}
for f in glob.glob(f"{Path(__file__).resolve().parent}/out/*/client.json"):
    for r in json.load(open(f))["requests"]:
        if r.get("recorded_reply"): text["recorded"].add(r["recorded_reply"])
        if r.get("reply"): text["generated"].add(r["reply"])
print("vocabulary", V, "added tokens from", min(t for t in T.get_added_tokens_decoder()))
for k, rs in text.items():
    ids = [i for r in rs for i in T.encode(r, add_special_tokens=False).ids]; c = collections.Counter(ids)
    print(f"{k}: {len(rs)} replies, {len(ids)} tokens, {len(c)} different; covered by the first " + ", ".join(f"{n // 1024}K: {sum(i < n for i in ids) / len(ids) * 100:.2f} %" for n in (8192, 16384, 32768, 49152, 65536, 98304, 131072)))
    print("   most common beyond 32K:", [(T.decode([i]), n) for i, n in c.most_common() if 32768 <= i][:12])
