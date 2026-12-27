"""DeepSeek V4.1 RIL and full DSML. Compact DSML has its own session."""

import json
import re

from .common import COLLAPSED, NOTHING, PLAIN

SHOTS = 1
POINT = "<｜point｜>[[{},{}]]<｜/point｜>"
SMALL = (714, 420)
SAMPLING = {"temperature": 1.0, "top_p": 1.0}
EFFORT = "off"

POINTS = (
    "Write every point X,Y in your point format, <｜point｜>[[X,Y]]<｜/point｜>, with X and Y relative to the screenshot from 0 to 999: X from 0 (left edge) to 999 (right edge), "
    "Y from 0 (top edge) to 999 (bottom edge). For example click!<｜point｜>[[500,500]]<｜/point｜> clicks the middle of the screen."
)

DS_EXAMPLES = (
    "\n\nThe first two exchanges below are examples of the answer form from another session; the session itself begins after them."
    "<｜User｜>Click the Downloads folder in the sidebar.<｜Assistant｜></think>«click!<｜point｜>[[92,341]]<｜/point｜>»<｜end▁of▁sentence｜>"
    "<｜User｜>Open the second file.<｜Assistant｜></think>«double!<｜point｜>[[455,268]]<｜/point｜>»<｜end▁of▁sentence｜>"
)


# RIL strings are JSON-quoted. The closing quote and even the second byte
# of a backslash escape may be missing while the answer is streaming.
_RIL_QUOTED = re.compile(r'("(?:[^"\\]|\\.)*(?:"|\\?\Z))', re.S)
_DS_POINT = re.compile(r"(?:<｜point｜>)?\[\[\s*(\d+)\s*,\s*(\d+)\s*\]\](?:<｜/point｜>)?")
_DS_PARTIAL = re.compile(r"<｜point｜>$|(?:<｜point｜>)?\[\[?[\d\s,]*\]?$")


def ds_points(text):
    """Convert points to RIL coordinates without changing typed text."""
    chunks = _RIL_QUOTED.split(text)
    for i in range(0, len(chunks), 2):
        chunks[i] = _DS_POINT.sub(r"\1,\2", chunks[i])
    # A marker can span several stream updates. Do not expose its partial
    # spelling to the client, which has already consumed the previous prefix.
    tail = chunks[-1]
    start = tail.rfind("<")
    if start >= 0 and any(tag.startswith(tail[start:]) for tag in ("<｜point｜>", "<｜/point｜>")):
        tail = tail[:start]
    chunks[-1] = _DS_PARTIAL.sub("", tail)
    return "".join(chunks)


def ds_history(act):
    """Write point arguments in the format expected in DeepSeek history."""
    pairs = {"drag": (2, 0), "mark": (2, 0), "arrow": (2, 0), "scroll": (1,)}

    def one(m):
        a = m[2].split(",")
        for i in pairs.get(m[1], (0,)):
            if i + 1 < len(a) and all(re.fullmatch(r"\s*-?\d+\s*", x) for x in a[i : i + 2]):
                a[i : i + 2] = [f"<｜point｜>[[{a[i].strip()},{a[i + 1].strip()}]]<｜/point｜>"]
        return f"{m[1]}!{','.join(a)}"

    return "".join(
        x
        if x.startswith('"')
        else re.sub(
            r"\b(click|right|middle|double|triple|move|mousedown|mouseup|point|note|drag|mark|arrow|scroll)!([^>»\"]*)",
            one,
            x,
        )
        for x in _RIL_QUOTED.split(act)
    )  # (what is typed stays as it is)


# DeepSeek's own way of acting (option "calls"): the tools in its system prompt as its encoding/encoding.py renders them (TOOLS_TEMPLATE), its calls in DSML,
# what a call did as a <tool_result>, and in thinking mode the earlier turns without their thinking (drop_thinking). Its calls are carried out as RIL.
_DSP = {
    "type": "string",
    "description": "the place, in your point format: <｜point｜>[[X,Y]]<｜/point｜>, X and Y from 0 to 999",
}
DS_TOOLS = [
    {
        "name": "click",
        "description": "Left click at a point.",
        "parameters": {
            "type": "object",
            "properties": {
                "point": _DSP,
                "keys": {
                    "type": "string",
                    "description": "keys held down during the click, e.g. cmd or shift+cmd (optional)",
                },
            },
            "required": ["point"],
        },
    },
    {
        "name": "double_click",
        "description": "Double click at a point.",
        "parameters": {"type": "object", "properties": {"point": _DSP}, "required": ["point"]},
    },
    {
        "name": "right_click",
        "description": "Right click at a point.",
        "parameters": {"type": "object", "properties": {"point": _DSP}, "required": ["point"]},
    },
    {
        "name": "move",
        "description": "Move the pointer to a point.",
        "parameters": {"type": "object", "properties": {"point": _DSP}, "required": ["point"]},
    },
    {
        "name": "drag",
        "description": "Drag from one point to another.",
        "parameters": {
            "type": "object",
            "properties": {"start": _DSP, "end": _DSP},
            "required": ["start", "end"],
        },
    },
    {
        "name": "scroll",
        "description": "Turn the mouse wheel.",
        "parameters": {
            "type": "object",
            "properties": {
                "amount": {
                    "type": "integer",
                    "description": "wheel steps from -10 to 10: negative scrolls down, positive up",
                },
                "point": {**_DSP, "description": "where to scroll (optional): " + _DSP["description"]},
            },
            "required": ["amount"],
        },
    },
    {
        "name": "type",
        "description": "Type text.",
        "parameters": {"type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]},
    },
    {
        "name": "key",
        "description": "Press a key or a combination of keys, e.g. return, cmd+t or shift+cmd+4.",
        "parameters": {"type": "object", "properties": {"keys": {"type": "string"}}, "required": ["keys"]},
    },
    {
        "name": "wait",
        "description": "Leave the screen as it is and look at the next screenshot.",
        "parameters": {"type": "object", "properties": {}},
    },
    {
        "name": "done",
        "description": "Finish, when everything the user asked for is done.",
        "parameters": {
            "type": "object",
            "properties": {
                "message": {
                    "type": "string",
                    "description": "one short sentence for the user: what you did, or what you found when they asked for something",
                }
            },
            "required": ["message"],
        },
    },
    {
        "name": "fail",
        "description": "Give up.",
        "parameters": {
            "type": "object",
            "properties": {"reason": {"type": "string", "description": "why, in a few words"}},
            "required": ["reason"],
        },
    },
]
DS_TOOLS_TEXT = (
    '## Tools\n\nYou have access to a set of tools to help answer the user\'s question. You can invoke tools by writing a "<｜DSML｜ calls>" block like the following:\n\n'
    '<｜DSML｜ calls>\n<｜DSML｜ invoke name="$TOOL_NAME">\n<｜DSML｜ parameter name="$PARAMETER_NAME" string="true|false">$PARAMETER_VALUE</｜DSML｜ parameter>\n...\n</｜DSML｜ invoke>\n'
    '<｜DSML｜ invoke name="$TOOL_NAME2">\n...\n</｜DSML｜ invoke>\n</｜DSML｜ calls>\n\n'
    'String parameters should be specified as is and set `string="true"`. For all other types (numbers, booleans, arrays, objects), pass the value in JSON format and set `string="false"`.\n\n'
    "If thinking_mode is enabled (triggered by <think>), you MUST output your complete reasoning inside <think>...</think> BEFORE any tool calls or final response.\n\n"
    "Otherwise, output directly after </think> with tool calls or final response.\n\n### Available Tool Schemas\n\n"
    + "\n".join(json.dumps(t, ensure_ascii=False) for t in DS_TOOLS)
    + "\n\nYou MUST strictly follow the above defined tool name and parameter schemas to invoke tool calls.\n"
)
DS_CALLS_INTRO = (
    "Act on the desktop with the tools below: one tool call after each screenshot. Give every point in your point format, <｜point｜>[[X,Y]]<｜/point｜>, with X and Y relative "
    "to the screenshot from 0 to 999: X from 0 (left edge) to 999 (right edge), Y from 0 (top edge) to 999 (bottom edge). To wait for the screen to change, call wait: new screenshots "
    "keep coming by themselves. When everything the user asked for is done, call done. After a call, each screenshot comes with its result: how long after the call was carried out it was "
    "taken, and where the pointer is.\nCollapsed screenshots appear as: This screenshot has been collapsed."
)
DS_CALLS_NOTHING = "Your last answer had no tool call, so nothing was carried out."


def _ds_call(name, point):
    return f'<｜DSML｜ invoke name="{name}">\n<｜DSML｜ parameter name="point" string="true"><｜point｜>[[{point[0]},{point[1]}]]<｜/point｜></｜DSML｜ parameter>\n</｜DSML｜ invoke>'


DS_CALL_EXAMPLES = (
    "\n\nThe first two exchanges below are examples of the answer form from another session; the session itself begins after them."
    "<｜User｜>Click the Downloads folder in the sidebar.<｜Assistant｜></think>\n\n<｜DSML｜ calls>\n"
    + _ds_call("click", (92, 341))
    + "\n</｜DSML｜ calls><｜end▁of▁sentence｜>"
    "<｜User｜>Open the second file.<｜Assistant｜></think>\n\n<｜DSML｜ calls>\n"
    + _ds_call("double_click", (455, 268))
    + "\n</｜DSML｜ calls><｜end▁of▁sentence｜>"
)


def ds_calls_prompt(s):
    """The system prompt with tools in place of RIL"""
    s = re.sub(
        r"Use RIL to invoke the desktop endpoints below\..*?Collapsed screenshots appear as: This screenshot has been collapsed\.",
        lambda m: DS_CALLS_INTRO,
        s,
        flags=re.S,
    )
    s = s.replace(
        PLAIN,
        "After each screenshot answer with exactly one tool call. Think in a few words about what to do, not about where: positions are written directly into the call, never worked out or mentioned in your thoughts.",
    )
    return (
        s.replace("answer «noop!»", "call wait")
        .replace("with «noop!»", "with wait")
        .replace("«noop!»", "wait")
    )


_DS_INVOKE = re.compile(r"<(?:｜DSML｜)?\s?invoke name=\"([^\"]*)\">(.*?)</(?:｜DSML｜)?\s?invoke>", re.S)
_DS_PARAM = re.compile(
    r"<(?:｜DSML｜)?\s?parameter name=\"([^\"]*)\"(?: string=\"(true|false)\")?>(.*?)</(?:｜DSML｜)?\s?parameter>",
    re.S,
)
_DS_CALLS = re.compile(r"<(?:｜DSML｜)?\s?calls>")
_DS_CALLS_END = re.compile(r"</(?:｜DSML｜)?\s?calls>")


def ds_invokes(text):
    """the complete calls in a DSML block: [(name, [(parameter, string, value)])]"""
    m = _DS_CALLS.search(text)
    return (
        []
        if not m
        else [
            (n, [(k, s or "true", v) for k, s, v in _DS_PARAM.findall(body)])
            for n, body in _DS_INVOKE.findall(text[m.end() :])
        ]
    )


def _ds_xy(v):
    n = re.findall(r"-?\d+(?:\.\d+)?", v or "")
    return f"{round(float(n[0]))},{round(float(n[1]))}" if len(n) >= 2 else None


def _ril_str(s):
    return json.dumps(s, ensure_ascii=False).replace("«", "\\u00ab").replace("»", "\\u00bb")


def _ril_keys(keys):
    return ",".join(
        k.lower()
        if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k) and k not in ("on", "off", "nil")
        else _ril_str(k)
        for k in re.split(r"\s*\+\s*|\s*,\s*|\s+", keys.strip())
        if k
    )


def ds_event(name, a):
    """one call as one RIL event (an unknown one stays unknown: the screenshot after it says so)"""
    p = _ds_xy(a.get("point"))
    if name in ("click", "double_click", "right_click", "middle_click", "triple_click", "move"):
        ev = {
            "click": "click",
            "double_click": "double",
            "right_click": "right",
            "middle_click": "middle",
            "triple_click": "triple",
            "move": "move",
        }[name]
        return f"{ev}!{p}" + (f",({_ril_keys(a['keys'])},)" if p and a.get("keys") else "") if p else f"{ev}!"
    if name == "drag":
        x, y = _ds_xy(a.get("start")), _ds_xy(a.get("end"))
        return f"drag!{x},{y}" if x and y else "drag!"
    if name == "scroll":
        try:
            n = round(float(a.get("amount", "0")))
        except ValueError:
            n = 0
        return f"scroll!{n}" + (f",{p}" if p else "")
    if name == "type":
        return "type!" + _ril_str(a.get("text", ""))
    if name == "key":
        return "key!" + _ril_keys(a.get("keys", ""))
    if name == "wait":
        return "noop!"
    if name == "done":
        return "done!" + _ril_str(a.get("message", ""))
    if name == "fail":
        return "fail!" + _ril_str(a.get("reason", ""))
    return re.sub(r"[^a-z_]", "", name.lower()) + "!"


def ds_calls(text, over=False):
    """DeepSeek's calls as one RIL program, as far as they are complete; an answer without calls is its last word to the user: done!"..." (in the end only)"""
    m = _DS_CALLS.search(text)
    if not m:
        return f"«done!{_ril_str(text.strip())}»" if over and text.strip() else ""
    evs = [ds_event(n, {k: v for k, _, v in ps}) for n, ps in ds_invokes(text)]
    closed = over or _DS_CALLS_END.search(text, m.end())
    return ("«" + ">".join(evs) + ("»" if closed else "")) if evs else ("«noop!»" if closed else "")


def ds_dsml(text):
    """an answer as the history keeps it: its complete calls rewritten in DSML as its encoding writes them, every point in its point format; without calls, its words"""
    calls = ds_invokes(text)
    if not calls:
        return text.strip()

    def val(k, v):
        return (
            f"<｜point｜>[[{_ds_xy(v)}]]<｜/point｜>" if k in ("point", "start", "end") and _ds_xy(v) else v
        )

    inv = [
        f'<｜DSML｜ invoke name="{n}">\n'
        + "\n".join(
            f'<｜DSML｜ parameter name="{k}" string="{s}">{val(k, v)}</｜DSML｜ parameter>' for k, s, v in ps
        )
        + "\n</｜DSML｜ invoke>"
        for n, ps in calls
    ]
    return "\n\n<｜DSML｜ calls>\n" + "\n".join(inv) + "\n</｜DSML｜ calls>"


def system_prompt(system, calls):
    system = (
        system.replace("* The screen's resolution is {SIZE}.\n", "")
        .replace(
            "* Earlier screenshots in the conversation are kept smaller, to save space; the newest one is always full size, and coordinates always refer to it.",
            "* Only the newest screenshot is shown; the earlier ones are collapsed. Coordinates always refer to the newest one.",
        )
        .replace("{COORDINATES}", POINTS)
    )
    return ds_calls_prompt(system) if calls else system


def start(c, system, role):
    e = c.enc
    budget = {"low": 50, "medium": 75, "high": 75, "max": 100}.get(c.effort, c.effort)
    effort = (
        ""
        if c.effort == "off"
        else f"Reasoning Effort: {budget} (range 1-100, the higher the value, the more thorough the reasoning)\n\n"
    )
    if c.calls:
        c.lead = ""
    examples = (
        "\n\n" + DS_TOOLS_TEXT + DS_CALL_EXAMPLES if c.calls else DS_EXAMPLES if c.effort == "off" else ""
    )
    c.head = e("<｜begin▁of▁sentence｜><｜System｜>" + effort + system + examples)
    c.user = "<｜User｜>"
    c.end = e("<｜end▁of▁sentence｜>")[0]
    c.mark = "</think>"
    c.pad = c.tok.convert_tokens_to_ids("<｜deepseek_image｜>")
    c.tail = e("<｜Assistant｜>" + ("</think>" + c.lead if c.effort == "off" else "<think>"))
    if c.calls and c.effort != "off":
        c.htail = e("<｜Assistant｜></think>")
    c.open = dict.fromkeys((True, False), e(c.user))
    c.gone = dict.fromkeys((True, False), e(c.user + COLLAPSED))
    c.close, c.nl = [], []


def words(c, first, picture, say, stamp):
    if c.calls:
        stamp = stamp.replace(NOTHING.lstrip(), DS_CALLS_NOTHING)
        if stamp and not first:
            stamp = f"<tool_result>{stamp}</tool_result>"
    text = ("\n\n" if c.calls else "\n").join(x for x in (stamp, say) if x)
    return "\n\n" + text if picture and text else text


def action(c, text, finished):
    return ds_calls(text, finished) if c.calls else ds_points(re.sub(r"^«+", "«", text))


def reply(c, command, thought, answer, tokens):
    if c.calls:
        return thought, c.enc(ds_dsml(answer)) + [c.end]
    prefix = thought + "</think>" if c.effort != "off" else ""
    return thought, c.enc(prefix + ds_history(command.removeprefix(c.lead))) + [c.end]
