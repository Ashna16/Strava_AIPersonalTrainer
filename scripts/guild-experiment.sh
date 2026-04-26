#!/usr/bin/env bash
# PaceAI + Guild AI (open source): no API keys in .env.
# Uses .venv-guild (Python 3.11 via uv) so Guild works on hosts where `python3` is 3.13+.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if ! command -v uv >/dev/null 2>&1; then
  echo "Install uv: curl -LsSf https://astral.sh/uv/install.sh | sh"
  exit 1
fi

if [[ ! -d .venv-guild ]]; then
  uv venv --python 3.11 .venv-guild
fi
# shellcheck source=/dev/null
source .venv-guild/bin/activate
uv pip install -q -r requirements.txt

if [[ $# -gt 0 ]]; then
  exec guild run train "$@"
else
  exec guild run train aggressiveness=[0.1,0.3,0.5,0.7,1.0]
fi
