"""Select a Live chat template independently of the inference backend."""

from pathlib import Path

from . import deepseek, glimmer, inkling, qwen
from .common import GRID, PIXELS, PLAIN, TIME, TIME_PATIENT, UNTIMED, WORDS

PROFILES = {"qwen4": qwen, "glimmer": glimmer, "inkling": inkling, "deepseek": deepseek}


def detect(vocab):
    if "<|patch|>" in vocab:
        return "glimmer"
    if "<|content_image|>" in vocab and "<|content_model_end_sampling|>" in vocab:
        return "inkling"
    if "<｜deepseek_image｜>" in vocab:
        return "deepseek"
    return "qwen4"


def coordinates(model, options):
    """Return the dimensions used in the prompt and the client's coordinate limits."""
    size = (1280, 720)
    if model in ("glimmer", "deepseek"):
        size = (1000, 1000)
    elif model == "inkling":
        size = options["sizes"][0] if options.get("sizes") else (1280, 736)
    w, h = options.get("units", size)
    # Qwen names a 720p screen in the prompt and uses the full 736-row capture.
    last_y = 735 if h == 720 and model not in ("inkling", "deepseek") else h - 1
    return (w, h), (w - 1, last_y)


def configure(ctx, model, options):
    (w, h), units = coordinates(model, options)
    system = options.get("system") or (Path(__file__).parents[1] / "prompt.txt").read_text().strip()
    words = bool(options.get("words", False))
    hint = TIME_PATIENT if model in ("inkling", "deepseek") else TIME
    system = system.replace("{FORM}", WORDS if words else PLAIN)
    system = system.replace("{TIME}", hint if options.get("timing", True) else UNTIMED)
    system = system.replace("{MACHINE}", options.get("machine", "a Mac"))
    ctx.calls = bool(model == "deepseek" and options.get("calls"))
    if model == "deepseek":
        system = deepseek.system_prompt(system, ctx.calls)
    coords = GRID if w == 1000 else PIXELS.replace("{W}", str(w - 1)).replace("{H}", str(h - 1))
    system = system.replace("{SIZE}", f"{w}x{h}").replace("{COORDINATES}", coords)
    name = options.get("format", model)
    effort = options.get("effort", PROFILES[name].EFFORT if name in PROFILES else "off")
    ctx.start(system, words, name, options.get("role", "tool"), effort)
    return units
