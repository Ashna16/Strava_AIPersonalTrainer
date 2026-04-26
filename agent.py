#!/usr/bin/env python3
"""
PaceAI coach agent bridge: Senso memory + situation string for Gemini (called from Node).

Usage (stdin JSON):
  python agent.py store <stdin>   # { "athlete_id": "demo_runner" }  (+ optional "profile")
  python agent.py context <stdin> # { "athlete_id", "situation"? , "run"? }
"""

from __future__ import annotations

import json
import sys
from typing import Any, Dict

from senso import get_senso_context, store_athlete_profile

DEMO_PROFILE: Dict[str, str] = {
    "goal_pace": "5:30",
    "goal_race": "Half Marathon in 3 weeks",
    "training_week": "8 of 12",
    "recent_runs": "5km easy, 8km tempo, rest day",
    "injuries": "mild left knee soreness",
    "run_type": "tempo run",
}


def build_situation_string(run: Dict[str, Any]) -> str:
    """Turn live run metrics into a short natural-language situation for Senso query."""
    pace = float(run.get("pace") or 345)
    goal = float(run.get("goalPace") or 330)
    dist = float(run.get("distance") or 0)
    hr = int(run.get("heartRate") or 155)
    elapsed = run.get("elapsedTime") or "00:00"
    hist = run.get("paceHistory") or []
    dropping = (
        len(hist) >= 2 and float(hist[-1]) > float(hist[-2]) + 5
    )  # sec/km up = slower = pace "dropping" in effort sense
    pace_note = "pace dropping vs recent samples" if dropping else "pace relatively stable"
    vs_goal = "slower than goal" if pace > goal + 3 else "faster than goal" if pace < goal - 3 else "near goal pace"
    return (
        f"Runner is at {dist:.1f} km, elapsed {elapsed}, heart rate {hr}, "
        f"current pace {pace:.0f}s/km vs goal {goal:.0f}s/km ({vs_goal}), {pace_note}."
    )


def main() -> None:
    if len(sys.argv) < 2:
        json.dump({"error": "usage: agent.py store|context < stdin-json"}, sys.stdout)
        return
    cmd = sys.argv[1].strip().lower()
    data = json.load(sys.stdin)
    athlete_id = str(data.get("athlete_id") or "demo_runner")

    if cmd == "store":
        profile = data.get("profile") or DEMO_PROFILE
        try:
            store_athlete_profile(athlete_id, profile)
            json.dump({"ok": True}, sys.stdout)
        except Exception as exc:  # noqa: BLE001
            json.dump({"ok": False, "error": str(exc)}, sys.stdout)
        return

    if cmd == "context":
        run = data.get("run") or {}
        situation = str(data.get("situation") or "").strip() or build_situation_string(run)
        try:
            ctx = get_senso_context(athlete_id, situation)
        except Exception:  # noqa: BLE001
            ctx = ""
        json.dump({"context": ctx, "situation": situation}, sys.stdout)
        return

    json.dump({"error": f"unknown command: {cmd}"}, sys.stdout)


if __name__ == "__main__":
    main()
