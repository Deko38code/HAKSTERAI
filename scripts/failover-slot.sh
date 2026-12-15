#!/bin/sh
# failover-slot.sh — the standby box's half of the blue-green swap.
#
# Owner, 2026-11-25: "no user gets errors we need both online at all times".
# A box runs its app in two slots (A and B) on two ports. Only the slot the
# router calls active takes traffic. This helper never decides anything about
# which slot should be live — the sync on the primary owns that — it only
# performs one step at a time and says truthfully what happened.
#
#   failover-slot.sh active                  active slot's port, from the router (empty if unknown)
#   failover-slot.sh port-up <port>          200 | down
#   failover-slot.sh install <dir> <sha256>  verify hakster.db.new, keep .prev, swap in
#   failover-slot.sh start <dir> <port>      boot the slot; refuses if the port is taken
#                                           or if that slot is already booting
#   failover-slot.sh abort <dir> [port]      stop a boot that never answered (ours only)
#   failover-slot.sh stop <port>             stop whatever listens on that port
#   failover-slot.sh switch <port>           point the router at this slot (loopback only)
#
# Nothing is deleted except this helper's own failed download (hakster.db.new
# on a checksum mismatch), and the previous database is always kept as
# hakster.db.prev (CLAUDE.md §2.1, §4).
set -eu

# The standby's own router. Overridable so a rehearsal can drive a test router
# without touching the production one.
ROUTER="${FAILOVER_ROUTER:-http://127.0.0.1:3579}"

say() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

pid_on_port() {
  ss -ltnp 2>/dev/null | grep ":$1 " | sed -n 's/.*pid=\([0-9]*\).*/\1/p' | head -n 1
}

# Any live process already running out of a slot's server directory — including one
# that has booted but has not yet bound its port. `pid_on_port` is blind for the first
# minute of a boot, which is exactly when a second `start` used to slip in: on
# 2026-12-15 slot B ended up with two node writers because the 40 s wait expired while
# the first was still loading, and the retry found the port free. Read-only.
slot_procs() {
  # /proc/<pid>/cwd resolves symlinks, and a slot directory may BE a symlink (the
  # Lenovo's slot A is `haksterAi-standby-a -> haksterAi-failover-…`, measured
  # 2026-12-15). Compare against the resolved path or the guard silently misses
  # that slot and a second writer slips in.
  want=$(readlink -f "$1/server" 2>/dev/null || printf '%s' "$1/server")
  for p in /proc/[0-9]*; do
    pid=${p#/proc/}
    [ "$pid" = "$$" ] && continue
    c=$(readlink "$p/cwd" 2>/dev/null) || continue
    [ "$c" = "$want" ] || continue
    st=$(awk '{print $3}' "$p/stat" 2>/dev/null) || continue
    case "$st" in Z|X) continue ;; esac
    printf '%s ' "$pid"
  done
}

case "${1:-}" in
  active)
    # Read-only: the router owns the answer. No router, no answer, no guessing.
    url=$(curl -s -m 4 "$ROUTER/router/status" 2>/dev/null |
          sed -n 's/.*"activePeerUrl": *"http:\/\/[^:]*:\([0-9]*\)".*/\1/p')
    printf '%s\n' "$url"
    ;;

  port-up)
    port="$2"
    if curl -s -m 3 -o /dev/null -w '' "http://127.0.0.1:$port/api/version" 2>/dev/null; then
      echo 200
    else
      echo down
    fi
    ;;

  install)
    dir="$2"; want="$3"
    cd "$dir/data" || { say "install: no $dir/data"; exit 1; }
    [ -f hakster.db.new ] || { say "install: nothing to install"; exit 1; }
    got=$(sha256sum hakster.db.new | cut -d' ' -f1)
    if [ "$got" != "$want" ]; then
      say "install: checksum mismatch (got ${got%%????????????????????????????????????????}) - keeping the old copy"
      rm -f hakster.db.new
      exit 1
    fi
    # A checksum only proves the copy arrived intact - not that the database it
    # came from is healthy. On 2026-11-26 a corrupt source was installed into both
    # slots because this check did not exist. Anything that does not read back
    # clean is refused here and the previous copy is kept (§41, §13).
    if command -v python3 >/dev/null 2>&1; then
      if ! python3 -I -c "
import sqlite3,sys
try:
    c=sqlite3.connect('file:hakster.db.new?mode=ro',uri=True)
    r=c.execute('PRAGMA integrity_check').fetchone()[0]
    c.execute('select count(*) from sqlite_master').fetchone()
    c.close()
except Exception as e:
    sys.stderr.write(str(e)); sys.exit(1)
if r!='ok':
    sys.stderr.write(r[:200]); sys.exit(1)
"; then
        say "install: snapshot is not a healthy database - keeping the old copy"
        rm -f hakster.db.new
        exit 1
      fi
    elif command -v sqlite3 >/dev/null 2>&1; then
      if [ "$(sqlite3 hakster.db.new 'PRAGMA integrity_check' 2>&1 | head -1)" != "ok" ]; then
        say "install: snapshot is not a healthy database - keeping the old copy"
        rm -f hakster.db.new
        exit 1
      fi
    else
      say "install: WARNING no python3/sqlite3 here to verify the snapshot - installing unverified"
    fi
    # The outgoing database is folded into a single file before it is kept as
    # .prev, and its -wal/-shm are then removed, so the incoming file can never be
    # opened through the previous database's wal-index. That stale-index swap is
    # what reported "malformed database schema" on 2026-11-26, and replaying an old
    # WAL into a fresh image is the same class of damage that hit the primary. A
    # slot that is still running refuses the swap instead (§41, §4, §13, §45).
    if [ -f hakster.db ]; then
      # A slot that is still running holds its own database open: swapping the file
      # under it leaves it writing to an inode nothing serves, and deleting its WAL
      # is what corrupted the primary on 2026-11-26. Refuse instead (§41, §45).
      open_now=$(ls -l /proc/[0-9]*/fd/* 2>/dev/null | grep -c -- "$PWD/hakster.db\$" || true)
      if [ "${open_now:-0}" -gt 0 ]; then
        say "install: the slot's database is open by a running process - refusing to swap it"
        rm -f hakster.db.new hakster.db.new-shm hakster.db.new-wal
        exit 1
      fi
      if command -v python3 >/dev/null 2>&1; then
        python3 -I -c "
import sqlite3
c=sqlite3.connect('file:hakster.db',uri=True)
c.execute('PRAGMA wal_checkpoint(TRUNCATE)')
c.close()
" >/dev/null 2>&1 || true
      fi
      cp -p hakster.db hakster.db.prev
    fi
    rm -f hakster.db.new-shm hakster.db.new-wal hakster.db-shm hakster.db-wal
    mv hakster.db.new hakster.db
    chmod 600 hakster.db
    say "install: installed ${got%%????????????????????????????????????????}"
    ;;

  start)
    dir="$2"; port="$3"
    if [ -n "$(pid_on_port "$port")" ]; then
      say "start: port $port already in use - not starting a second writer"
      exit 1
    fi
    booting=$(slot_procs "$dir")
    if [ -n "$booting" ]; then
      say "start: this slot is already booting (pid $booting) - not starting a second writer"
      exit 1
    fi
    [ -d "$dir/server" ] || { say "start: no $dir/server"; exit 1; }
    # Cluster config is box-local and never synced (failover-sync.sh copies
    # cli/server/dist/scripts/public/installers only) - seed a fresh slot so the
    # admin Codex cluster panel keeps working across a blue-green switch.
    # Best-effort: a missing canonical must never keep a slot from booting.
    if [ ! -f "$dir/.hakster/codex-cluster.json" ] && [ -f "$HOME/.hakster/standby-codex-cluster.json" ]; then
      if mkdir -p "$dir/.hakster" 2>/dev/null &&
         cp "$HOME/.hakster/standby-codex-cluster.json" "$dir/.hakster/codex-cluster.json" 2>/dev/null &&
         chmod 600 "$dir/.hakster/codex-cluster.json" 2>/dev/null; then
        say "start: seeded cluster config into $dir"
      else
        say "warning: could not seed cluster config into $dir (slot still starts)"
      fi
    fi
    cd "$dir/server" || exit 1
    setsid env PORT="$port" node src/index.js </dev/null >> "$dir/failover.log" 2>&1 &
    # Record what we launched so a boot that never answers can be stopped by `abort`
    # instead of being left behind holding the slot's database open (§64.3).
    printf '%s\n' "$!" > "$dir/failover.pid" 2>/dev/null || true
    say "start: slot $dir booting on $port"
    ;;

  abort)
    # Stop a slot that this helper started and that never answered. Only the pid
    # recorded by `start` is touched, only while it still runs out of that slot, and
    # never while it holds the port — then it is a real slot, not a failed boot.
    # Leaving it behind is what made the next install refuse the database and the next
    # start add a second writer (2026-12-15); §64.3, a launch of ours that never served
    # is ours to stop, and every pid/duration is reported.
    dir="$2"; port="$3"
    [ -f "$dir/failover.pid" ] || { say "abort: nothing recorded for $dir"; exit 0; }
    pid=$(cat "$dir/failover.pid" 2>/dev/null || true)
    if [ -z "$pid" ]; then
      rm -f "$dir/failover.pid"
      say "abort: empty record - nothing to stop"
      exit 0
    fi
    want=$(readlink -f "$dir/server" 2>/dev/null || printf '%s' "$dir/server")
    c=$(readlink "/proc/$pid/cwd" 2>/dev/null || true)
    if [ "$c" != "$want" ]; then
      rm -f "$dir/failover.pid"
      say "abort: pid $pid no longer runs out of $dir - leaving it alone"
      exit 0
    fi
    if [ -n "$port" ] && [ "$(pid_on_port "$port")" = "$pid" ]; then
      rm -f "$dir/failover.pid"
      say "abort: pid $pid holds $port - it is a real slot, leaving it running"
      exit 0
    fi
    kill "$pid" 2>/dev/null || true
    n=0
    while [ "$n" -lt 40 ] && kill -0 "$pid" 2>/dev/null; do
      sleep 0.25; n=$((n + 1))
    done
    if kill -0 "$pid" 2>/dev/null; then
      say "abort: pid $pid still alive after 10 s - reported, not forced (§0)"
      exit 1
    fi
    rm -f "$dir/failover.pid"
    say "abort: stopped the failed boot (pid $pid)"
    ;;

  stop)
    port="$2"
    pid=$(pid_on_port "$port")
    if [ -z "$pid" ]; then
      say "stop: nothing on $port"
      exit 0
    fi
    kill "$pid"
    n=0
    while [ "$n" -lt 40 ] && [ -n "$(pid_on_port "$port")" ]; do
      sleep 0.25; n=$((n + 1))
    done
    if [ -n "$(pid_on_port "$port")" ]; then
      say "stop: pid $pid still holding $port after 10 s"
      exit 1
    fi
    for f in "$HOME"/haksterAi-standby-*/failover.pid; do
      [ -f "$f" ] || continue
      [ "$(cat "$f" 2>/dev/null)" = "$pid" ] && rm -f "$f"
    done
    say "stop: $port released"
    ;;

  switch)
    port="$2"
    # Loopback on the standby's own router: the sync never crosses the LAN to
    # change routing, so the control surface is not exposed.
    out=$(curl -s -m 5 -X POST -H 'content-type: application/json' \
      -d "{\"url\":\"http://127.0.0.1:$port\"}" "$ROUTER/router/peer" 2>/dev/null || true)
    case "$out" in
      *'"activePeerUrl"'*) say "switch: router now serves $port" ;;
      *) say "switch: refused -> ${out:-no answer}"; exit 1 ;;
    esac
    ;;

  *)
    echo "usage: $0 active|port-up <port>|install <dir> <sha256>|start <dir> <port>|abort <dir> [port]|stop <port>|switch <port>" >&2
    exit 2
    ;;
esac
