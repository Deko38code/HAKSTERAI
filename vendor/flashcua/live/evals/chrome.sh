#!/bin/sh
# A clean Chrome on $DISPLAY at the URL given, the one before it closed; DevTools on port $CDP (default 9222 + the display's number), for checks (page.py).
# $CHROME: the browser (default: Playwright's Chromium, else google-chrome or chromium).
N=${DISPLAY#*:}; N=${N%%.*}; CDP=${CDP:-$((9222 + N))}; URL=${1:-about:blank}; D=${XDG_RUNTIME_DIR:-/tmp}/live_chrome_${DISPLAY#:}
if [ -z "$CHROME" ]; then CHROME=$(ls -d "$HOME"/.cache/ms-playwright/chromium-*/chrome-linux64/chrome 2>/dev/null | sort -V | tail -1); fi
[ -n "$CHROME" ] || CHROME=$(command -v google-chrome || command -v chromium || command -v chromium-browser)
[ -n "$CHROME" ] || { echo "no Chrome: set CHROME" >&2; exit 1; }
if [ -f "$D.pid" ]; then kill "$(cat "$D.pid")" 2>/dev/null; sleep 1; fi
rm -rf "$D.profile"; mkdir -p "$D.profile"
W=$(${PYTHON:-python3} -c "import os,sys; sys.path.insert(0,'$(dirname "$0")/..'); from Xlib import display; s=display.Display().screen(); print(f'{s.width_in_pixels},{s.height_in_pixels}')" 2>/dev/null || echo 1920,1080)
"$CHROME" --no-sandbox --disable-gpu --disable-dev-shm-usage --no-first-run --no-default-browser-check --disable-infobars --test-type --disable-features=Translate \
  --password-store=basic --user-data-dir="$D.profile" --remote-debugging-port="$CDP" --window-position=0,0 --window-size="$W" "$URL" > "$D.log" 2>&1 &
echo $! > "$D.pid"
for i in $(seq 1 100); do curl -s "localhost:$CDP/json" | grep -q '"type": "page"' && break; sleep .1; done
sleep 2; echo "Chrome $(cat "$D.pid") at $URL"
