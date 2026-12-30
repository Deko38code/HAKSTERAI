#!/usr/bin/env bash
# hakster farm — orchestrator (one process per instance).
#
# Layout (root overridable, defaults to a userspace path because /srv needs root):
#
#   $HAKSTER_FARM_ROOT/
#     instances/<name>/meta.json     instance record (name, port, app, pidfile, log)
#     instances/<name>/run.sh        self-contained launcher for that instance
#     instances/<name>/pid           pid of the running instance
#     instances/port.<n>             port reservation marker (contains owner name)
#     logs/<name>.log                stdout+stderr of the instance
#     run/<name>.seen                idle-tracking stamp (mtime = last activity)
#
# Safety contract — this script never signals a process it did not start:
# before any TERM/KILL it checks /proc/<pid>/cmdline still contains this farm's
# app.js. A recycled pid, a foreign process, or a missing cmdline means "not
# ours" and the instance is reported stale instead of touched.
#
# Commands:
#   farm.sh init
#   farm.sh start <name> [port]
#   farm.sh stop <name>
#   farm.sh restart <name>
#   farm.sh status [<name>]
#   farm.sh list
#   farm.sh logs <name> [lines]
#   farm.sh touch <name>          mark instance active (resets idle timer)
#   farm.sh reap [ttl_seconds]    stop instances idle longer than ttl
#   farm.sh prune                 clear dead pid files + orphaned port markers

set -uo pipefail

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
APP=${HAKSTER_FARM_APP:-$SCRIPT_DIR/app.js}
ROOT=${HAKSTER_FARM_ROOT:-/home/ghost/hakster-farm}
NODE_BIN=${NODE_BIN:-$(command -v node || true)}
BASE_PORT=${HAKSTER_PORT_BASE:-8700}
PORT_SPAN=${HAKSTER_PORT_SPAN:-100}
IDLE_TTL=${HAKSTER_IDLE_TTL:-1800}
START_TIMEOUT=${HAKSTER_START_TIMEOUT:-10}

log() { printf '%s farm: %s\n' "$(date -u +%FT%TZ)" "$*"; }
err() { printf '%s farm: ERROR: %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }
die() { err "$*"; exit 1; }

# ---- paths -----------------------------------------------------------------

instance_dir() { printf '%s/instances/%s' "$ROOT" "$1"; }

require_name() {
  case ${1:-} in
    '' ) die "instance name required" ;;
    *[!A-Za-z0-9_-]* ) die "instance name may only contain A-Za-z0-9_- (got '$1')" ;;
  esac
  [ "${#1}" -le 48 ] || die "instance name too long (max 48)"
}

port_in_use() {
  local p=$1
  (exec 3<>"/dev/tcp/127.0.0.1/$p") 2>/dev/null || return 1
  exec 3<&- 3>&- 2>/dev/null
  return 0
}

health_ok() {
  local p=$1
  command -v curl >/dev/null 2>&1 || return 1
  curl -fsS --connect-timeout 1 --max-time 2 "http://127.0.0.1:$p/healthz" >/dev/null 2>&1
}

# ---- liveness (never trust a pid without checking it is ours) --------------

pid_of() { cat "$(instance_dir "$1")/pid" 2>/dev/null | tr -dc '0-9'; }

is_ours() {
  local pid=$1 cmd
  [ -n "$pid" ] && [ -r "/proc/$pid/cmdline" ] || return 1
  # No pipeline here on purpose: `... | grep -q` under `set -o pipefail` returns
  # 141 (SIGPIPE) even on a match, which silently breaks every liveness test.
  cmd=$(tr '\0' ' ' <"/proc/$pid/cmdline" 2>/dev/null) || return 1
  case $cmd in
    *"$APP"*) return 0 ;;
    *) return 1 ;;
  esac
}

is_running() {
  local name=$1 pid
  pid=$(pid_of "$name")
  [ -n "$pid" ] || return 1
  is_ours "$pid" || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  return 0
}

# ---- ports -----------------------------------------------------------------

prune_markers() {
  [ -d "$ROOT/instances" ] || return 0
  local m p owner
  for m in "$ROOT"/instances/port.*; do
    [ -e "$m" ] || continue
    p=${m##*.}
    owner=$(head -n1 "$m" 2>/dev/null | tr -dc 'A-Za-z0-9_-')
    # A marker is only reclaimed when its owner instance no longer exists on
    # disk. A stopped or crashed instance keeps its reservation so it comes
    # back on the same port instead of racing a neighbour for a new one.
    if [ -z "$owner" ] || [ ! -d "$(instance_dir "$owner")" ]; then
      rm -f "$m"
    fi
  done
  return 0
}

reserve_port() {
  local name=$1 p marker
  for ((p = BASE_PORT; p < BASE_PORT + PORT_SPAN; p++)); do
    marker="$ROOT/instances/port.$p"
    # atomic claim: noclobber means only one racer wins the marker
    if (set -o noclobber; printf '%s\n' "$name" >"$marker") 2>/dev/null; then
      if port_in_use "$p"; then rm -f "$marker"; continue; fi
      printf '%s' "$p"
      return 0
    fi
  done
  return 1
}

release_port() {
  local name=$1 p
  p=$(cat "$(instance_dir "$name")/port" 2>/dev/null | tr -dc '0-9')
  [ -n "$p" ] && rm -f "$ROOT/instances/port.$p"
  rm -f "$(instance_dir "$name")/port"
  return 0
}

# ---- lifecycle -------------------------------------------------------------

cmd_init() {
  mkdir -p "$ROOT/instances" "$ROOT/logs" "$ROOT/run" || die "cannot create $ROOT"
  [ -f "$APP" ] || die "instance app not found at $APP"
  [ -n "$NODE_BIN" ] || die "node not found on PATH (set NODE_BIN)"
  log "root=$ROOT app=$APP node=$NODE_BIN ports=$BASE_PORT..$((BASE_PORT + PORT_SPAN - 1))"
}

wait_ready() {
  local name=$1 port=$2 i pid
  pid=$(pid_of "$name")
  for ((i = 0; i < START_TIMEOUT * 5; i++)); do
    # A passing /healthz is the only proof of life. The pid alone is ambiguous
    # for a few milliseconds while the launcher execs into node.
    health_ok "$port" && return 0
    if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then return 1; fi
    sleep 0.2
  done
  return 1
}

cmd_start() {
  local name=${1:-} port=${2:-}
  require_name "$name"
  [ -n "$NODE_BIN" ] || die "node not found on PATH (set NODE_BIN)"
  [ -f "$APP" ] || die "instance app not found at $APP"

  if is_running "$name"; then
    log "$name already running pid=$(pid_of "$name") port=$(cat "$(instance_dir "$name")/port" 2>/dev/null)"
    return 0
  fi

  mkdir -p "$ROOT/instances" "$ROOT/logs" "$ROOT/run"
  local d; d=$(instance_dir "$name")
  mkdir -p "$d"
  prune_markers

  # Reuse this instance's previous port when it is free, else reserve a new one.
  if [ -z "$port" ] && [ -f "$d/port" ]; then
    port=$(tr -dc '0-9' <"$d/port")
    if port_in_use "$port"; then
      port=""
    else
      printf '%s\n' "$name" >"$ROOT/instances/port.$port"
    fi
  fi
  if [ -z "$port" ]; then
    port=$(reserve_port "$name") || die "no free port in $BASE_PORT..$((BASE_PORT + PORT_SPAN - 1))"
  fi
  if port_in_use "$port"; then
    die "port $port is already in use by another process"
  fi

  printf '%s\n' "$port" >"$d/port"
  printf '%s\n' "$name" >"$ROOT/instances/port.$port"

  cat >"$d/run.sh" <<EOF
#!/usr/bin/env bash
# generated by farm.sh — instance $name
set -euo pipefail
export INSTANCE_NAME='$name'
export PORT='$port'
export FARM_ROOT='$ROOT'
exec '$NODE_BIN' '$APP'
EOF
  chmod 0755 "$d/run.sh"

  printf '{"name":"%s","port":%s,"app":"%s","node":"%s","created":"%s","pidfile":"%s","log":"%s"}\n' \
    "$name" "$port" "$APP" "$NODE_BIN" "$(date -u +%FT%TZ)" "$d/pid" "$ROOT/logs/$name.log" >"$d/meta.json"

  : >"$ROOT/logs/$name.log"
  nohup setsid "$d/run.sh" >>"$ROOT/logs/$name.log" 2>&1 &
  local pid=$!
  printf '%s\n' "$pid" >"$d/pid"
  date +%s >"$ROOT/run/$name.seen"

  if wait_ready "$name" "$port"; then
    log "started $name port=$port pid=$pid"
    return 0
  fi
  err "$name did not become healthy on port $port within ${START_TIMEOUT}s — last log lines:"
  tail -n 15 "$ROOT/logs/$name.log" >&2 2>/dev/null
  # A failed start must not sit on a port reservation.
  : >"$d/pid"
  release_port "$name"
  return 1
}

cmd_stop() {
  local name=${1:-} pid i d
  require_name "$name"
  d=$(instance_dir "$name")
  [ -d "$d" ] || die "no such instance: $name"
  pid=$(pid_of "$name")
  if ! is_ours "$pid"; then
    log "$name not running (stale pid ${pid:-none} ignored)"
    : >"$d/pid"
    return 0
  fi
  log "stopping $name pid=$pid"
  kill -TERM "$pid" 2>/dev/null
  for i in {1..50}; do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.1
  done
  if kill -0 "$pid" 2>/dev/null; then
    log "$name ignored TERM — sending KILL to pid=$pid"
    kill -KILL "$pid" 2>/dev/null
    sleep 0.2
  fi
  : >"$d/pid"
  log "stopped $name"
  return 0
}

cmd_restart() {
  local name=${1:-}
  require_name "$name"
  if is_running "$name"; then cmd_stop "$name"; fi
  cmd_start "$name"
}

# ---- observation -----------------------------------------------------------

cmd_status() {
  local only=${1:-} d name pid port up health seen
  local now; now=$(date +%s)
  printf '%-16s %-6s %-8s %-9s %-8s %s\n' NAME PORT PID STATUS UPTIME IDLE
  if [ ! -d "$ROOT/instances" ]; then log "no instances yet (run: farm.sh init)"; return 0; fi
  for d in "$ROOT"/instances/*/; do
    [ -d "$d" ] || continue
    name=$(basename "$d")
    [ -n "$only" ] && [ "$only" != "$name" ] && continue
    [ -f "$d/meta.json" ] || continue
    port=$(tr -dc '0-9' <"$d/port" 2>/dev/null)
    pid=$(pid_of "$name")
    health="down"
    up="-"
    if is_running "$name"; then
      health_ok "$port" && health="ok" || health="unhealthy"
      up="$(ps -o etimes= -p "$pid" 2>/dev/null | tr -d ' ')s"
    fi
    seen=$(cat "$ROOT/run/$name.seen" 2>/dev/null | tr -dc '0-9')
    if [ -n "$seen" ]; then seen="$((now - seen))s"; else seen="-"; fi
    printf '%-16s %-6s %-8s %-9s %-8s %s\n' "$name" "${port:--}" "${pid:--}" "$health" "$up" "$seen"
  done
  return 0
}

cmd_logs() {
  local name=${1:-} lines=${2:-40}
  require_name "$name"
  local f="$ROOT/logs/$name.log"
  [ -f "$f" ] || die "no log for instance: $name"
  tail -n "$lines" "$f"
}

cmd_touch() {
  local name=${1:-}
  require_name "$name"
  mkdir -p "$ROOT/run"
  date +%s >"$ROOT/run/$name.seen"
  log "touched $name"
}

cmd_reap() {
  local ttl=${1:-$IDLE_TTL} d name seen now
  now=$(date +%s)
  if [ ! -d "$ROOT/instances" ]; then return 0; fi
  for d in "$ROOT"/instances/*/; do
    [ -d "$d" ] || continue
    name=$(basename "$d")
    is_running "$name" || continue
    seen=$(cat "$ROOT/run/$name.seen" 2>/dev/null | tr -dc '0-9')
    if [ -z "$seen" ]; then
      log "$name running with no seen stamp — treating as idle, touching it instead of stopping"
      date +%s >"$ROOT/run/$name.seen"
      continue
    fi
    if [ "$((now - seen))" -ge "$ttl" ]; then
      # Port reservation is deliberately kept: a reaped instance comes back on
      # the same port instead of drifting to a new one every idle cycle.
      log "$name idle $((now - seen))s >= ${ttl}s — stopping"
      cmd_stop "$name"
    fi
  done
  return 0
}

cmd_prune() {
  local d name pid
  if [ -d "$ROOT/instances" ]; then
    for d in "$ROOT"/instances/*/; do
      [ -d "$d" ] || continue
      name=$(basename "$d")
      pid=$(pid_of "$name")
      if [ -n "$pid" ] && ! is_ours "$pid"; then
        log "prune: $name stale pid $pid cleared"
        : >"$d/pid"
      fi
    done
  fi
  prune_markers
  log "prune done"
}

# ---- dispatch --------------------------------------------------------------

usage() {
  sed -n '2,40p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

case ${1:-} in
  init) cmd_init ;;
  start) shift; cmd_start "$@" ;;
  stop) shift; cmd_stop "$@" ;;
  restart) shift; cmd_restart "$@" ;;
  status) shift; cmd_status "$@" ;;
  list) shift; cmd_status ;;
  logs) shift; cmd_logs "$@" ;;
  touch) shift; cmd_touch "$@" ;;
  reap) shift; cmd_reap "$@" ;;
  prune) cmd_prune ;;
  '' | -h | --help | help) usage ;;
  *) err "unknown command: $1"; usage >&2; exit 2 ;;
esac
