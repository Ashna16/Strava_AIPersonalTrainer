# STRAVA Live Coach

An AI-powered live run coaching demo that combines:

- A browser-based running simulator UI
- Voice coaching with rule-based + Gemini fallback intent handling
- Vapi web/phone integration via webhook events
- Redis-backed session and chat state
- Optional Senso context bootstrap at run start

## What it does

- Starts runs with a steep/technical planned route visual.
- Adapts route during voice interactions (e.g., "tired" -> flatter/easier route).
- Restricts reroute clarification to: **"Shorter route, or flatter?"**
- Streams coach messages into the in-app feed and optional speech output.
- Supports Vapi webhook flows and browser voice simulation.

## Tech Stack

- Node.js + Express (`server.js`)
- Vanilla HTML/CSS/JS frontend (`demo.html`)
- Redis (`ioredis`) for session/chat persistence
- Gemini API for coaching/intent/transcription fallbacks
- Vapi for live calling/web voice integration
- Python helpers (`agent.py`, `senso.py`) for profile/context workflows

## Project Structure

- `demo.html` - Main UI and client-side run simulator logic
- `server.js` - Backend APIs, voice handling, Vapi webhook, session state
- `docs/VAPI_SETUP.md` - Vapi webhook and tunnel setup guide
- `agent.py` - Athlete profile/context helper entrypoint
- `senso.py` - Senso-related utility logic
- `coach_test.py` - Local Python testing helper

## Quick Start

### 1) Install dependencies

```bash
npm install
```

### 2) Configure environment

Create `.env` from `.env.example`:

```bash
cp .env.example .env
```

Fill at least:

- `GEMINI_API_KEY`
- `VAPI_API_KEY` (for Vapi dashboard/API flows)
- `VAPI_PUBLIC_KEY` + `VAPI_ASSISTANT_ID` (for web Vapi button flow)
- `REDIS_URL` (optional but recommended)

### 3) Start the app

```bash
npm start
```

Open:

- App UI: `http://localhost:8000/demo.html`
- Backend root: `http://localhost:8000`

## Useful Scripts

- `npm start` - start backend
- `npm run dev` - start backend with node watch mode
- `npm run tunnel` - expose local port 8000 via localtunnel
- `npm run vapi:secret` - generate webhook secret
- `npm run guild:train` / `npm run guild:view` - Guild AI experiment helpers

## API Endpoints (selected)

- `POST /session/start` - initialize run session + cached baseline context
- `GET /session/state?athlete_id=demo_runner` - read live session state
- `POST /session/update` - push live pacing/distance updates
- `POST /voice/utterance` - classify utterance and produce coach response
- `POST /voice/transcribe` - Gemini audio transcription
- `POST /webhooks/vapi` - Vapi server URL webhook handler

## Notes on Secrets and Safety

- `.env` is ignored by git and should never be committed.
- Only public browser-safe Vapi key (`VAPI_PUBLIC_KEY`) is intended for client use.
- Keep private keys (`GEMINI_API_KEY`, `VAPI_API_KEY`, webhook secrets) in `.env` only.

## Vapi Setup

See full setup instructions in:

- `docs/VAPI_SETUP.md`

## License

This project is currently unlicensed (private use by default). Add a `LICENSE` file if you want to open-source it.
