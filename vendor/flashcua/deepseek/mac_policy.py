"""Native DeepSeek tool calls for Live on macOS."""
import base64
import io
import json
import re
import uuid


SYSTEM = """You operate a Mac running macOS in real time. Always call screenshot first, even for keyboard tasks. Then make one tool call per screenshot. Each call gives you the next screenshot. Use the latest image for coordinates, in [x, y] pixels from its top left. Click the center of a visible target.

You are much faster than the desktop. If you do not see the effect of your last action yet, the screenshot most likely arrived too early. Call wait to see the next screenshot. Each screenshot says how long it has been since your last mouse or keyboard action. Waiting does not restart that clock.

As soon as you see the expected change, continue. While it is missing, keep calling wait for at least one second. That can take many screenshots. Before 1.00 s, do not repeat the action or try a different action unless the screen shows a clear error. A second click can close a menu that was about to open.

Examples of waiting
- You type a search query. At 0.12 s the complete text is already visible in the right field. Press Enter immediately.
- You want File > Save As. You click File. At 0.15 s the menu is missing. Call wait. At 0.32 s it is still missing. Call wait. At 0.50 s the menu is open. Click Save As now.
- You press Command+Space. At 0.15 s there is no Spotlight search field yet. Call wait. At 0.45 s it is still missing. Call wait. At 0.75 s it is still missing. Call wait. At 1.05 s Spotlight is open. Now type. Only if it were still missing at 1.05 s would you consider pressing Command+Space again.
- You launch an app. At 0.20 s there is no window. Call wait. At 0.70 s and 1.20 s you see a spinner. Keep calling wait. At 1.65 s the window is blank. Call wait. At 2.00 s the document appears. Now edit it.
- You click Save. At 0.30 s a dialog says the filename is invalid. Correct it now.

Follow the user's exact request. Save edits and handle any confirmation dialogs. Leave a requested window or menu open. Call done as soon as you see the requested result. Include a brief answer for the user.
Some requests are impossible as stated. If a required feature is unavailable or the user's constraints make the task impossible, call infeasible with the specific reason. Check the relevant options if unsure. A slow screen or a failed attempt is not enough."""


def tool(name, description, **fields):
    schema = dict(type="object", properties=fields, required=list(fields))
    return dict(type="function", function=dict(name=name, description=description, parameters=schema))


POINT = dict(type="array", items=dict(type="integer", minimum=0), minItems=2, maxItems=2,
             description="[x, y] in pixels of the latest screenshot.")
TEXT = dict(type="string")
TOOLS = [
    tool("screenshot", "Take a screenshot of the desktop."),
    tool("left_click", "Left click at a position and return the screen.", coordinate=POINT),
    tool("double_click", "Double click.", coordinate=POINT),
    tool("right_click", "Open a context menu.", coordinate=POINT),
    tool("move", "Move the pointer to hover over an item.", coordinate=POINT),
    tool("point", "Show the user where something is with a five-second ring. This does not click "
         "or move the mouse. Only the user sees the ring, so continue without waiting for it.", coordinate=POINT),
    tool("drag", "Hold the left button and drag between points.", start=POINT, end=POINT),
    tool("scroll", "Scroll at a point. Positive steps scroll down, negative up.",
         coordinate=POINT, steps=dict(type="integer", minimum=-15, maximum=15)),
    tool("press_key", "Press one key or simultaneous Mac shortcut, e.g. enter, esc, cmd+s, "
         "cmd+shift+s, cmd+space, option+left.", key=TEXT),
    tool("key_down", "Hold keys across screenshots until key_up, e.g. right or w+d.", key=TEXT),
    tool("key_up", "Release held keys, e.g. right, w+d, or all.", key=TEXT),
    tool("type_text", "Type literal text into the focused field. Use a separate key call for Enter.",
         text=dict(type="string", maxLength=4096)),
    tool("wait", "Look at the next screenshot without sending input. Elapsed time continues "
         "from the last mouse or keyboard action."),
    tool("done", "Finish after verifying the requested state. Give the user a brief answer.", message=TEXT),
    tool("infeasible", "Stop when the exact request is impossible under the specified constraints.", reason=TEXT),
]
FIELDS = {t["function"]["name"]: t["function"]["parameters"]["properties"] for t in TOOLS}
POINTER = {"left_click": "click", "double_click": "double", "right_click": "right", "move": "move", "point": "point"}
MODIFIERS = {"cmd", "ctrl", "shift", "option", "fn"}
KEYS = set(("enter kp_enter tab space backspace delete esc left right up down home end pageup pagedown "
            "minus plus equal underscore period comma slash backslash semicolon colon apostrophe quotedbl "
            "grave tilde bracketleft bracketright braceleft braceright parenleft parenright asterisk "
            "ampersand percent dollar numbersign at exclam question less greater bar asciicircum").split())
KEYS.update("f" + str(i) for i in range(1, 20))
KEYS.update("abcdefghijklmnopqrstuvwxyz0123456789")
ALIASES = {
    "command": "cmd", "meta": "cmd", "super": "cmd", "control": "ctrl", "alt": "option",
    "return": "enter", "escape": "esc", "del": "delete", "forwarddelete": "delete",
    "page_up": "pageup", "page_down": "pagedown", "pgup": "pageup", "pgdn": "pagedown",
    "arrowup": "up", "arrowdown": "down", "arrowleft": "left", "arrowright": "right",
    "bracket_left": "bracketleft", "bracket_right": "bracketright", "equals": "equal",
    "dot": "period", "quote": "apostrophe", "backtick": "grave", "hyphen": "minus",
    "-": "minus", "+": "plus", "=": "equal", "_": "underscore", ".": "period", ",": "comma",
    "/": "slash", "\\": "backslash", ";": "semicolon", ":": "colon", "'": "apostrophe",
    '"': "quotedbl", "~": "tilde", "[": "bracketleft", "]": "bracketright", "{": "braceleft",
    "}": "braceright", "(": "parenleft", ")": "parenright", "*": "asterisk", "&": "ampersand",
    "%": "percent", "$": "dollar", "#": "numbersign", "@": "at", "!": "exclam", "?": "question",
    "<": "less", ">": "greater", "|": "bar", "^": "asciicircum", chr(96): "grave",
}


def chord(text, *, hold=False):
    parts = [v.strip() for v in text.strip().lower().split("+")]
    if parts[-2:] == ["", ""]:
        parts[-2:] = ["plus"]
    keys = [ALIASES.get(k, k) for k in parts]
    if hold:
        if len(set(keys)) != len(keys) or not set(keys) <= KEYS | MODIFIERS:
            raise ValueError("Use Mac key names joined with +.")
        return ",".join(keys)
    # Hands.press uses the active Mac layout for shifted characters, including plus.
    if (len(set(keys)) != len(keys) or keys[-1] not in KEYS or
            any(k not in MODIFIERS for k in keys[:-1])):
        raise ValueError("Use one Mac key or a simultaneous shortcut such as cmd+s.")
    return ",".join(keys)


CALL = re.compile(r'<｜DSML｜ calls>\s*<｜DSML｜ invoke name="(\w+)">(.*?)</｜DSML｜ invoke>\s*</｜DSML｜ calls>', re.S)
PARAM = re.compile(r'\s*<｜DSML｜ parameter name="(\w+)" string="(true|false)">(.*?)</｜DSML｜ parameter>', re.S)


def parse(raw):
    """DeepSeek's string arguments may contain literal '&' and '<'."""
    if raw.strip() and all(marker not in raw for marker in ("｜DSML｜", "«", "»", "<think>", "</think>")):
        return "done", {"message": raw.strip()}, None
    start = raw.find("<｜DSML｜")
    match = CALL.fullmatch(raw[start:].strip()) if start >= 0 else None
    if not match or match[1] not in FIELDS:
        raise ValueError("Return one native tool call. Use done or infeasible to finish.")
    name, body = match.groups()
    args = {}
    pos = 0
    while body[pos:].strip():
        part = PARAM.match(body, pos)
        if not part or part[1] in args or "<｜DSML｜" in part[3] or "</｜DSML｜" in part[3]:
            raise ValueError("Return exactly one complete tool call.")
        key, flag, value = part.groups()
        args[key] = value if flag == "true" else json.loads(value)
        pos = part.end()
    if args.keys() != FIELDS[name].keys():
        raise ValueError("Expected arguments " + str(list(FIELDS[name])))
    for key, field in FIELDS[name].items():
        if field["type"] == "string" and (not isinstance(args[key], str) or not args[key]):
            raise ValueError("Supply nonempty text.")
    return name, args, raw[:start].strip() or None


def quoted(kind, text):
    return "«" + kind + "!" + json.dumps(text, ensure_ascii=False) + "»"


def command(name, args, size):
    """Only validated numbers, named keys and JSON-quoted strings cross the wire."""
    if size is None and name != "screenshot":
        raise ValueError("Request a screenshot first.")

    def point(xy):
        if (not isinstance(xy, list) or len(xy) != 2 or
                any(type(c) is not int or not 0 <= c < bound for c, bound in zip(xy, size))):
            raise ValueError("Use pixel coordinates inside the latest screenshot.")
        return "%d,%d" % tuple(xy)

    if name in ("screenshot", "wait"):
        return ""
    if name in POINTER:
        return "«" + POINTER[name] + "!" + point(args["coordinate"]) + "»"
    if name == "drag":
        return "«drag!" + point(args["start"]) + "," + point(args["end"]) + "»"
    if name == "scroll":
        steps = args["steps"]
        if type(steps) is not int or not 1 <= abs(steps) <= 15:
            raise ValueError("Scroll by 1 to 15 steps.")
        # CGEvent's positive vertical wheel direction is up.
        return "«scroll!%d,%s»" % (-steps, point(args["coordinate"]))
    if name == "press_key":
        return "«key!" + chord(args["key"]) + "»"
    if name in ("key_down", "key_up"):
        key = args["key"]
        if name == "key_up" and key.strip().lower() == "all":
            return "«keyup!»"
        return "«" + name.replace("_", "") + "!" + chord(key, hold=True) + "»"
    if name == "type_text":
        text = args["text"]
        if len(text) > 4096 or any(ord(c) < 32 and c not in "\t\n" for c in text):
            raise ValueError("Use up to 4096 text characters.")
        return quoted("type", text)
    if name == "done":
        return quoted("done", args["message"])
    if name == "infeasible":
        return quoted("fail", args["reason"])
    raise ValueError("Unknown tool.")


def mask_corner_dot(image):
    """Black out an isolated purple dot on the model's private RGB copy."""
    from PIL import Image

    # In a 1280x736 Mac capture the dot is centered near (1268, 12).
    # Scale a small box around it. A menu clock can sit just to its left.
    w, h = image.size
    cx, cy = w - round(w * 12 / 1280), round(h * 12 / 736)
    rx, ry = round(w * 8 / 1280), round(h * 8 / 736)
    if min(rx, ry) < 4:
        return False
    box = (cx - rx, cy - ry, cx + rx, cy + ry)
    corner = image.crop(box).resize((16, 16), Image.Resampling.BOX)
    for point in ((8, 8), (7, 7), (9, 9)):
        r, g, b = corner.getpixel(point)
        if b < 128 or b - max(r, g) < 64:
            return False

    # Require a black border around the dot, allowing for compression noise.
    corner.paste((0, 0, 0), (3, 3, 13, 13))
    if any(high > 16 for _, high in corner.getextrema()):
        return False
    image.paste((0, 0, 0), box)
    return True


def stamp(elapsed_ms):
    if elapsed_ms is None:
        return "No mouse or keyboard action yet."
    return f"Observed {int(elapsed_ms / 10) / 100:.2f} s after your last mouse or keyboard action."


def observation(name, args, content, reasoning, image, elapsed_ms):
    frame_id = str(uuid.uuid4())
    call_id = "call" + uuid.uuid4().hex[:18]
    buf = io.BytesIO()
    image.save(buf, "JPEG", quality=90, subsampling=0)
    url = "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()
    call = dict(name=name, arguments=json.dumps(args, ensure_ascii=False))
    reply = dict(role="assistant", content=content, tool_calls=[dict(id=call_id, type="function", function=call)])
    if reasoning is not None:
        reply["reasoning_content"] = reasoning
    result = f"{stamp(elapsed_ms)}\nscreenshot {image.width}x{image.height} (screen 0, frameId {frame_id})"
    return frame_id, [
        reply,
        dict(role="tool", tool_call_id=call_id, content=result),
        dict(role="user", content=[
            dict(type="text", text="Image(s) from tool result #1 (computer):"),
            dict(type="image_url", image_url=url, uuid=frame_id),
        ]),
    ]
