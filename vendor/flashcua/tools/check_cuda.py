"""Load the serving libraries and check their Python bindings without a GPU."""
import ctypes as C
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "q4/kern"), str(ROOT / "glimmer/kern")]


def main():
    folder = Path(sys.argv[1] if len(sys.argv) > 1 else Path(os.getenv("UFV_BUILD_DIR", ROOT / ".build")) / "cuda")
    for name in ("q4k", "glk", "gla", "gfa", "gln", "gld"):
        os.environ[name.upper() + "_LIB"] = str((folder / f"lib{name}.so").resolve(strict=True))

    import q4k
    import glk
    import gld

    # These wrappers assert that native and ctypes argument sizes agree.
    # Only use the metadata exports here. gln.lib() also queries a GPU.
    libs = {"q4k": q4k.lib(), "glk": glk.lib(), "gla": glk.alib(), "gld": gld.lib(),
            "gfa": glk.flib(), "gln": C.CDLL(os.environ["GLN_LIB"])}
    for name, lib in libs.items():
        sizes = (C.c_int * 8)()
        if name == "gfa":
            sizes[0] = glk.Full.CTAS
        rc = getattr(lib, name + "_sizes")(sizes)
        if rc != 0 or min(sizes[:2]) <= 0:
            raise RuntimeError(f"{name}: rc={rc}, invalid sizes {list(sizes)}")
        print(name, list(sizes))
    for export in ("gln_run", "gln_topk", "gln_topk_sizes"):
        getattr(libs["gln"], export)


if __name__ == "__main__":
    if not __debug__:
        sys.exit("This check requires Python assertions")
    main()
