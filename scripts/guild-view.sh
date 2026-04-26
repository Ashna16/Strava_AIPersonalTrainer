#!/usr/bin/env bash
# Guild View in a Python 3.11 venv (Guild 0.9 breaks on Python 3.13's removed `imp` / setuptools 82+).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PORT="${GUILD_VIEW_PORT:-6336}"
HOST="${GUILD_VIEW_HOST:-127.0.0.1}"

if ! command -v uv >/dev/null 2>&1; then
  echo "Install uv first (one line): curl -LsSf https://astral.sh/uv/install.sh | sh"
  echo "Then re-open your terminal or: export PATH=\"\$HOME/.local/bin:\$PATH\""
  exit 1
fi

if [[ ! -d .venv-guild ]]; then
  echo "Creating .venv-guild with Python 3.11…"
  uv venv --python 3.11 .venv-guild
fi
# shellcheck source=/dev/null
source .venv-guild/bin/activate

uv pip install -q -r requirements.txt

echo "Starting Guild View at http://${HOST}:${PORT}/"
echo "Press Ctrl+C to stop."

if [[ "$(uname -s)" == "Darwin" ]] && [[ "${GUILD_VIEW_NO_OPEN:-}" != "1" ]]; then
  ( sleep 1.5 && open "http://${HOST}:${PORT}/" ) &
fi

exec guild view --host "$HOST" --port "$PORT"
