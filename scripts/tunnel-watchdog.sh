#!/bin/bash
# haksterai tunnel watchdog v2
# v1 only probed the public URL, so when the backup connector (parrot) carried
# traffic a dead Dell connector looked healthy. v2 probes the origin too and
# keeps the Dell connector registered.
LOG="/home/ghost/.pm2/logs/tunnel-watchdog.log"
MAX_FAILS=3; INTERVAL=20; COOLDOWN=120
FAIL_COUNT=0; ORIGIN_DOWN=0; LAST_RESTART=0
log(){ echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $1" >> "$LOG"; }
tpid(){ pm2 pid haksterai-dell-tunnel 2>/dev/null | tr -dc "0-9"; }

log "watchdog v2 started (interval=${INTERVAL}s fails=${MAX_FAILS} cooldown=${COOLDOWN}s)"

while true; do
  LOCAL=$(curl -s -o /dev/null -w "%{http_code}" --max-time 8 http://127.0.0.1:3579/api/health 2>/dev/null)
  PUB=$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 https://haksterai.com/api/health 2>/dev/null)
  TPID=$(tpid)

  if [ "$LOCAL" = "200" ]; then
    if [ "$ORIGIN_DOWN" = "1" ]; then log "origin recovered (200)"; ORIGIN_DOWN=0; fi
  else
    if [ "$ORIGIN_DOWN" = "0" ]; then log "ORIGIN unhealthy http=$LOCAL (public=$PUB) — app-side, not restarting tunnel"; ORIGIN_DOWN=1; fi
    FAIL_COUNT=0
    sleep "$INTERVAL"; continue
  fi

  if [ -z "$TPID" ] || [ "$TPID" = "0" ]; then
    NOW=$(date +%s)
    if [ $((NOW - LAST_RESTART)) -ge "$COOLDOWN" ]; then
      log "connector down (pid=$TPID) — starting haksterai-dell-tunnel"
      pm2 start haksterai-dell-tunnel >> "$LOG" 2>&1
      LAST_RESTART=$NOW; sleep 15; continue
    fi
  fi

  if [ "$PUB" = "200" ]; then
    if [ "$FAIL_COUNT" -gt 0 ]; then log "public recovered (200) after $FAIL_COUNT fails"; fi
    FAIL_COUNT=0
  else
    FAIL_COUNT=$((FAIL_COUNT + 1))
    log "public probe failed: http=$PUB (fail $FAIL_COUNT/$MAX_FAILS) origin=ok pid=$TPID"
    if [ "$FAIL_COUNT" -ge "$MAX_FAILS" ]; then
      NOW=$(date +%s)
      if [ $((NOW - LAST_RESTART)) -ge "$COOLDOWN" ]; then
        log "RESTARTING haksterai-dell-tunnel (public http=$PUB, origin ok)"
        pm2 restart haksterai-dell-tunnel >> "$LOG" 2>&1
        LAST_RESTART=$NOW; FAIL_COUNT=0; sleep 15
        [ "$(tpid)" = "0" ] && { log "restart left pid=0 — pm2 start fallback"; pm2 start haksterai-dell-tunnel >> "$LOG" 2>&1; }
      else
        log "in cooldown, skipping restart"; FAIL_COUNT=0
      fi
    fi
  fi

  sleep "$INTERVAL"
done
