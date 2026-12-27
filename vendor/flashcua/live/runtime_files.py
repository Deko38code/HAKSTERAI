"""The files shared by Live's Modal images and `serve.sh push`."""

from pathlib import Path

# Reload dependencies before the modules that import their classes.
MODULES = (
    "wire",
    "models.common",
    "models.qwen",
    "models.inkling",
    "models.glimmer",
    "models.deepseek",
    "models",
    "session",
)
COMPACT_MODULES = ("deepseek.mac_policy", "deepseek.compact_dsml", "deepseek.live_session")


def reload_files(compact):
    modules = MODULES + ("backends.vllm",) + (COMPACT_MODULES if compact else ())
    files = tuple("models/__init__.py" if m == "models" else m.replace(".", "/") + ".py" for m in modules)
    return files + ("ears.py", "prompt.txt")


def source(root, name):
    return (root.parent if name.startswith("deepseek/") else root) / name


def mount(image, compact=False, *, rgb=False):
    root = Path(__file__).resolve().parent
    for name in ("server.py", "runtime_files.py", "backends/__init__.py", *reload_files(compact)):
        image = image.add_local_file(str(source(root, name)), "/live/" + name)
    if rgb:
        image = image.add_local_file(str(root / "backends/rgb.py"), "/live/backends/rgb.py")
        image = image.add_local_file(str(root.parent / "ril/frame_codec.py"), "/live/frame_codec.py")
    return image
