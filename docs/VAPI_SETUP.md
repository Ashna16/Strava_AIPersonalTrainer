# Vapi + PaceAI (what to do now)

Your backend already exposes **`POST /webhooks/vapi`** with the shapes Vapi expects for common [server events](https://docs.vapi.ai/server-url/events.md).

## 1. Environment (`.env`)

| Variable | Purpose |
|----------|---------|
| `VAPI_API_KEY` | Vapi API key (dashboard). |
| `VAPI_ASSISTANT_ID` | **Required for phone/inbound flows.** Returned when Vapi sends `assistant-request`. Copy from **Assistants** in the Vapi dashboard. |
| `VAPI_WEBHOOK_SECRET` | Optional. If set, Vapi must send the same value as header **`x-vapi-secret`** or **`Authorization: Bearer …`**. |
| `VAPI_WEB_LLM_PROVIDER` | Optional for **`demo.html` → Vapi**. Must match your assistant’s LLM provider (e.g. `google`, `openai`) so `assistantOverrides.model` is valid. |
| `VAPI_WEB_LLM_MODEL` | Optional; the model id for that provider (e.g. `gemini-2.0-flash`). If provider is `google` and this is unset, **`GEMINI_MODEL`** is used. |

Generate a webhook secret (paste into `.env` as `VAPI_WEBHOOK_SECRET=`):

```bash
./scripts/gen-vapi-secret.sh
```

## 2. Public HTTPS URL

Vapi cannot call `localhost`. Pick one:

**A — Localtunnel (no ngrok account)**

```bash
npm run tunnel
```

Copy the printed `https://….loca.lt` URL.

**B — ngrok**

```bash
ngrok http 8000
```

Copy the `https://….ngrok-free.app` URL.

## 3. Vapi dashboard

1. Create or open your **Assistant** (voice + model + system prompt for PaceAI coach).
2. Copy its **Assistant ID** → set **`VAPI_ASSISTANT_ID`** in `.env`.
3. Under **Server URL** (assistant or org level), set:

   `https://<your-tunnel-host>/webhooks/vapi`

4. If you set `VAPI_WEBHOOK_SECRET`, add the same secret in Vapi’s server URL auth / custom header **`x-vapi-secret`** (match what `server.js` checks).

5. Restart PaceAI:

   ```bash
   npm start
   ```

## 4. What the webhook does

- **`assistant-request`** → responds with `{ "assistantId": "<VAPI_ASSISTANT_ID>" }`.
- **`tool-calls`** → responds with stub `{ "results": [ … ] }` (extend in `server.js` for real tools).
- **User `transcript` (final)** and **`end-of-call-report`** → runs the same coaching + Redis logic as the browser **Listen** demo.

## 5. Try it

- **Web / phone** through Vapi (per your assistant config).
- **`demo.html`** still polls **`GET /session/state`** so the feed can update when Vapi hits the webhook.

Docs: [Server URLs](https://docs.vapi.ai/server-url) · [Developing locally](https://docs.vapi.ai/server-url/developing-locally) · [CLI webhook testing](https://docs.vapi.ai/cli/webhook)

## 6. Why Vapi “Calls” can be empty

- **Logs → Calls** lists conversations that actually ran **through Vapi** (phone, web widget, etc.).
- Using **only** `demo.html` in the browser (Listen / Send hitting your Node server) **does not** create a Vapi call, so **Calls stays empty** — that is expected.
- Try **Logs → Chat** if your assistant uses web chat; use **Logs → Webhooks** to confirm `POST …/webhooks/vapi` deliveries.
- PaceAI also persists voice/coach lines to Redis when `REDIS_URL` is valid: list key **`paceai:chatlog:demo_runner`**, or **`GET /session/chatlog?athlete_id=demo_runner`** on your backend.

## 7. Talk through Vapi from `demo.html` (optional)

The **Listen** button uses the **browser** (Web Speech / Gemini transcribe), not Vapi’s cloud audio.

To route voice **through Vapi** so it shows in **Vapi Logs / Calls**:

1. In the Vapi dashboard, create or copy a **[Public API key](https://docs.vapi.ai/quickstart/web)** (safe for browser; never use your private `VAPI_API_KEY` in the page).
2. Set **`VAPI_PUBLIC_KEY`** and **`VAPI_ASSISTANT_ID`** in `.env`, restart **`npm start`**.
3. Open **`http://localhost:8000/demo.html`** — a purple **Vapi** button appears. It loads **`@vapi-ai/web`** from a CDN and starts a web call to your assistant.

4. **Push-to-talk:** while a session is open, the mic starts **muted**. Use **Hold to talk** (press, speak, release) so turns stay **listen → answer → listen** instead of open mic chatter.

5. **MVP prompt:** `GET /config/vapi-client` returns **`assistantOverrides`** for `vapi.start()`. **`firstMessage`** is always customized. For the **PaceAI system prompt**, Vapi’s API requires a full LLM block (`provider` + `model` + `messages`), not `messages` alone — set **`VAPI_WEB_LLM_PROVIDER`** and **`VAPI_WEB_LLM_MODEL`** in `.env` to match your assistant (e.g. `google` + `gemini-2.0-flash`). If `VAPI_WEB_LLM_PROVIDER=google` and `VAPI_WEB_LLM_MODEL` is unset, **`GEMINI_MODEL`** is used. Until then, only the first message is overridden; the dashboard system prompt still applies.

Your **Server URL** webhooks still run in parallel for server-side coach logic when Vapi sends events.
