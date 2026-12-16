#!/usr/bin/env bash
# dell-ssh-alias.sh — keep `ssh dell` pointed at the Dell's live LAN address.
#
# Why this exists: the Dell's LAN address is DHCP on whichever NIC is up, so a
# literal HostName goes stale at the next lease (it moved 10.0.0.131 ->
# 10.0.0.187 on 2026-12-16). Both boxes already run the CineVault NIC sync every
# five minutes, which publishes each box's LAN interfaces to the other, so the
# Lenovo holds the Dell's current address in data/nic-state-portal.json. This
# reads that file — read-only, it never writes into CineVault (§16) — and
# rewrites the small drop-in that ~/.ssh/config includes.
#
# It never invents an address. A missing, stale (>30 min) or malformed state
# file leaves the current drop-in untouched and says so (§10, §13).
#
# Exit: 0 current or updated · 1 no usable source, left as-is · 2 write failed

set -u

STATE="${DELL_STATE:-$HOME/cine-vault-live-20261129/data/nic-state-portal.json}"
DROPIN="${DELL_DROPIN:-$HOME/.ssh/config.d/dell-host.conf}"
MAX_AGE_MIN="${DELL_MAX_AGE_MIN:-30}"

say() { printf '%s\n' "$*"; }

# A user systemd unit does not inherit the login PATH, and this box keeps node
# under nvm — find it rather than assume it (§50.3: no silent no-op).
NODE="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE" ]; then
  for c in "$HOME"/.nvm/versions/node/*/bin/node /usr/local/bin/node /usr/bin/node; do
    [ -x "$c" ] && NODE="$c"
  done
fi
[ -n "$NODE" ] || { say "node not found — drop-in left as it is"; exit 1; }
[ -r "$STATE" ] || { say "no portal state at $STATE — drop-in left as it is"; exit 1; }

# Pick the Dell's default-route LAN address, but only from a fresh, well-formed
# state file. Prints nothing (and exits 0) when there is no safe answer.
addr="$("$NODE" -e '
  const fs = require("fs");
  const [file, maxAgeMs] = [process.argv[1], Number(process.argv[2])];
  let s;
  try { s = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(0); }
  if (!s || s.role !== "portal" || !Array.isArray(s.ifaces) || !s.ifaces.length) process.exit(0);
  const age = Date.now() - Date.parse(s.updatedAt || "");
  if (!Number.isFinite(age) || age > maxAgeMs) process.exit(0);
  const ok = (i) => i && typeof i.address === "string" && /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(i.address);
  const rows = s.ifaces.filter(ok).sort((a, b) => Number(!!b.default) - Number(!!a.default));
  if (rows.length) process.stdout.write(rows[0].address);
' "$STATE" "$((MAX_AGE_MIN * 60 * 1000))" 2>/dev/null)"

[ -n "$addr" ] || {
  say "portal state missing, stale (>${MAX_AGE_MIN}m) or malformed — drop-in left as it is"
  exit 1
}

want="HostName $addr"
dir="$(dirname "$DROPIN")"
mkdir -p "$dir" || { say "cannot create $dir"; exit 2; }
chmod 700 "$dir" 2>/dev/null || true

if [ -f "$DROPIN" ] && [ "$(cat "$DROPIN")" = "$want" ]; then
  say "dell alias already $addr"
  exit 0
fi

# Archive before replacing, so an old address is never lost (§2, §49).
if [ -f "$DROPIN" ]; then
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  cp -p "$DROPIN" "$DROPIN.bak-$stamp" 2>/dev/null && chmod 600 "$DROPIN.bak-$stamp" 2>/dev/null
fi

tmp="$DROPIN.tmp.$$"
printf '%s\n' "$want" >"$tmp" 2>/dev/null && chmod 600 "$tmp" 2>/dev/null && mv -f "$tmp" "$DROPIN" 2>/dev/null || {
  rm -f "$tmp" 2>/dev/null
  say "could not write $DROPIN"
  exit 2
}
say "dell alias -> $addr"
exit 0
