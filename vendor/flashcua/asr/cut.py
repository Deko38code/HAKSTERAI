"""Long recordings for the live server, one per set: utterances no earlier run has used, 0.4 s apart -> /out/long_<set>.wav, .json (words and their times in the recording)"""
import json, wave
import numpy as np
for s in ("test_clean", "spgispeech", "earnings22", "ami", "common_voice"):
    me = json.load(open(f"/v/ls/{s}.json")); au = np.load(f"/v/ls/{s}.npy", mmap_mode="r"); x, words, text, at = [], [], [], 0
    for i in np.random.default_rng(0).permutation(len(me))[180:306]:
        if at > 100 * 16000: break
        m = me[i]; x += [np.asarray(au[m["at"]: m["at"] + m["n"]]), np.zeros(6400, np.int16)]; words += [[w, a + at / 16000, b + at / 16000] for w, a, b in m["words"]]; text.append(m["text"]); at += m["n"] + 6400
    w = wave.open(f"/out/long_{s}.wav", "wb"); w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000); w.writeframes(np.concatenate(x).tobytes()); w.close(); json.dump([dict(text=" ".join(text), words=words)], open(f"/out/long_{s}.json", "w")); print(s, len(text), "utterances", round(at / 16000), "s")
