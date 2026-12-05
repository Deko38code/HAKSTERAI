#!/usr/bin/env bash
# One-shot owner-authorized server apply.
#
# Why this exists: the owner asked for the pending server update to be applied
# ("apply"). The only thing holding it is the live stream of the turn that asked
# for it — firing instantly would cut that answer off before it is delivered.
# So this waits for the stream to close (no `live request open` for 9 s), then
# calls the owner route, then verifies the new process and the route the profit
# tab needs.
#
# It never prints the owner key, never kills anything, and only ever ends the
# API process itself (pm2 brings it back on the new code — §43/§45).
set -u
LOG=/home/ghost/haksterAi/logs/apply-server-update.log
mkdir -p "$(dirname "$LOG")"
say() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$LOG"; }
BASE=http://127.0.0.1:3580

old=$(curl -s --max-time 5 "$BASE/api/version" \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["server"]["build"])' 2>/dev/null)
say "armed: waiting for the live turn to close (running server build ${old:-unknown})"

idle=0
for _ in $(seq 1 200); do            # ~10 min at 3 s
  hr=$(curl -s --max-time 5 "$BASE/api/version" \
    | python3 -c 'import sys,json;print(json.load(sys.stdin)["server"].get("holdReason") or "")' 2>/dev/null)
  if [ "$hr" != "live request open" ]; then idle=$((idle + 1)); else idle=0; fi
  [ "$idle" -ge 3 ] && break
  sleep 3
done
if [ "$idle" -lt 3 ]; then
  say "gave up: a live request stayed open for 10 min — nothing applied"
  exit 0
fi

say "gate open (no live request for 9 s) — requesting the apply"
python3 - "$BASE" <<'PY' >>"$LOG" 2>&1
import json, os, sys, urllib.request
base = sys.argv[1]
key = (json.load(open(os.path.expanduser('~/.hakster/config.json'))) or {}).get('ownerApiKey') or ''
req = urllib.request.Request(
    base + '/api/admin/apply-server-update', data=b'{}', method='POST',
    headers={'Content-Type': 'application/json', 'X-Api-Key': key})
try:
    with urllib.request.urlopen(req, timeout=10) as r:
        body = json.loads(r.read().decode() or '{}')
    print('apply answered', r.status, 'ok=', body.get('ok'),
          'applying=', body.get('applying'), 'reason=', body.get('reason'))
except Exception as e:
    print('apply call failed:', type(e).__name__, e)
PY

# Verify the restarted process carries the new code and the profit route answers.
new=""
for _ in $(seq 1 60); do             # ~3 min
  sleep 3
  new=$(curl -s --max-time 5 "$BASE/api/version" \
    | python3 -c 'import sys,json;print(json.load(sys.stdin)["server"]["build"])' 2>/dev/null)
  [ -n "$new" ] && [ "$new" != "${old:-}" ] && break
  new=""
done
if [ -z "$new" ]; then
  say "restart not observed within 3 min — server build still ${old:-unknown}"
  exit 0
fi
say "server restarted on ${new}"

python3 - "$BASE" <<'PY' >>"$LOG" 2>&1
import json, os, sys, urllib.request
base = sys.argv[1]
key = (json.load(open(os.path.expanduser('~/.hakster/config.json'))) or {}).get('ownerApiKey') or ''
for path in ('/api/admin/spend-projection', '/api/admin/profit-live',
             '/api/admin/memecoins/safety?chain=solana&address=DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263'):
    req = urllib.request.Request(base + path, headers={'X-Api-Key': key})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            body = json.loads(r.read().decode() or '{}')
        print(path, '->', r.status,
              'ok=', body.get('ok'),
              'rows=', (body.get('projection') or {}).get('rows') or body.get('rows'),
              'verdict=', (body.get('safety') or {}).get('verdict'))
    except Exception as e:
        print(path, '-> failed:', type(e).__name__,
              getattr(e, 'code', ''), e)
PY
say "verify pass done"
