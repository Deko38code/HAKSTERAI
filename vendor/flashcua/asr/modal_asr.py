"""Streaming speech recognition with the lowest delay per word, on a Modal B300.

PREP=1 modal run asr/modal_asr.py                         weights and the word-aligned LibriSpeech test sets into the volume (CPU)
S=emit.py A="--x 1" modal run asr/modal_asr.py            runs asr/<S> on a B300; what it writes to /out comes back to asr/out/
"""
import io, os, subprocess, sys, tarfile, time
from pathlib import Path
import modal

HERE = Path(__file__).resolve().parent
image = (
    modal.Image.debian_slim(python_version="3.12").apt_install("libsndfile1", "git")
    .pip_install("torch==2.12.0", index_url="https://download.pytorch.org/whl/cu130")
    .pip_install("transformers>=5.13.0", "safetensors", "tokenizers", "soundfile", "numpy", "pyarrow", "huggingface_hub[hf_xet]", "librosa", "rapidfuzz")
    .pip_install("mistral_common[audio]==1.11.5", "accelerate", "peft", "PyYAML")
)
if modal.is_local():
    for folder in (HERE, HERE / "x2"):
        for source in sorted(folder.glob("*.py")):
            image = image.add_local_file(str(source), "/asr/" + str(source.relative_to(HERE)))
    # Only the optional x2/author.py comparison imports the authors' checkout.
    official = HERE / "x2/repo"
    if official.is_dir():
        for folder in ("models", "configs", "src", "data_pipeline"):
            if (official / folder).is_dir():
                image = image.add_local_dir(str(official / folder), "/asr/x2/repo/" + folder,
                                            ignore=["**/__pycache__/**", "**/.env*", "*.pyc"])

app = modal.App("rt-asr", image=image)
vol = modal.Volume.from_name("rt-asr", create_if_missing=True)

REPOS = ["nvidia/nemotron-speech-streaming-en-0.6b", "sahilmahendrakar/Earlybird-29M", "x-square-robot/X2Streaming-ASR-4B-1009"]


@app.function(cpu=8, memory=32768, timeout=3600, volumes={"/v": vol}, ephemeral_disk=600 * 1024)
def prep(splits: list) -> str:
    import json, shutil
    import numpy as np, pyarrow.parquet as pq, soundfile as sf
    from huggingface_hub import HfApi, snapshot_download, hf_hub_download
    out = []
    for r in REPOS:
        d = f"/v/{r.split('/')[1]}"
        if not os.path.exists(d):
            p = snapshot_download(r, ignore_patterns=["*.nemo", "*.gguf", "figures/*", "images/*"], local_dir="/tmp/" + r.split("/")[1]); shutil.copytree(p, d, ignore=shutil.ignore_patterns(".cache")); out.append(d)
    ds = "gilkeyio/librispeech-alignments"; files = HfApi().list_repo_files(ds, repo_type="dataset")
    for s in [x for x in splits if x]:
        fs = [f for f in files if f.endswith(".parquet") and s in f]; audio, meta, at = [], [], 0
        for f in sorted(fs):
            for row in pq.read_table(hf_hub_download(ds, f, repo_type="dataset")).to_pylist():
                x, sr = sf.read(io.BytesIO(row["audio"]["bytes"]), dtype="int16"); assert sr == 16000 and x.ndim == 1
                meta.append(dict(id=row["id"], at=at, n=len(x), text=row["transcript"], words=[[w["word"], w["start"], w["end"]] for w in row["words"]])); audio.append(x); at += len(x)
        os.makedirs("/v/ls", exist_ok=True); np.save(f"/v/ls/{s}.npy", np.concatenate(audio)); json.dump(meta, open(f"/v/ls/{s}.json", "w")); out.append(f"{s}: {len(meta)} utterances, {at / 16000 / 3600:.2f} h, files {len(fs)}; first {meta[0]['words'][:4]}")
    vol.commit()
    return "\n".join(out)


@app.function(cpu=2, memory=16384, timeout=3600, volumes={"/v": vol}, max_containers=40)
def shard(f: str) -> str:
    """One parquet file of the aligned LibriSpeech -> int16 samples and the words' times."""
    import json
    import numpy as np, pyarrow.parquet as pq, soundfile as sf
    from huggingface_hub import hf_hub_download
    s = f.split("/")[-1][:-8]; out = f"/v/ls/train/{s}"
    if os.path.exists(out + ".json"): return f"{s} there"
    audio, meta, at = [], [], 0
    for b in pq.ParquetFile(hf_hub_download("gilkeyio/librispeech-alignments", f, repo_type="dataset")).iter_batches(256, columns=["id", "audio", "transcript", "words"]):
        for row in b.to_pylist():
            x, sr = sf.read(io.BytesIO(row["audio"]["bytes"]), dtype="int16"); meta.append(dict(id=row["id"], at=at, n=len(x), text=row["transcript"], words=[[w["word"], w["start"], w["end"]] for w in row["words"]])); audio.append(x); at += len(x)
    os.makedirs("/v/ls/train", exist_ok=True); np.save(out + ".npy", np.concatenate(audio)); json.dump(meta, open(out + ".json", "w")); vol.commit()
    return f"{s}: {len(meta)} utterances, {at / 16000 / 3600:.1f} h"


@app.function(cpu=2, memory=4096, timeout=3000, volumes={"/v": vol}, max_containers=60)
def earlybird(job: tuple) -> list:
    """Earlybird (its own streaming code, one CPU thread) on some utterances: every 80 ms its shown words, and the compute time of the step."""
    import json, time
    import numpy as np
    sys.path.insert(0, "/asr"); from earlybird import Earlybird
    s, ids = job; eb = Earlybird.from_pretrained("/v/Earlybird-29M"); au = np.load(f"/v/ls/{s}.npy", mmap_mode="r"); me = json.load(open(f"/v/ls/{s}.json")); out = []
    for i in ids:
        x = np.concatenate([np.asarray(au[me[i]["at"]: me[i]["at"] + me[i]["n"]], np.float32) / 32768, np.zeros(8000, np.float32)]); st = eb.stream(); ups = []
        for k in range(0, len(x) - 1279, 1280):
            t = time.perf_counter(); u = st.feed(x[k: k + 1280])[0]; ups.append((u.time, [w for w, _ in u.words], [w for w, _ in u.guess], time.perf_counter() - t))
        out.append((s, int(i), ups))
    return out


@app.function(cpu=2, memory=24576, timeout=3600, volumes={"/v": vol}, max_containers=40)
def other(job: tuple) -> str:
    """One parquet file (repo, file, revision, name, kind, most) of any speech set -> /v/<kind>/<name>: int16 samples at 16 kHz and the transcripts"""
    import json
    import numpy as np, pyarrow.parquet as pq, soundfile as sf
    from huggingface_hub import hf_hub_download
    repo, f, rev, name, kind, most = job; out = f"/v/{kind}/{name}"
    if os.path.exists(out + ".json"): return f"{name} there"
    audio, meta, at, pf = [], [], 0, pq.ParquetFile(hf_hub_download(repo, f, repo_type="dataset", revision=rev)); cols = pf.schema_arrow.names; tx = next(c for c in ("text", "normalized_text", "raw_text") if c in cols)
    for b in pf.iter_batches(64, columns=["audio", tx]):
        for r in b.to_pylist():
            if not r[tx] or most and len(meta) >= most: continue
            try: x, sr = sf.read(io.BytesIO(r["audio"]["bytes"]), dtype="float32", always_2d=True)
            except Exception: continue
            x = x.mean(1)
            if sr != 16000: import librosa; x = librosa.resample(x, orig_sr=sr, target_sr=16000)
            if not 1.5 <= len(x) / 16000 <= 22 or len(r[tx].split()) < 3: continue
            x = (np.clip(x, -1, 1) * 32767).astype(np.int16); meta.append(dict(id=f"{name}:{len(meta)}", at=at, n=len(x), text=r[tx])); audio.append(x); at += len(x)
    if not meta: return f"{name}: nothing"
    os.makedirs(f"/v/{kind}", exist_ok=True); np.save(out + ".npy", np.concatenate(audio)); json.dump(meta, open(out + ".json", "w")); vol.commit()
    return f"{name}: {len(meta)} utterances, {at / 16000 / 3600:.2f} h"


@app.function(cpu=1, timeout=300)
def train_files() -> list:
    from huggingface_hub import HfApi
    return sorted(f for f in HfApi().list_repo_files("gilkeyio/librispeech-alignments", repo_type="dataset") if f.endswith(".parquet") and "train" in f)


@app.function(gpu="B300", cpu=16, memory=131072, timeout=10800, volumes={"/v": vol})
def run(script: str, args: str, env: dict) -> dict:
    t = time.time(); os.makedirs("/out", exist_ok=True)
    p = subprocess.Popen(f"python -u /asr/{script} {args}", shell=True, env={**os.environ, **env, "PYTHONPATH": "/asr"}, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True); log = []
    for line in p.stdout: print(line, end="", flush=True); log.append(line)
    rc = p.wait(); vol.commit(); b = io.BytesIO()
    with tarfile.open(fileobj=b, mode="w:gz") as f: f.add("/out", arcname=".")
    return dict(rc=rc, gpu_s=time.time() - t, tar=b.getvalue(), log="".join(log))


@app.function(cpu=8, memory=65536, timeout=3600, volumes={"/v": vol})
def run_cpu(script: str, args: str, env: dict) -> dict: return run.local(script, args, env)


@app.local_entrypoint()
def main():
    if os.environ.get("OTHER"):
        import json, urllib.request, random; rng = random.Random(0); R = {}
        ls = lambda repo, rev="main", sub="": [x["path"] for x in json.load(urllib.request.urlopen(f"https://huggingface.co/api/datasets/{repo}/tree/{rev.replace('/', '%2F')}/{sub}?recursive=true&limit=1000", timeout=60)) if x["path"].endswith(".parquet")]
        jobs = []; B = "hf-audio/open-asr-leaderboard"
        for s in ("ami", "earnings22", "voxpopuli_cleaned_aa", "common_voice", "spgispeech"):
            f = [x for x in sorted(ls(B, sub=s)) if "test" in x]; jobs.append((B, f[len(f) // 2], "main", s.split("_cleaned")[0], "test", 1200))
        f = ls("MLCommons/peoples_speech", sub="clean"); rng.shuffle(f); jobs += [("MLCommons/peoples_speech", x, "main", f"ps{i:03d}", "mix", 0) for i, x in enumerate(sorted(f[:int(os.environ.get("PS", "50"))]))]
        f = [x for x in ls("edinburghcstr/ami", sub="ihm") if "train" in x]; jobs += [("edinburghcstr/ami", x, "main", f"ami{i:03d}", "mix", 0) for i, x in enumerate(sorted(f))]
        c = "refs/convert/parquet"; f = [x for x in ls("facebook/voxpopuli", c, "en") if "train" in x]; rng.shuffle(f); jobs += [("facebook/voxpopuli", x, c, f"vp{i:03d}", "mix", 0) for i, x in enumerate(sorted(f[:int(os.environ.get("VP", "60"))]))]
        r = [str(x) for x in other.map(jobs, return_exceptions=True)]; print("\n".join(x for x in r if not x.endswith(" h") or x[:2] not in ("ps", "vp", "am") or x.startswith("ami:"))); h = lambda p: round(sum(float(x.split(", ")[1][:-2]) for x in r if x.startswith(p) and x.endswith(" h")), 1); print(len(r), "files; hours:", {k: h(k) for k in ("ps", "vp", "ami")}); return
    if os.environ.get("SHARDS"):
        r = list(shard.map(train_files.remote(), return_exceptions=True)); print("\n".join(str(x) for x in r if ":" not in str(x) or "Error" in str(x) or "rror" in str(x))); print(len(r), "shards,", round(sum(float(str(x).split(", ")[1][:-2]) for x in r if str(x).endswith(" h")), 1), "h"); return
    if os.environ.get("EARLY"):
        import json; n = int(os.environ["EARLY"]); P = json.load(open(HERE / "out/pick.json")); jobs = [(s, P[s][:n][k::30]) for s in P for k in range(30)]
        json.dump([x for r in earlybird.map(jobs) for x in r], open(HERE / "out/earlybird.json", "w")); return
    if os.environ.get("PREP"): print(prep.remote(os.environ.get("SPLITS", "test_clean,test_other").split(","))); return
    r = (run_cpu if os.environ.get('CPU') else run).remote(os.environ["S"], os.environ.get("A", ""), {}); (HERE / "out").mkdir(exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(r["tar"])) as f: f.extractall(HERE / "out", filter="data")
    print(f"rc={r['rc']} gpu_s={r['gpu_s']:.0f}")
