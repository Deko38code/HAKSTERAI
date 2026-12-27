"""Qwen4 and the RIL-trained Qwen3.8 chat templates."""

from .common import COLLAPSED

SHOTS = 0
SMALL = (448, 256)
SAMPLING = {"temperature": 1.0, "top_p": 0.95, "top_k": 20}
EFFORT = "low"


def start(c, system, role):
    e = c.enc
    c.user = "<|im_start|>user"
    c.end = e("<|im_end|>")[0]
    c.pad = e("<|image_pad|>")[0]
    c.nl = e("\n")
    c.mark = "</think>"
    if c.format == "qwen4":
        first, then = "<|im_start|>user\n", f"<|im_start|>{role}\n"
        c.sep = role == "tool"
        c.head = e(
            f"<|im_start|>system\nReasoning effort is set to {c.effort}.<|im_end|>\n"
            f"<|im_start|>system\n{system}<|im_end|>\n"
        )
        after = ""
        c.tail = e("<|im_start|>assistant\n<think>" + ("</think>" if c.effort == "off" else "") + c.lead)
    else:
        first = then = "<|im_start|>user\n<tool_response>\n"
        c.sep = False
        c.head = e(f"<|im_start|>system\n{system}<|im_end|>\n")
        after = "\n</tool_response>"
        c.tail = e("<|im_start|>assistant\n<think>\n\n</think>\n\n" + c.lead)
    c.open = {True: e(first + "<|vision_start|>"), False: e(then + "<|vision_start|>")}
    c.gone = {True: e(first + COLLAPSED + after), False: e(then + COLLAPSED + after)}
    c.close = e("<|vision_end|>" + after)


def words(c, first, picture, say, stamp):
    message = ("\n" if c.format == "qwen4" else "\nUser: ") + say if say else ""
    timing = f"\n{stamp}" if stamp else ""
    if c.sep and not first and picture:
        user = f"<|im_start|>user\n{say}<|im_end|>\n" if say else ""
        return f"{timing}\n<|im_end|>\n{user}"
    return f"{timing}{message}<|im_end|>\n"


def reply(c, command, thought, answer, tokens):
    if command != answer and "«" in command:
        tokens = c.enc((thought + "</think>" if c.effort != "off" else "") + command) + [c.end]
    return thought, tokens
