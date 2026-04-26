#!/usr/bin/env python3
"""
PaceAI coach_test — Guild `train` operation.

Reads goal_pace and live_pace from Redis (same shape as Node server.js:
`paceai:session:<athlete_id>` JSON with goal_pace, current_pace).

Logs scalars for Guild (stdout pattern). Guild 0.9's top-level `guild`
package does not ship `log_scalar`; we attach a compatible helper so
`guild.log_scalar('pace_error', value)` works and Guild captures metrics.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from typing import Any, Dict, Optional, Tuple

# ---------------------------------------------------------------------------
# Guild: expose guild.log_scalar for experiment tracking
# ---------------------------------------------------------------------------
import guild as _guild

if not hasattr(_guild, "log_scalar"):

    def log_scalar(key: str, value: float, step: Optional[int] = None) -> None:
        """Emit a scalar Guild parses from process stdout."""
        if step is not None:
            print(f"step: {step}")
        print(f"{key}: {value}")

    _guild.log_scalar = log_scalar  # type: ignore[attr-defined]

guild = _guild

# Optional: load REDIS_URL from .env when present
try:
    from dotenv import load_dotenv

    load_dotenv()
except ImportError:
    pass

try:
    import redis as redis_lib
except ImportError:
    redis_lib = None  # type: ignore


SESSION_KEY_TEMPLATE = "paceai:session:{athlete_id}"
DEFAULT_GOAL_SEC = 330  # 5:30 /km
DEFAULT_LIVE_SEC = 345  # e.g. 5:45 /km


def coaching_score(aggressiveness: float, goal_pace_sec: float, live_pace_sec: float) -> float:
    """
    Higher score = better alignment with goal for this aggressiveness setting.

    Uses signed pace error (sec/km): positive = slower than goal.
    Aggressiveness scales how harshly large deviations are penalized.
    """
    a = max(0.1, min(1.0, aggressiveness))
    pace_error_signed = float(live_pace_sec) - float(goal_pace_sec)
    abs_err = abs(pace_error_signed)
    # Smooth penalty: at a=1 and 30s error, factor ~= e^-1
    penalty = math.exp(-a * abs_err / 30.0)
    # Blend: strictness pulls score down when error is large
    base = 100.0 * penalty
    tightness = 1.0 / (1.0 + a * abs_err / 15.0)
    return float(max(0.0, min(100.0, base * tightness)))


def fetch_paces_from_redis(
    redis_url: str, athlete_id: str
) -> Tuple[float, float, Dict[str, Any]]:
    if not redis_url:
        raise RuntimeError("REDIS_URL is not set (add to .env or environment).")
    if redis_lib is None:
        raise RuntimeError('Install dependencies: pip install -r requirements.txt (needs "redis").')

    client = redis_lib.from_url(redis_url, decode_responses=True)
    key = SESSION_KEY_TEMPLATE.format(athlete_id=athlete_id)
    raw = client.get(key)
    if not raw:
        raise RuntimeError(
            f'No session at Redis key "{key}". '
            "Start the PaceAI demo/backend once so session data exists, "
            "or seed the key manually."
        )
    data = json.loads(raw)
    goal = float(data.get("goal_pace", DEFAULT_GOAL_SEC))
    live = float(data.get("current_pace", data.get("live_pace", DEFAULT_LIVE_SEC)))
    return goal, live, data


def main() -> int:
    parser = argparse.ArgumentParser(description="Guild train: PaceAI coaching vs aggressiveness")
    parser.add_argument(
        "--aggressiveness",
        type=float,
        default=0.5,
        help="Coach tuning weight in [0.1, 1.0] (Guild flag)",
    )
    args = parser.parse_args()

    aggressiveness = max(0.1, min(1.0, float(args.aggressiveness)))

    redis_url = os.environ.get("REDIS_URL", "").strip()
    athlete_id = os.environ.get("ATHLETE_ID", "demo_runner").strip() or "demo_runner"

    goal_sec: float
    live_sec: float
    meta: Dict[str, Any] = {}

    try:
        goal_sec, live_sec, meta = fetch_paces_from_redis(redis_url, athlete_id)
    except Exception as exc:
        print(f"warning: Redis read failed ({exc}); using defaults for offline Guild run.", file=sys.stderr)
        goal_sec, live_sec = float(DEFAULT_GOAL_SEC), float(DEFAULT_LIVE_SEC)

    pace_error_abs = abs(live_sec - goal_sec)
    score = coaching_score(aggressiveness, goal_sec, live_sec)

    print(json.dumps({"goal_pace_sec": goal_sec, "live_pace_sec": live_sec, "meta_keys": list(meta.keys())}, indent=2))

    print("step: 0")
    guild.log_scalar("pace_error", pace_error_abs)
    print(f"coaching_score: {score}")
    print(f"aggressiveness: {aggressiveness}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
