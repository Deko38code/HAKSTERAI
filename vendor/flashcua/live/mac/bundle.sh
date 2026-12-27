#!/usr/bin/env bash
# Build Live.app from the release binary. Set LIVE_SIGN_IDENTITY=- for an ad hoc build.
set -euo pipefail
cd "$(dirname "$0")"
test -x .build/release/Live || { echo 'First run swift build -c release' >&2; exit 1; }
identity="${LIVE_SIGN_IDENTITY:-}"
if [[ -z "$identity" ]]; then
    identity="$(security find-identity -v -p codesigning | awk '/Apple Development|Developer ID Application/ && !id {id=$2} END {print id}')"
fi
stage="$(mktemp -d .bundle.XXXXXXXX)"
trap 'rm -rf "$stage"' EXIT
app="$stage/Live.app"
mkdir -p "$app/Contents/MacOS"
cp Info.plist "$app/Contents/"
cp .build/release/Live "$app/Contents/MacOS/Live"
plutil -lint "$app/Contents/Info.plist"
codesign --force --sign "${identity:--}" "$app"
codesign --verify --strict "$app"
rm -rf Live.app
mv "$app" Live.app
