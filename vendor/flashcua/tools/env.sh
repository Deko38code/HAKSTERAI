# Sourced by the Bash launchers. Use the caller's settings, then optional
# per-checkout defaults. No credentials are read from the working directory.
UFV_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for name in MODAL_PROFILE MODAL_ENVIRONMENT LIVE_TEST_MAC; do
    if [[ -z "${!name:-}" && -s "$UFV_ROOT/.local/$name" ]]; then
        export "$name=$(<"$UFV_ROOT/.local/$name")"
    fi
done
unset name
UFV_VENV="${UFV_VENV:-$UFV_ROOT/.modal_venv}"
if [[ -x "$UFV_VENV/bin/modal" ]]; then
    MODAL="$UFV_VENV/bin/modal"
    PY="$UFV_VENV/bin/python"
else
    MODAL=modal
    PY="${PYTHON:-python3}"
fi
