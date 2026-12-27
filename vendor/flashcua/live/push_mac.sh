#!/usr/bin/env bash
# Copy only the client sources to a Mac registered with ut, then build in ~/live.
set -euo pipefail
cd "$(dirname "$0")"
source ../tools/env.sh
host="${MAC:-${LIVE_TEST_MAC:?Set MAC to your ut host}}"
temp="$(mktemp -d)"
trap 'rm -rf "$temp"' EXIT
tar czf "$temp/client.tgz" net/Cargo.toml net/Cargo.lock net/src net/build.sh net/sizes.txt \
    mac/Package.swift mac/Sources mac/Tests mac/*.sh mac/Info.plist
home="$(ut exec "@$host" 'mkdir -p ~/live && echo "$HOME"')"
[[ "$home" = /* ]] || { echo "Could not locate the home directory on $host" >&2; exit 1; }
ut cp "$temp/client.tgz" "$host:$home/live/client.tgz"
ut exec "@$host" 'set -e; cd ~/live; tar xzf client.tgz; rm client.tgz
    export PATH="$HOME/.cargo/bin:$PATH"
    (cd net && cargo build --locked --release)
    cd mac && swift build -c release'
