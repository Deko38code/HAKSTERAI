"""Check tracked source files and data without importing or running them."""
import collections
import json
import os
import plistlib
import subprocess
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def paths():
    if (ROOT / ".git").exists():
        names = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT)
        return (ROOT / os.fsdecode(name) for name in names.split(b"\0") if name)
    # Also support checking a clean export from git archive.
    return (p for p in ROOT.rglob("*") if p.is_file() and not p.is_symlink())


def check(path):
    suffix = path.suffix
    if suffix == ".py":
        compile(path.read_bytes(), str(path), "exec", dont_inherit=True)
    elif suffix == ".sh":
        subprocess.run(["bash", "--noprofile", "--norc", "-n", str(path)], check=True)
    elif suffix == ".json":
        json.loads(path.read_bytes())
    elif suffix == ".jsonl":
        for i, line in enumerate(path.read_bytes().splitlines(), 1):
            try:
                json.loads(line)
            except ValueError as exc:
                raise ValueError(f"line {i}: {exc}") from exc
    elif suffix == ".toml":
        tomllib.loads(path.read_text())
    elif suffix == ".plist":
        plistlib.loads(path.read_bytes())
    else:
        return None
    return suffix


def main():
    counts = collections.Counter()
    failed = 0
    for p in paths():
        try:
            kind = check(p)
        except (OSError, SyntaxError, ValueError, subprocess.CalledProcessError) as exc:
            print(f"{p.relative_to(ROOT)}: {exc}", file=sys.stderr)
            failed += 1
        else:
            if kind:
                counts[kind] += 1
    print(", ".join(f"{v} {k}" for k, v in sorted(counts.items())), f"({failed} failures)")
    return int(failed > 0)


if __name__ == "__main__":
    if sys.version_info < (3, 12):
        sys.exit("Use Python 3.12 or newer")
    sys.exit(main())
