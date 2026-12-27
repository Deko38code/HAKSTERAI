"""Recreate the exact Python files installed over each pinned vLLM build.

Only reads Git objects. A standalone checkout can instead download the
individual upstream files at their pinned revision. No models or GPUs needed.
"""
import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROFILES = json.loads((ROOT / "tools/overlays.json").read_text())


def digest(files):
    """Hash relative paths and contents, independent of timestamps and umask."""
    h = hashlib.sha256()
    for name, data in sorted(files.items()):
        h.update(name.encode() + b"\0" + hashlib.sha256(data).digest())
    return h.hexdigest()


def read_tree(root):
    result = {}
    for path in root.rglob("*"):
        if path.is_symlink():
            raise ValueError(f"Unexpected symlink in generated files: {path}")
        if path.is_file():
            result[path.relative_to(root).as_posix()] = path.read_bytes()
    return result


def cache_dir():
    return Path(os.getenv("UFV_BUILD_DIR", ROOT / ".build")).expanduser().resolve()


def materialize(folder, files):
    """Publish a complete immutable directory, including for concurrent callers."""
    folder.parent.mkdir(parents=True, exist_ok=True)
    if not folder.exists():
        with tempfile.TemporaryDirectory(dir=folder.parent) as tmp:
            tree = Path(tmp) / "files"
            for name, data in files.items():
                path = tree / name
                path.parent.mkdir(exist_ok=True, parents=True)
                path.write_bytes(data)
            try:
                tree.rename(folder)
            except OSError:
                if not folder.is_dir():
                    raise
    if folder.is_symlink() or read_tree(folder) != files:
        raise ValueError(f"Changed build cache at {folder}. Move it aside and run preparation again.")
    return folder


def patch_inputs(patches, *, include_all=False):
    """Collect the originals once, including files changed in multiple patches."""
    seen, required = set(), set()
    for patch in patches:
        changed = set()
        for block in re.split(r"(?m)^diff --git ", patch.decode())[1:]:
            first = block.splitlines()[0]
            match = re.fullmatch(r"a/(vllm/[\w/]+\.py) b/\1", first)
            if not match:
                raise ValueError(f"Unsupported vLLM patch path: {first}")
            name = match[1]
            if name not in seen and "\n--- /dev/null\n" not in block:
                required.add(name)
            changed.add(name)
            seen.add(name)
        if not changed:
            raise ValueError("Empty vLLM patch")
    # v0 runs on top of kit. DeepSeek Live installs the entire stack at once.
    return sorted(required), sorted(seen if include_all else changed)


def download(revision, name):
    url = f"https://raw.githubusercontent.com/vllm-project/vllm/{revision}/{name}"
    for attempt in range(3):
        try:
            with urllib.request.urlopen(url, timeout=45) as response:
                return response.read()
        except (urllib.error.URLError, TimeoutError) as exc:
            if attempt == 2:
                raise RuntimeError(f"Could not fetch {url}. Set VLLM_SOURCE to a local source tree.") from exc
            time.sleep(attempt + 1)


def originals(revision, names):
    source = Path(os.getenv("VLLM_SOURCE", ROOT / "vllm")).expanduser().resolve()
    if (source / ".git").is_dir():
        git = ["git", "--no-replace-objects", "-C", str(source)]
        if not subprocess.run(git + ["cat-file", "-e", revision + "^{commit}"], stderr=subprocess.DEVNULL).returncode:
            return {n: subprocess.check_output(git + ["cat-file", "blob", f"{revision}:{n}"]) for n in names}
    elif "VLLM_SOURCE" in os.environ and not (source / ".git").exists():
        return {n: (source / n).read_bytes() for n in names}
    if os.getenv("UFV_OFFLINE") == "1" or "VLLM_SOURCE" in os.environ:
        raise FileNotFoundError(f"Need vLLM {revision} at {source} or a prepared cache.")
    print(f"Fetching {len(names)} vLLM files at {revision[:12]} from GitHub", file=sys.stderr)
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        return dict(zip(names, pool.map(lambda n: download(revision, n), names)))


def overlay(profile="live"):
    spec = PROFILES[profile]
    revision = (ROOT / spec["base"]).read_text().strip()
    if not re.fullmatch(r"[a-f0-9]{40}", revision):
        raise ValueError("Expected a pinned upstream vLLM commit")
    patches = [(ROOT / p).read_bytes() for p in spec["patches"]]
    required, changed = patch_inputs(patches, include_all=spec.get("include_all", False))
    build = cache_dir() / "overlays"
    key = digest({**dict(zip(spec["patches"], patches)), "revision": revision.encode(),
                  "manifest": json.dumps(spec, sort_keys=True).encode()})
    destination = build / profile / key
    if destination.is_dir():
        if destination.is_symlink() or digest(read_tree(destination)) != spec["sha256"]:
            raise ValueError(f"Changed overlay cache at {destination}. Move it aside and retry.")
        return destination
    original = build / "base" / revision / spec["base_sha256"]
    if not original.is_dir():
        files = originals(revision, required)
        if digest(files) != spec["base_sha256"]:
            raise ValueError(f"{profile}: upstream files differ from the pinned source")
        materialize(original, files)
    inputs = read_tree(original)
    if digest(inputs) != spec["base_sha256"]:
        raise ValueError(f"Damaged base cache at {original}. Move it aside and retry.")
    with tempfile.TemporaryDirectory() as tmp:
        tree = Path(tmp) / "src"
        shutil.copytree(original, tree)
        # Git otherwise discovers the enclosing project when TMPDIR sits inside
        # a checkout and silently skips paths outside the repository prefix.
        env = {k: v for k, v in os.environ.items() if k not in ("GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE")}
        env["GIT_CEILING_DIRECTORIES"] = str(tree.parent.resolve())
        for patch in patches:
            for filename in re.findall(rb"(?m)^index \S+ 100755\n--- a/(vllm/[\w/]+\.py)$", patch):
                (tree / filename.decode()).chmod(0o755)
            subprocess.run(["git", "apply", "--no-index", "--whitespace=nowarn", "-"],
                           cwd=tree, env=env, input=patch, check=True)
        result = {name: (tree / name).read_bytes() for name in changed}
    if digest(result) != spec["sha256"]:
        raise ValueError(f"{profile}: patched sources differ from {spec['revision']}")
    return materialize(destination, result)


def live_source(profile="live"):
    """Stage the server's dependencies without copying runtime state."""
    sources = (
        "v1/modal_v1.py", "ril/passthrough.jinja",
        "q4/kern/mk.cu", "q4/kern/dev.cuh", "q4/kern/q4k.py",
    )
    files = {}
    for name in sources:
        path = ROOT / name
        if path.is_symlink() or not path.is_file():
            raise FileNotFoundError(f"Missing regular source file: {path}")
        files[name] = path.read_bytes()
    files.update({"vllm_patch/" + name: data for name, data in read_tree(overlay(profile)).items()})
    return materialize(cache_dir() / "live" / digest(files), files)


def set_live_source(profile="live"):
    # A stale V1_SRC from a historical HTTP benchmark must not silently
    # select v1's overlay for the Live engine.
    os.environ["V1_ROOT"] = str(ROOT)
    os.environ["V1_SRC"] = str(live_source(profile))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("profile", choices=[*PROFILES, "all"], nargs="?", default="live")
    parser.add_argument("--offline", action="store_true", help="Require local sources or a warm cache")
    args = parser.parse_args()
    if args.offline:
        os.environ["UFV_OFFLINE"] = "1"
    for name in PROFILES if args.profile == "all" else [args.profile]:
        directory = live_source(name) if name in ("live", "deepseek") else overlay(name)
        print(directory)


if __name__ == "__main__":
    main()
