"""Senso.ai knowledge API helpers (see https://api.senso.ai)."""

import os

import requests

SENSO_API_KEY = os.environ.get("SENSO_API_KEY", "YOUR_SENSO_KEY_HERE")
SENSO_BASE_URL = os.environ.get("SENSO_BASE_URL", "https://api.senso.ai").rstrip("/")
_REQUEST_TIMEOUT = 12

SENSO_CONTEXT_FALLBACK = (
    "Athlete is training for a Half Marathon, week 8 of 12, "
    "tempo run today, mild left knee soreness"
)


def get_senso_context(athlete_id, situation):
    """Query Senso; on empty or error return a safe default coaching string."""
    try:
        text = get_coaching_context(athlete_id, situation)
        if text and str(text).strip():
            return str(text).strip()
    except (requests.RequestException, ValueError, TypeError):
        pass
    return SENSO_CONTEXT_FALLBACK


def store_athlete_profile(athlete_id, profile):
    """Store athlete context in Senso knowledge base."""
    payload = {
        "id": f"athlete_{athlete_id}",
        "content": f"""
        Athlete profile:
        - Goal pace: {profile["goal_pace"]} min/km
        - Goal race: {profile["goal_race"]}
        - Training week: {profile["training_week"]}
        - Last 3 runs: {profile["recent_runs"]}
        - Injury history: {profile["injuries"]}
        - Today's run type: {profile["run_type"]}
        """,
        "metadata": {"type": "athlete", "id": athlete_id},
    }
    response = requests.post(
        f"{SENSO_BASE_URL}/knowledge",
        json=payload,
        headers={"Authorization": f"Bearer {SENSO_API_KEY}"},
        timeout=_REQUEST_TIMEOUT,
    )
    try:
        return response.json() if response.content else {}
    except ValueError:
        return {"status_code": response.status_code, "text": response.text[:500]}


def get_coaching_context(athlete_id, situation):
    """Query Senso for relevant coaching advice given current situation."""
    response = requests.post(
        f"{SENSO_BASE_URL}/query",
        json={"query": situation, "filter": {"type": "athlete", "id": athlete_id}},
        headers={"Authorization": f"Bearer {SENSO_API_KEY}"},
        timeout=_REQUEST_TIMEOUT,
    )
    try:
        data = response.json() if response.content else {}
    except ValueError:
        return ""
    if not response.ok:
        return ""
    return data.get("answer", "") or ""
