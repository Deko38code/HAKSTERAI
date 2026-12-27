"""Inkling 2 messages of typed parts."""

from .common import COLLAPSED

SHOTS = 0
SMALL = (480, 280)
SAMPLING = {"temperature": 0.6, "top_p": 0.95}
EFFORT = "off"


def start(c, system, role):
    e = c.enc
    level = {"none": 0, "off": 0, "minimal": 0.1, "low": 0.2, "medium": 0.7, "high": 0.9}.get(
        c.effort, c.effort
    )
    if not float(level):
        c.effort = "off"
        c.lead = "" if c.words else "«"
    c.head = e(
        f"<|message_system|><|content_text|>{system}<|end_message|>"
        f"<|message_system|><|content_text|>Thinking effort level: {level}<|end_message|>"
    )
    c.user = "<|message_user|><|content_text|>"
    c.end = e("<|content_model_end_sampling|>")[0]
    c.mark = "<|content_text|>"
    c.pad = c.tok.convert_tokens_to_ids("<|unused_200054|>")
    c.nl = []
    c.tail = e("<|message_model|>" + (c.mark + c.lead if c.effort == "off" else "<|content_thinking|>"))
    c.open = dict.fromkeys((True, False), e("<|message_user|>"))
    c.gone = dict.fromkeys((True, False), e(c.user + COLLAPSED + "<|end_message|>"))
    c.close = e("<|end_message|>")


def words(c, first, picture, say, stamp):
    text = "\n".join(x for x in (stamp, say) if x)
    if not picture:
        return f"{text}<|end_message|>"
    return f"{c.user}{text}<|end_message|>" if text else ""


def reply(c, command, thought, answer, tokens):
    thought = thought.partition("<|end_message|>")[0]
    prefix = thought + "<|end_message|><|message_model|><|content_text|>" if c.effort != "off" else ""
    return thought, c.enc(prefix + command.removeprefix(c.lead) + "<|end_message|>") + [c.end]
