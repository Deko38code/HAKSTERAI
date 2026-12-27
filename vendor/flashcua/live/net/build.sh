#!/usr/bin/env bash
# Build the Linux server library and CLI. The Mac build uses SwiftPM and Cargo directly.
set -euo pipefail
cd "$(dirname "$0")"
root="$(cd ../.. && pwd)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$root/.target}"
# Preserve the project-local toolchain on machines that have it.
for bin in "$root"/.rustup/toolchains/stable-*/bin; do
    if [[ -x "$bin/cargo" && -x "$bin/rustc" ]]; then
        export RUSTUP_HOME="$root/.rustup" CARGO_HOME="$root/.cargo" PATH="$bin:$PATH"
        break
    fi
done
exec cargo build --release --locked "$@"
