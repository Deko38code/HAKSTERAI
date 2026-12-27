"""Muse Glimmer 1.5 chat format."""

from .common import COLLAPSED

SHOTS = 0
SMALL = (448, 308)
SAMPLING = {"temperature": 1.0, "top_p": 0.95, "top_k": 64}
EFFORT = "low"


def start(c, system, role):
    e = c.enc
    c.user = "<|start|>user<|message|>"
    c.end = e("<|eot|>")[0]
    c.pad = e("<|patch|>")[0]
    c.mark = "to=user"
    c.head = e(
        c.tok.apply_chat_template(
            [{"role": "system", "content": system}], tokenize=False, reasoning_effort=c.effort
        )
    )
    c.tail = e("<|start|>assistant")
    c.open = dict.fromkeys((True, False), e(c.user))
    c.gone = dict.fromkeys((True, False), e(c.user + COLLAPSED))
    c.close, c.nl = [], []


def words(c, first, picture, say, stamp):
    return (f"\n{stamp}" if stamp else "") + (f"\n{say}" if say else "") + "<|eot|>"


def reply(c, command, thought, answer, tokens):
    return thought, c.enc(" to=user<|message|>" + command) + [c.end]
