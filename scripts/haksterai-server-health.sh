#!/usr/bin/env bash
# ── HaksterAI server health monitor ─────────────────────────────────────────
# Monitors and heals the HaksterAI stack. Based on the original
# haksterai-server-health.sh draft, with the unsafe mechanics replaced:
#
#   original draft                        why it cannot run on this box
#   ------------------------------------- ------------------------------------
#   pgrep -f "node"                       matches pm2's god daemon, this
#                                         script, every Node app -> always
#                                         "running", so healing never fires
#   pkill -f "node"; nohup node           would kill EVERY Node process on
#                                         the box, then start a bare REPL
#   systemctl restart node|python3        no such unit -> silent no-op
#   find /var/log -name '*.log' -delete   destroys system logs on a loaded disk
#   node -e 'global.gc()'                 no-op: a fresh process, not the server
#   /var/log/haksterai-health.log         needs root; we run as ghost
#
# This version heals ONLY named PM2 apps, and only via `pm2 restart <name>`.
# No pattern kills, no deletes, no pm2 save/dump, nothing it does not own.
# Everything else is measured and reported, not "fixed".
#
# Usage:
#   scripts/haksterai-server-health.sh                   # loop forever
#   scripts/haksterai-server-health.sh --once            # single pass
#   scripts/haksterai-server-health.sh --once --dry-run  # report, never act
#   scripts/haksterai-server-health.sh --quiet
#
# Env:
#   CHECK_INTERVAL=60              seconds between passes
#   HEALTH_SERVICES="hakster"      pm2 app names to guard (first = critical)
#   HEALTH_PROBE_URL=http://127.0.0.1:3579/api/health
#   HEALTH_PROBE_HOST               optional host:port form (derived if unset)
#   HEALTH_FAIL_THRESHOLD=3        failed probes before a restart
#   HEALTH_MAX_RESTARTS_PER_HOUR=3 cap per app, then it stops healing
#   HEALTH_STATE_FILE              override the persisted counter file
#   HEALTH_DISK_PCT=90             warn threshold for /
#   HEALTH_MEM_PCT=90              warn threshold for used memory
#   HEALTH_AUTO_RESTART=1          0 = observe only, never restart
#   HEALTH_FLUSH_PM2_LOGS=0        1 = pm2 flush guarded apps when disk is over
#
# Exit: 0 healthy or healed, 1 unhealthy, 2 usage error
# ─────────────────────────────────────────────────────────────────────────────
set -uo pipefail

CHECK_INTERVAL="${CHECK_INTERVAL:-60}"
HEALTH_SERVICES="${HEALTH_SERVICES:-hakster}"
HEALTH_PROBE_URL="${HEALTH_PROBE_URL:-http://127.0.0.1:3579/api/health}"
HEALTH_FAIL_THRESHOLD="${HEALTH_FAIL_THRESHOLD:-3}"
HEALTH_MAX_RESTARTS_PER_HOUR="${HEALTH_MAX_RESTARTS_PER_HOUR:-3}"
HEALTH_DISK_PCT="${HEALTH_DISK_PCT:-90}"
HEALTH_MEM_PCT="${HEALTH_MEM_PCT:-90}"
HEALTH_AUTO_RESTART="${HEALTH_AUTO_RESTART:-1}"
HEALTH_FLUSH_PM2_LOGS="${HEALTH_FLUSH_PM2_LOGS:-0}"

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="$ROOT_DIR/logs"
LOG_FILE="$LOG_DIR/server-health.log"
LOCK_FILE="$LOG_DIR/.server-health.lock"
STATE_FILE="${HEALTH_STATE_FILE:-$LOG_DIR/.server-health.state}"   # counters persist across --once runs
LOG_MAX_BYTES=$((10 * 1024 * 1024))   # rotate our own log, nobody else's

ONCE=0
DRY_RUN=0
QUIET=0

for arg in "$@"; do
  case "$arg" in
    --once)    ONCE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --quiet|-q) QUIET=1 ;;
    -h|--help) sed -n '2,45p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $arg (try --help)" >&2; exit 2 ;;
  esac
done

mkdir -p "$LOG_DIR"

log() {
  local msg="$1"
  printf '%s | %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$msg" >>"$LOG_FILE"
  [ "$QUIET" -eq 1 ] || printf '%s | %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$msg"
}

rotate_own_log() {
  local size
  size=$(stat -c %s "$LOG_FILE" 2>/dev/null || echo 0)
  if [ "$size" -gt "$LOG_MAX_BYTES" ]; then
    mv -f "$LOG_FILE" "$LOG_FILE.1"
    : >"$LOG_FILE"
    log "rotated own log (was $((size / 1024 / 1024))MB, kept as .1)"
  fi
}

# ── single-instance guard ────────────────────────────────────────────────────
# Overlapping passes would double-count failures and double-restart.
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    echo "another health pass is already running ($LOCK_FILE)" >&2
    exit 0
  fi
fi

# ── probes ───────────────────────────────────────────────────────────────────
pm2_status() {  # $1 = app name; echoes online|launching|stopped|errored|missing
  command -v pm2 >/dev/null 2>&1 || { echo "pm2-absent"; return; }
  pm2 jlist 2>/dev/null | node -e '
    let raw = "";
    process.stdin.on("data", (c) => { raw += c; });
    process.stdin.on("end", () => {
      const wanted = process.argv[1];
      let list;
      try { list = JSON.parse(raw || "[]"); } catch { console.log("missing"); return; }
      if (!Array.isArray(list)) { console.log("missing"); return; }
      const app = list.find((p) => p && p.name === wanted);
      if (!app) { console.log("missing"); return; }
      console.log((app.pm2_env && app.pm2_env.status) || "unknown");
    });
  ' "$1"
}

http_probe() {  # echoes the HTTP status code, or 000
  curl -sS -o /dev/null --connect-timeout 3 --max-time 5 \
    -w '%{http_code}' "$HEALTH_PROBE_URL" 2>/dev/null || true
}

disk_pct() { df -P / | awk 'NR==2 {gsub("%","",$5); print $5}'; }

mem_pct() {
  free -m | awk '/^Mem:/ { if ($2 > 0) printf "%d", ($3 * 100) / $2; else print 0 }'
}

cgroup_fs() {  # echoes the cgroup filesystem magic name, or unknown
  stat -fc %T /sys/fs/cgroup 2>/dev/null || echo "unknown"
}

# ── healing ──────────────────────────────────────────────────────────────────
declare -A FAILS=()      # consecutive failed probes per app
declare -A RESTARTS=()   # restarts used in the current hour
declare -A WINDOW=()     # epoch when the current hour window opened

hour_bucket() {
  local app="$1" now
  now=$(date +%s)
  if [ -z "${WINDOW[$app]:-}" ] || [ $((now - WINDOW[$app])) -ge 3600 ]; then
    WINDOW[$app]="$now"
    RESTARTS[$app]=0
  fi
}

# Counters must survive process exit: cron runs this with --once every few
# minutes, so in-memory FAILS/RESTARTS would reset to zero on every pass and
# neither the fail threshold nor the hourly cap could ever be reached.
# Format: one line per app, "name|fails|restarts|window_epoch".
load_state() {
  [ -f "$STATE_FILE" ] || return 0
  local app f r w
  while IFS='|' read -r app f r w; do
    [ -n "${app:-}" ] || continue
    case "$app" in *[!A-Za-z0-9._-]*) continue ;; esac
    [[ "${f:-}" =~ ^[0-9]+$ ]] && FAILS[$app]="$f"
    [[ "${r:-}" =~ ^[0-9]+$ ]] && RESTARTS[$app]="$r"
    [[ "${w:-}" =~ ^[0-9]+$ ]] && WINDOW[$app]="$w"
  done <"$STATE_FILE"
  return 0
}

save_state() {
  local app f r w tmp now cutoff
  tmp="$STATE_FILE.tmp.$$"
  now=$(date +%s 2>/dev/null || echo 0)
  cutoff=$(( now - 7200 ))   # an unwatched app's counters are stale after 2h
  : >"$tmp" || return 1
  for app in $HEALTH_SERVICES; do
    printf '%s|%s|%s|%s\n' "$app" "${FAILS[$app]:-0}" "${RESTARTS[$app]:-0}" "${WINDOW[$app]:-0}" >>"$tmp"
  done
  # Keep counters for apps this run did not watch (ad-hoc run, narrower
  # HEALTH_SERVICES). Without this, one manual run would silently reset another
  # app's restart cap and re-arm up to 12 restarts/hour on a crash loop.
  if [ -f "$STATE_FILE" ]; then
    while IFS='|' read -r app f r w; do
      [ -n "${app:-}" ] || continue
      case "$app" in *[!A-Za-z0-9._-]*) continue ;; esac
      case " $HEALTH_SERVICES " in *" $app "*) continue ;; esac
      case "${f:-0}${r:-0}${w:-0}" in *[!0-9]*) continue ;; esac
      # nothing to preserve, or the hour window already expired
      [ $(( ${f:-0} + ${r:-0} )) -gt 0 ] || continue
      if [ "${w:-0}" -ne 0 ] && [ "${w:-0}" -lt "$cutoff" ]; then continue; fi
      printf '%s|%s|%s|%s\n' "$app" "${f:-0}" "${r:-0}" "${w:-0}" >>"$tmp"
    done <"$STATE_FILE"
  fi
  chmod 600 "$tmp" 2>/dev/null || true
  mv -f "$tmp" "$STATE_FILE" 2>/dev/null || return 1
  return 0
}

restart_app() {  # $1 = app, $2 = reason
  local app="$1" reason="$2"
  hour_bucket "$app"

  if [ "$HEALTH_AUTO_RESTART" -ne 1 ]; then
    log "OBSERVE  $app: $reason (HEALTH_AUTO_RESTART=0, not restarting)"
    return 1
  fi
  if [ "$DRY_RUN" -eq 1 ]; then
    log "DRY-RUN  $app: would restart ($reason)"
    return 1
  fi
  if [ "${RESTARTS[$app]:-0}" -ge "$HEALTH_MAX_RESTARTS_PER_HOUR" ]; then
    log "CRITICAL $app: $reason, but already restarted ${RESTARTS[$app]}x this hour — holding for a human"
    return 1
  fi

  RESTARTS[$app]=$(( ${RESTARTS[$app]:-0} + 1 ))
  log "RESTART  $app: $reason (attempt ${RESTARTS[$app]}/$HEALTH_MAX_RESTARTS_PER_HOUR this hour)"
  pm2 restart "$app" --update-env >/dev/null 2>&1

  # give it a moment, then re-check once
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    sleep 1
    [ "$(pm2_status "$app")" = "online" ] && { log "OK       $app: back online"; return 0; }
  done
  log "CRITICAL $app: still not online 10s after restart"
  return 1
}

# ── one pass ─────────────────────────────────────────────────────────────────
pass() {
  local unhealthy=0 app status code

  log "--- pass ---"

  for app in $HEALTH_SERVICES; do
    status=$(pm2_status "$app")
    case "$status" in
      pm2-absent)
        log "CRITICAL pm2 not found in PATH — cannot check $app"
        unhealthy=1
        ;;
      missing)
        log "CRITICAL $app: no such pm2 process"
        unhealthy=1
        ;;
      online|launching)
        if [ "$app" = "${HEALTH_SERVICES%% *}" ]; then
          code=$(http_probe)
          case "$code" in
            2*|3*)
              FAILS[$app]=0
              log "OK       $app: $status, probe $code"
              ;;
            *)
              FAILS[$app]=$(( ${FAILS[$app]:-0} + 1 ))
              log "FAIL     $app: $status but probe returned $code (${FAILS[$app]}/$HEALTH_FAIL_THRESHOLD)"
              if [ "${FAILS[$app]}" -ge "$HEALTH_FAIL_THRESHOLD" ]; then
                FAILS[$app]=0
                restart_app "$app" "probe failed $HEALTH_FAIL_THRESHOLD times ($code)" || unhealthy=1
              else
                unhealthy=1
              fi
              ;;
          esac
        else
          FAILS[$app]=0
          log "OK       $app: $status"
        fi
        ;;
      *)
        log "FAIL     $app: pm2 status '$status'"
        restart_app "$app" "pm2 status $status" || unhealthy=1
        ;;
    esac
  done

  # Disk: report always, clean up ONLY our own log, never /var/log.
  local disk
  disk=$(disk_pct)
  if [ "${disk:-0}" -ge "$HEALTH_DISK_PCT" ]; then
    unhealthy=1
    log "WARN     disk / at ${disk}% (threshold ${HEALTH_DISK_PCT}%) — largest pm2 logs:"
    du -sh "$HOME/.pm2/logs" 2>/dev/null | while read -r line; do log "         $line"; done
    if [ "$HEALTH_FLUSH_PM2_LOGS" -eq 1 ] && [ "$DRY_RUN" -eq 0 ]; then
      for app in $HEALTH_SERVICES; do
        pm2 flush "$app" >/dev/null 2>&1 && log "FLUSH    $app logs (HEALTH_FLUSH_PM2_LOGS=1)"
      done
    else
      log "         not flushing: HEALTH_FLUSH_PM2_LOGS=$HEALTH_FLUSH_PM2_LOGS (opt-in)"
    fi
  else
    log "OK       disk / at ${disk}%"
  fi

  # Memory: report only. A restart loop is what pm2's max_memory_restart is for.
  local mem
  mem=$(mem_pct)
  if [ "${mem:-0}" -ge "$HEALTH_MEM_PCT" ]; then
    unhealthy=1
    log "WARN     memory at ${mem}% — top RSS:"
    ps -eo rss=,comm= --sort=-rss | head -5 | while read -r kb cmd; do
      log "         $((kb / 1024))MB $cmd"
    done
  else
    log "OK       memory at ${mem}%"
  fi

  # Cgroup: report only. cgroup2fs means the unified hierarchy is mounted, so
  # pm2/node memory ceilings are enforced by real cgroup v2 limits. A v1 or
  # unreadable mount is a host fact, not a reason to restart the app.
  local cgfs
  cgfs=$(cgroup_fs)
  if [ "$cgfs" = "cgroup2fs" ]; then
    log "OK       cgroup /sys/fs/cgroup is $cgfs"
  else
    log "WARN     cgroup /sys/fs/cgroup is '$cgfs' (expected cgroup2fs)"
  fi

  [ "$DRY_RUN" -eq 1 ] || save_state
  rotate_own_log
  return "$unhealthy"
}

load_state
log "=== haksterai-server-health.sh starting (interval ${CHECK_INTERVAL}s, services: $HEALTH_SERVICES, probe $HEALTH_PROBE_URL) ==="
[ "$DRY_RUN" -eq 1 ] && log "DRY-RUN: nothing will be restarted, flushed or changed"

if [ "$ONCE" -eq 1 ]; then
  pass
  rc=$?
  log "=== single pass done, exit $rc ==="
  exit "$rc"
fi

# loop mode: keep going even when a pass reports unhealthy
trap 'log "=== stopped by signal ==="; exit 0' INT TERM
while true; do
  pass || true
  sleep "$CHECK_INTERVAL"
done
