"""On the Mac (system python3 with Quartz): carry out one action. mac_do.py click X Y (points) | type TEXT | key COMBO | size"""
import sys, time, subprocess, Quartz as Q
a = sys.argv[1]
if a == "size": b = Q.CGDisplayBounds(Q.CGMainDisplayID()); print(int(b.size.width), int(b.size.height))
elif a == "click":
    x, y = float(sys.argv[2]), float(sys.argv[3])
    for t in (Q.kCGEventMouseMoved, Q.kCGEventLeftMouseDown, Q.kCGEventLeftMouseUp):
        Q.CGEventPost(Q.kCGHIDEventTap, Q.CGEventCreateMouseEvent(None, t, (x, y), Q.kCGMouseButtonLeft)); time.sleep(.02)
elif a == "type": subprocess.run(["osascript", "-e", f'tell application "System Events" to keystroke {sys.argv[2]!r}'.replace("'", '"')])
elif a == "key":
    parts = sys.argv[2].lower().split("+"); k = parts[-1]; mods = [m for m in parts[:-1]]
    codes = {"return": 36, "enter": 36, "space": 49, "tab": 48, "escape": 53, "esc": 53, "delete": 51, "left": 123, "right": 124, "down": 125, "up": 126}
    using = ", ".join({"cmd": "command down", "command": "command down", "shift": "shift down", "alt": "option down", "option": "option down", "ctrl": "control down"}[m] for m in mods)
    what = f"key code {codes[k]}" if k in codes else f'keystroke "{k}"'
    subprocess.run(["osascript", "-e", f'tell application "System Events" to {what}' + (f" using {{{using}}}" if using else "")])
