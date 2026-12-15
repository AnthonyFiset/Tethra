#!/bin/sh
# tauri-driver starts this. It is the real debug binary, on a vault of its own.
# The driver does not have to pass the environment through: the values are in
# target/dev/e2e.env, which the WebdriverIO config writes before the app starts.
set -eu
ENV="$(CDPATH= cd -- "$(dirname "$0")/../target/dev" && pwd)/e2e.env"
set -a
# shellcheck disable=SC1090
. "$ENV"
set +a
if [ -z "${TETHRA_E2E_HOME:-}" ] || [ -z "${TETHRA_E2E_BIN:-}" ]; then
  echo "launch.sh: TETHRA_E2E_HOME and TETHRA_E2E_BIN are required" >&2
  exit 1
fi
export HOME="$TETHRA_E2E_HOME"
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_DATA_HOME="$HOME/.local/share"
export XDG_CACHE_HOME="$HOME/.cache"
# wry turns WebDriver on only when this is set, and only for the first webview.
export TAURI_WEBVIEW_AUTOMATION=true
# Xvfb is an X server. A Wayland backend would have nothing to draw on.
export GDK_BACKEND=x11
mkdir -p "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME"
cd "$HOME"
exec "$TETHRA_E2E_BIN" "$@"
