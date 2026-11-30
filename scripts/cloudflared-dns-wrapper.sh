#!/bin/sh
# cloudflared-dns-wrapper.sh
# Runs cloudflared in a private mount namespace with its own resolv.conf.
# Why: systemd-resolved -> Xfinity (75.75.75.75/76) intermittently SERVFAILs the
# SRV lookup for _v2-origintunneld._tcp.argotunnel.com. cloudflared then exits
# ("no more connections active and exiting"), PM2 restarts it, and haksterai.com
# / rmt drop for minutes-hours. Private resolver = Cloudflare/Google/Quad9 direct.
# Created 2026-11-30. Verified: SRV 8/8, tunnel pid shows 1.1.1.1 in /proc/pid/root.
RESOLV=/home/ghost/.cloudflared/resolv-dns.conf
printf 'nameserver 1.1.1.1\nnameserver 8.8.8.8\nnameserver 9.9.9.9\nnameserver 2606:4700:4700::1111\nnameserver 2001:4860:4860::8888\noptions timeout:2 attempts:3 rotate\n' > "$RESOLV"
if unshare -Urm -- true 2>/dev/null; then
  exec unshare -Urm -- sh -c 'mount --bind "$0" /etc/resolv.conf && exec "$@"' "$RESOLV" /usr/local/bin/cloudflared "$@"
fi
# Fallback: unprivileged userns unavailable -> run with the system resolver.
exec /usr/local/bin/cloudflared "$@"
