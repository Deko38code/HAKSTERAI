#!/usr/bin/env bash
# ── All copies in sync ───────────────────────────────────────────────────────
# READ-ONLY drift check across every copy pair we run. Owner, 2026-12-21:
# "always keep all copies in sync".
#
# Copy pairs measured here
#   1. CineVault served set      Dell source  ↔ Lenovo origin (flixchill.link)
#   2. CineVault git             HEAD         ↔ origin/main
#   3. HaksterAI git             HEAD         ↔ origin/main
#   4. HaksterAI served code     primary HEAD ↔ standby door (/api/version)
#   5. Memory banks              primary      ↔ standby (content-keyed, §53)
#   6. Master rulebooks          §N text identical across CLAUDE.md / AGENTS.md / haksterAi/AGENTS.md
#   7. Standby user state        no standby table holds rows the primary lacks (§41.5)
#
# This script NEVER changes, restarts, starts or stops anything. It measures and
# reports OK / DRIFT per item and exits 1 if anything drifted.
#
# Usage:  scripts/all-copies-sync-check.sh [--quiet]
# Exit:   0 all OK, 1 drift, 2 usage error
# ─────────────────────────────────────────────────────────────────────────────
set -u

QUIET=0
case "${1:-}" in
  --quiet|-q) QUIET=1 ;;
  "") ;;
  *) echo "usage: $0 [--quiet]" >&2; exit 2 ;;
esac

CV_DELL="${CV_DELL:-/home/ghost/cine-vault-live}"
CV_LENOVO_DIR="${CV_LENOVO_DIR:-/home/ghost/cine-vault-live-20261129}"
STANDBY_SSH="${STANDBY_SSH:-mint}"
STANDBY_URL="${STANDBY_URL:-http://10.0.0.210:3581}"
HAKSTER_REPO="${HAKSTER_REPO:-/home/ghost/haksterAi}"
RULEBOOKS="${RULEBOOKS:-/home/ghost/CLAUDE.md /home/ghost/AGENTS.md /home/ghost/haksterAi/AGENTS.md}"
BANK_MEM_DIR="${BANK_MEM_DIR:-/home/ghost/.hakster/memories}"

# Served set: html, js/, css/, lib/ and the root manifest/icon files — never a
# backup, never a per-box file (.env, ecosystem.config.js, .gitignore).
SERVED_RE='\./(index\.html|sw\.js|manifest[^/]*|favicon[^/]*|icon[^/]*|robots\.txt|js/[^/]+|css/[^/]+|lib/[^/]+|img/[^/]+|images/[^/]+|fonts/[^/]+|assets/[^/]+)$'
# Tables a person's work lands in — the evidence the standby holds nothing.
USER_TABLES="users subscriptions memories sessions messages"

say() { [ "$QUIET" = 1 ] || printf '%s\n' "$*"; }
ok()   { printf '  ✓ %-22s %s\n' "$1" "$2"; }
drift(){ printf '  ✗ %-22s %s\n' "$1" "$2"; DRIFTS=$((DRIFTS + 1)); }

DRIFTS=0
TMP=$(mktemp -d "${TMPDIR:-/tmp}/copies-sync.XXXXXX") || exit 2
trap 'rm -rf "$TMP"' EXIT INT TERM

# ── 1. CineVault served set: Dell ↔ Lenovo ──────────────────────────────────
served_manifest() {  # $1 = dir, $2 = outfile
  ( cd "$1" 2>/dev/null && find . -maxdepth 2 -type f 2>/dev/null \
      | grep -E "$SERVED_RE" | grep -v '\.bak' | sort \
      | xargs -r sha256sum 2>/dev/null ) | awk '{print $1"  "$2}' | sort -k2 > "$2"
}
say "1. CineVault served set (Dell ↔ Lenovo origin)"
if [ -d "$CV_DELL" ]; then
  served_manifest "$CV_DELL" "$TMP/served-dell"
  if ssh -o BatchMode=yes -o ConnectTimeout=8 "$STANDBY_SSH" \
       "cd '$CV_LENOVO_DIR' 2>/dev/null && find . -maxdepth 2 -type f 2>/dev/null | grep -E '$SERVED_RE' | grep -v '\.bak' | sort | xargs -r sha256sum 2>/dev/null" \
       > "$TMP/served-len" 2>/dev/null; then
    awk '{print $1"  "$2}' "$TMP/served-len" | sort -k2 > "$TMP/served-len-n"
    n_d=$(wc -l < "$TMP/served-dell"); n_l=$(wc -l < "$TMP/served-len-n")
    if [ "$n_d" -gt 0 ] && [ "$n_d" = "$n_l" ] && diff -q "$TMP/served-dell" "$TMP/served-len-n" >/dev/null 2>&1; then
      ok "cinevault-served" "$n_d/$n_l files identical"
    else
      drift "cinevault-served" "dell=$n_d lenovo=$n_l — $(diff "$TMP/served-dell" "$TMP/served-len-n" 2>/dev/null | grep -c '^[<>]') differing line(s)"
    fi
  else
    drift "cinevault-served" "Lenovo unreadable at $STANDBY_SSH"
  fi
else
  say "  – cinevault-served  skipped (no $CV_DELL on this box)"
fi

# ── 2 + 3. git HEAD ↔ origin/main ───────────────────────────────────────────
git_parity() {  # $1 = repo, $2 = label
  local head origin
  head=$(git -C "$1" rev-parse HEAD 2>/dev/null || echo none)
  origin=$(git -C "$1" rev-parse origin/main 2>/dev/null || git -C "$1" rev-parse origin/master 2>/dev/null || echo none)
  if [ "$head" = none ]; then drift "$2" "not a git repo"; return; fi
  if [ "$origin" = none ]; then
    say "  – $2  local-only (no origin upstream) — $(git -C "$1" rev-parse --short HEAD)"
  elif [ "$head" = "$origin" ]; then
    ok "$2" "LEVEL at $(git -C "$1" rev-parse --short HEAD)"
  else
    drift "$2" "HEAD $(git -C "$1" rev-parse --short HEAD) ≠ origin $(git -C "$1" rev-parse --short origin/main 2>/dev/null)"
  fi
}
say "2. CineVault git"
git_parity "$CV_DELL" "cinevault-git"
say "3. HaksterAI git"
git_parity "$HAKSTER_REPO" "haksterai-git"

# ── 4. served code: primary HEAD ↔ standby door ─────────────────────────────
say "4. HaksterAI served code (primary ↔ standby)"
PRIMARY_SHORT=$(git -C "$HAKSTER_REPO" rev-parse --short HEAD 2>/dev/null || echo none)
SERVED=$(curl -sS --connect-timeout 5 --max-time 12 "$STANDBY_URL/api/version" 2>/dev/null \
          | sed -n 's/.*"commit": *"\([0-9a-f]*\)".*/\1/p' | head -1)
if [ -z "$SERVED" ]; then
  drift "haksterai-served" "standby door answered nothing at $STANDBY_URL"
elif [ "$PRIMARY_SHORT" = "${SERVED:0:7}" ]; then
  ok "haksterai-served" "standby carries $SERVED (= primary)"
else
  drift "haksterai-served" "standby $SERVED ≠ primary $PRIMARY_SHORT"
fi

# ── 5. memory banks: content-keyed equality (§53) ───────────────────────────
say "5. Memory banks (content-keyed)"
UNION="$HAKSTER_REPO/scripts/memory-bank-union.cjs"
if [ -f "$UNION" ]; then
  LOCAL_N=$(node "$UNION" --roots 2>/dev/null | awk '/entries/{for(i=1;i<=NF;i++) if($i=="entries"){print $(i-1); exit}}')
  mkdir -p "$TMP/peer/memories"
  # Pull the peer's banks dir (bounded: the banks are a few hundred KB).
  if ssh -o BatchMode=yes -o ConnectTimeout=8 "$STANDBY_SSH" \
       "tar -C '$BANK_MEM_DIR' -cf - banks 2>/dev/null" 2>/dev/null \
     | tar -xf - -C "$TMP/peer/memories" 2>/dev/null && [ -d "$TMP/peer/memories/banks" ]; then
    if node "$UNION" --verify-tree "$TMP/peer/memories" > "$TMP/banks.out" 2>&1; then
      ok "memory-banks" "$(sed -n 's/^EQUAL  */equal — /p' "$TMP/banks.out" | head -1)"
    else
      drift "memory-banks" "$(grep -m1 -iE 'drift|differ|only' "$TMP/banks.out" || echo 'drift found')"
    fi
  else
    drift "memory-banks" "could not read the standby's banks"
  fi
else
  say "  – memory-banks  skipped (union tool not found)"
fi

# ── 6. master rulebooks: latest section text identical ──────────────────────
say "6. Master rulebooks (latest section parity)"
LATEST_SECTION=$(grep -hoE '^## [0-9]+\.' $RULEBOOKS 2>/dev/null | grep -oE '[0-9]+' | sort -n | tail -1)
if [ -n "$LATEST_SECTION" ]; then
  set -- $RULEBOOKS
  REF=$(awk -v s="## $LATEST_SECTION." '$0==s{f=1} f' "$1" | sha256sum | cut -d' ' -f1)
  SAME=1
  for f in $RULEBOOKS; do
    H=$(awk -v s="## $LATEST_SECTION." '$0==s{f=1} f' "$f" | sha256sum | cut -d' ' -f1)
    [ "$H" = "$REF" ] || SAME=0
  done
  if [ "$SAME" = 1 ]; then ok "rulebooks" "§$LATEST_SECTION identical across $(echo $RULEBOOKS | wc -w) files"
  else drift "rulebooks" "§$LATEST_SECTION differs between copies"; fi
else
  drift "rulebooks" "no numbered sections found"
fi

# ── 7. standby holds nothing the primary lacks ──────────────────────────────
say "7. Standby user state (nothing to lose)"
if [ -f "$HAKSTER_REPO/data/hakster.db" ]; then
  python3 -I - "$HAKSTER_REPO/data/hakster.db" > "$TMP/prim.tsv" 2>/dev/null <<'PY'
import sqlite3, sys
c = sqlite3.connect('file:%s?mode=ro' % sys.argv[1], uri=True)
for t in ("users","subscriptions","memories","sessions","messages"):
    try: print('%s\t%d' % (t, c.execute('select count(*) from "%s"' % t).fetchone()[0]))
    except Exception: pass
PY
  RISK=""
  for slot in haksterAi-standby-a haksterAi-standby-b; do
    ssh -o BatchMode=yes -o ConnectTimeout=8 "$STANDBY_SSH" \
        "SLOT='$slot' python3 -I -" > "$TMP/$slot.tsv" 2>/dev/null <<'PY'
import os, sqlite3
p = '/home/ghost/%s/data/hakster.db' % os.environ['SLOT']
try:
    c = sqlite3.connect('file:%s?mode=ro' % p, uri=True)
    for t in ("users","subscriptions","memories","sessions","messages"):
        try: print('%s\t%d' % (t, c.execute('select count(*) from "%s"' % t).fetchone()[0]))
        except Exception: pass
except Exception:
    pass
PY
    [ -s "$TMP/$slot.tsv" ] || continue
    R=$(join -t$'\t' "$TMP/prim.tsv" "$TMP/$slot.tsv" 2>/dev/null | awk -F'\t' '$3>$2 {print $1"("$2"<"$3")"}')
    [ -n "$R" ] && RISK="$RISK $slot:$R"
  done
  if [ -z "$RISK" ]; then ok "standby-state" "no standby table exceeds the primary"
  else drift "standby-state" "standby holds more:$RISK"; fi
else
  say "  – standby-state  skipped (no primary db)"
fi

# ── result ──────────────────────────────────────────────────────────────────
echo
if [ "$DRIFTS" -eq 0 ]; then
  echo "RESULT: OK — all copies in sync."
  exit 0
else
  echo "RESULT: DRIFT — $DRIFTS item(s) out of sync."
  exit 1
fi
