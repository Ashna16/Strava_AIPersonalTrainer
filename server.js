import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { execFile as execFileCb } from "child_process";
import { promisify } from "util";
import dotenv from "dotenv";
import express from "express";
import cors from "cors";
import Redis from "ioredis";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, ".env") });

const app = express();
const PORT = Number(process.env.PORT || 8000);

app.use(cors());
/** Large enough for short audio (base64) on POST /voice/transcribe. */
app.use(express.json({ limit: "12mb" }));

const rawRedisUrl = String(process.env.REDIS_URL || "").trim();

function redisUrlLooksConnectable(url) {
  return /^rediss?:\/\//i.test(String(url || "").trim());
}

let redis = null;
if (rawRedisUrl && !redisUrlLooksConnectable(rawRedisUrl)) {
  console.warn(
    "PaceAI: REDIS_URL is set but is not a full redis:// or rediss:// URI (copy the full URL from Redis Cloud → your DB → Connect). Sessions + chatlog use in-memory fallback until fixed."
  );
}
if (rawRedisUrl && redisUrlLooksConnectable(rawRedisUrl)) {
  try {
    redis = new Redis(rawRedisUrl, {
      maxRetriesPerRequest: 2,
      enableReadyCheck: true
    });
    redis.on("error", () => {});
  } catch (_) {
    redis = null;
  }
}

const CHATLOG_LIST_MAX = 250;

function chatlogKey(athleteId) {
  return `paceai:chatlog:${athleteId}`;
}

async function appendChatLog(athleteId, entry) {
  if (!redis) return;
  const line = JSON.stringify({ at: Date.now(), athlete_id: athleteId, ...entry });
  try {
    const k = chatlogKey(athleteId);
    await redis.lpush(k, line);
    await redis.ltrim(k, 0, CHATLOG_LIST_MAX - 1);
    await redis.expire(k, 7 * 24 * 3600);
  } catch (_) {
    // non-blocking
  }
}

/** In-memory sessions when Redis is unavailable (local hackathon demo). */
const memorySessions = new Map();

/** Limit Gemini usage (quota-friendly). */
const geminiCoachLast = new Map();
const geminiVoiceLast = new Map();
const COACH_GEMINI_MIN_MS = Number(process.env.GEMINI_COACH_MIN_INTERVAL_MS || 22000);
const VOICE_GEMINI_MIN_MS = Number(process.env.GEMINI_VOICE_MIN_INTERVAL_MS || 10000);
/** Local cooldown between successful transcriptions; 0 disables (use Number(...) correctly — 0 is valid). */
const TRANSCRIBE_GEMINI_MIN_MS = (() => {
  const v = Number(process.env.GEMINI_TRANSCRIBE_MIN_INTERVAL_MS);
  if (Number.isFinite(v) && v >= 0) return v;
  return 2000;
})();
const VOICE_USE_GEMINI =
  Boolean(process.env.GEMINI_API_KEY) && String(process.env.GEMINI_VOICE_INTENT || "1") !== "0";

const geminiTranscribeLast = new Map();

/** `gemini-1.5-flash` is retired for many AI Studio keys; set GEMINI_MODEL to override. */
const DEFAULT_GEMINI_MODEL = "gemini-2.0-flash";

function resolvedGeminiModel() {
  const m = String(process.env.GEMINI_MODEL || "").trim();
  return m || DEFAULT_GEMINI_MODEL;
}

function sanitizeAudioMimeType(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (s.startsWith("audio/webm")) return "audio/webm";
  if (s.startsWith("audio/mp4")) return "audio/mp4";
  if (s === "audio/mpeg" || s === "audio/mp3") return "audio/mpeg";
  if (s.startsWith("audio/wav") || s === "audio/x-wav") return "audio/wav";
  if (s.startsWith("audio/ogg")) return "audio/ogg";
  if (s.startsWith("audio/flac")) return "audio/flac";
  return "audio/webm";
}

const AGENT_PY = path.join(__dirname, "agent.py");
const execFileAsync = promisify(execFileCb);

/** `PYTHON_COACH` can point at a venv python that has `requests` + `senso.py` on PYTHONPATH (defaults to `python3`). */
async function runAgentPy(cmd, payload) {
  const py = String(process.env.PYTHON_COACH || "python3").trim();
  try {
    const { stdout } = await execFileAsync(py, [AGENT_PY, cmd], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 18000
    });
    return JSON.parse(String(stdout).trim());
  } catch (e) {
    console.warn(`PaceAI: agent.py ${cmd} failed:`, e?.message || e);
    return cmd === "store" ? { ok: false } : { context: "", situation: "" };
  }
}

const SENSO_CONTEXT_FALLBACK =
  "Athlete is training for a Half Marathon, week 8 of 12, tempo run today, mild left knee soreness";

async function querySensoAnswer(athleteId, situation) {
  const key = String(process.env.SENSO_API_KEY || "").trim();
  const base = String(process.env.SENSO_BASE_URL || "https://api.senso.ai").replace(/\/+$/, "");
  if (!key || key === "YOUR_SENSO_KEY_HERE") return "";
  try {
    const r = await fetch(`${base}/query`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        query: String(situation || "").trim(),
        filter: { type: "athlete", id: athleteId }
      })
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return "";
    return String(data?.answer || "").trim();
  } catch (_) {
    return "";
  }
}

/** Senso query with fallback string (matches `senso.get_senso_context`). */
async function getSensoContext(athleteId, situation) {
  const raw = await querySensoAnswer(athleteId, situation);
  if (raw) return raw;
  return SENSO_CONTEXT_FALLBACK;
}

function formatPaceMinKm(secPerKm) {
  const s = Math.round(Number(secPerKm) || 0);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")} min/km`;
}

function paceTrendFromSession(session) {
  const hist = Array.isArray(session?.pace_history) ? session.pace_history : [];
  if (hist.length < 2) return "steady (not enough recent samples)";
  const a = Number(hist.at(-2));
  const b = Number(hist.at(-1));
  if (Number.isFinite(a) && Number.isFinite(b)) {
    if (b > a + 5) return "slowing vs recent samples (pace slipping)";
    if (b < a - 5) return "quickening vs recent samples";
  }
  return "roughly steady vs recent samples";
}

function parseGeminiJsonObject(text) {
  const cleaned = String(text || "")
    .replace(/```json\s*/gi, "")
    .replace(/```/g, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    const m = cleaned.match(/\{[\s\S]*\}/);
    if (m) return JSON.parse(m[0]);
    throw new Error("invalid JSON from model");
  }
}

function sessionKey(athleteId) {
  return `paceai:session:${athleteId}`;
}

async function readSession(athleteId) {
  const key = sessionKey(athleteId);
  if (redis) {
    try {
      const raw = await redis.get(key);
      if (!raw) return {};
      return JSON.parse(raw);
    } catch (_) {
      return {};
    }
  }
  return { ...(memorySessions.get(key) || {}) };
}

async function writeSession(athleteId, data) {
  const key = sessionKey(athleteId);
  const merged = { ...(await readSession(athleteId)), ...data, ts: Date.now() };
  const payload = JSON.stringify(merged);
  let wroteRedis = false;
  if (redis) {
    try {
      await redis.set(key, payload, "EX", 3600);
      wroteRedis = true;
    } catch (_) {
      wroteRedis = false;
    }
  }
  if (!wroteRedis) {
    memorySessions.set(key, merged);
  }
  return merged;
}

function fallbackAdvice({ pace, goalPace, distance, elapsedTime, heartRate }) {
  if (pace > goalPace + 20) {
    return {
      tone: "red",
      message: "You are fading. Shorten your stride and focus on cadence for 20 seconds."
    };
  }
  if (pace < goalPace - 20) {
    return {
      tone: "yellow",
      message: "Ease off slightly. You are ahead of target and burning too hard for this segment."
    };
  }
  if (heartRate > 165) {
    return {
      tone: "yellow",
      message: "Breathing check: in for 3, out for 3. Keep effort smooth and controlled."
    };
  }
  if (distance >= 2.5 && distance < 2.7) {
    return {
      tone: "green",
      message: "Halfway there. Pace is controlled. Stay relaxed through your shoulders."
    };
  }
  return {
    tone: "green",
    message: `Great rhythm at ${elapsedTime}. Hold this effort and stay tall.`
  };
}

async function geminiAdvice(runState, sensoContextBlock = "") {
  const apiKey = process.env.GEMINI_API_KEY;
  const model = resolvedGeminiModel();
  if (!apiKey) return null;

  let prompt = `You are PaceAI, an elite running coach.
Return JSON only with keys: tone (green|yellow|red), message (max 24 words).
Use this run state:
- current_pace_sec_per_km: ${runState.pace}
- goal_pace_sec_per_km: ${runState.goalPace}
- distance_km: ${runState.distance}
- elapsed_time: ${runState.elapsedTime}
- heart_rate_bpm: ${runState.heartRate}
- pace_history: ${JSON.stringify(runState.paceHistory || [])}`;
  if (String(sensoContextBlock || "").trim()) {
    prompt += `

Long-horizon athlete memory (Senso — use only if it improves safety or relevance; still JSON only):
${String(sensoContextBlock).trim()}`;
  }

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.5, maxOutputTokens: 120 }
      })
    }
  );

  if (res.status === 429) {
    const err = new Error("Gemini rate limited");
    err.status = 429;
    throw err;
  }
  if (!res.ok) throw new Error("Gemini request failed");
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  if (!text) throw new Error("Empty Gemini response");
  const parsed = parseGeminiJsonObject(text);
  if (!parsed?.tone || !parsed?.message) throw new Error("Invalid Gemini payload");
  return parsed;
}

function extractTranscript(body) {
  if (!body || typeof body !== "object") return "";
  if (typeof body.transcript === "string") return body.transcript;
  if (typeof body.text === "string") return body.text;
  if (typeof body.utterance === "string") return body.utterance;
  if (body.message?.type === "user" && typeof body.message?.content === "string") {
    return body.message.content;
  }
  const msgs = body.messages || body.call?.messages;
  if (Array.isArray(msgs)) {
    const lastUser = [...msgs].reverse().find((m) => m.role === "user" || m.type === "user");
    if (lastUser?.content) return String(lastUser.content);
    if (lastUser?.message) return String(lastUser.message);
  }
  return "";
}

/** Vapi server URL wraps payload in `message` — see https://docs.vapi.ai/server-url/events.md */
function extractVapiUserTranscript(body) {
  const msg = body?.message;
  if (!msg || typeof msg !== "object") {
    return { transcript: extractTranscript(body), skip: false };
  }

  const type = String(msg.type || "");

  if (type === "transcript" && msg.role === "user") {
    if (msg.transcriptType === "partial") {
      return { transcript: "", skip: true };
    }
    return { transcript: String(msg.transcript || msg.originalTranscript || "").trim(), skip: false };
  }

  if (type.includes("transcript") && type.includes("final") && msg.role === "user") {
    return { transcript: String(msg.transcript || msg.originalTranscript || "").trim(), skip: false };
  }

  if (type === "end-of-call-report" && Array.isArray(msg.artifact?.messages)) {
    const lastUser = [...msg.artifact.messages].reverse().find((m) => m.role === "user");
    const t = lastUser?.message || lastUser?.content;
    return { transcript: String(t || "").trim(), skip: false };
  }

  return { transcript: extractTranscript(body), skip: false };
}

function vapiAthleteId(body) {
  const msg = body?.message;
  const call = msg?.call;
  return (
    body?.athlete_id ||
    call?.metadata?.athlete_id ||
    call?.assistantOverrides?.variableValues?.athlete_id ||
    body?.customer?.number ||
    "demo_runner"
  );
}

function ruleIntentFromTranscript(text) {
  const t = String(text || "").toLowerCase();
  if (!t.trim()) {
    return {
      intent: "empty",
      route_mode: null,
      tone: "yellow",
      message: "I did not catch that. Say again when you can."
    };
  }
  const REROUTE_LINE = "Rerouting now — your map is updated.";
  /** Paved / less trail / “remove terrain” → flatter variant (must run before generic reroute + terrain-curate). */
  if (
    /\b(remove|drop|lose|less|no|without|avoid|skip|off)\b.*\b(terrain|trail|trails|dirt|gravel|mud|off[- ]?road)\b|\b(terrain|trail|trails)\b.*\b(remove|off|gone|less|away|out)\b|\b(no\s+more\s+)?terrain\b|\bback\s+to\s+(the\s+)?(road|roads|pavement|street|sidewalk)\b|\b(paved|pavement|asphalt)\s+(only|please|route)?\b|\bsmooth(er)?\s+(route|path|way)\b/.test(
      t
    )
  ) {
    return {
      intent: "route_change",
      route_mode: "adapted",
      route_variant: "flatter",
      tone: "green",
      message: REROUTE_LINE
    };
  }
  /** Standalone reroute / new path (pattern previously required “route” after “reroute”). */
  if (
    /\b(reroute|re-?route)\b|\bgo\s+a\s+different\s+way\b|\bnew\s+(route|path|way)\b|\bchange\s+(the\s+)?(route|path|way)\b/.test(t)
  ) {
    return {
      intent: "route_change",
      route_mode: "adapted",
      route_variant: "mixed",
      tone: "green",
      message: REROUTE_LINE
    };
  }
  if (
    /tired|exhausted|wiped|spent|can't keep|cant keep|need (a )?break|legs (are )?dead|bonked|gassed/.test(
      t
    )
  ) {
    return {
      intent: "fatigue",
      route_mode: "adapted",
      route_variant: "flatter",
      tone: "green",
      message: REROUTE_LINE
    };
  }
  if (/hill|hills|steep|climb|climbing|grade/.test(t)) {
    return {
      intent: "avoid_hill",
      route_mode: "adapted",
      route_variant: "flatter",
      tone: "green",
      message: REROUTE_LINE
    };
  }
  if (
    /\b(terrain|surface|ground|trail|dirt|gravel|mud|pavement|asphalt|sidewalk|off[- ]?road)\b/.test(t) &&
    /\b(change|switch|swap|softer|rougher|different|new|curate|curated)\b/.test(t)
  ) {
    return {
      intent: "route_change",
      route_mode: "adapted",
      route_variant: "terrain",
      tone: "green",
      message: REROUTE_LINE
    };
  }
  if (
    /\b(shortest|quickest|fastest)\s+(way|route)\s+back\b|\bway\s+back\b|\b(get|take)\s+me\s+back\b|\bback\s+to\s+(start|home|the\s+start)\b|\breturn\s+(route|home)\b|\bshortcut\s+home\b|\bloop\s+back\b|\bhead\s+back\b|\b(shorter|shortest|tighten)\b.*\b(route|path|way|loop|segment)\b|\b(route|path|way)\b.*\b(shorter|shortest|less distance|cut distance)\b/.test(
      t
    )
  ) {
    return {
      intent: "route_change",
      route_mode: "adapted",
      route_variant: "shorter",
      tone: "green",
      message: REROUTE_LINE
    };
  }
  if (
    /\b(change|switch|adapt|adjust|reroute|shorten|flatten|ease|easier|flatter)\b.*\b(route|path|course|segment|loop)\b|\b(route|path|course)\b.*\b(change|adapt|easier|flatter|shorter|reroute)\b|\bnew\b.*\b(route|path)\b|\bdifferent\b.*\b(route|path)\b/.test(
      t
    )
  ) {
    return {
      intent: "route_change",
      route_mode: "adapted",
      route_variant: "mixed",
      tone: "green",
      message: REROUTE_LINE
    };
  }
  if (/\b(lost|where am i|wrong way|off course|missed (the )?turn)\b|\bnav\b|\bnavigation\b/.test(t)) {
    return {
      intent: "navigation",
      route_mode: null,
      tone: "yellow",
      message: "Stay on this path — next cue soon."
    };
  }
  return {
    intent: "general",
    route_mode: null,
    tone: "green",
    message: "Got it."
  };
}

async function geminiVoiceIntent(transcript, session, sensoContextBlock = "") {
  const apiKey = process.env.GEMINI_API_KEY;
  const model = resolvedGeminiModel();
  if (!apiKey) return null;

  const senso =
    String(sensoContextBlock || "").trim() ||
    String(session?.senso_context || "").trim() ||
    SENSO_CONTEXT_FALLBACK;

  const prompt = `You are PaceAI voice intent router for a running app.
Runner said: "${transcript.replace(/"/g, "'")}"
Session snapshot: goal_pace_sec=${session.goal_pace ?? 330}, current_pace_sec=${session.current_pace ?? 345}, distance_km=${session.distance ?? 0}

Athlete context from their profile (Senso):
${senso}

Return JSON only with keys:
- intent: one of fatigue | avoid_hill | route_change | navigation | pace_question | other
- route_mode: "adapted" if the runner needs an easier/flatter/shorter route, else null
- route_variant: if route_mode is adapted, one of shorter | flatter | terrain | mixed (pick from their words: distance vs hills vs surface vs general reroute), else null
- tone: green | yellow | red
- message: max 22 words, first-person coach voice, mention route change only if route_mode is adapted

Hard rules for message:
- NEVER ask for their address, GPS, current location, landmark, or "where are you" — the app already has route context.
- If route_mode is "adapted": the message must be exactly: Rerouting now — your map is updated. No other wording.
- If they are vague about how to reroute and route_mode is null: the message may ONLY be: "Shorter route, or flatter?" — no other questions or option lists.
- Phrases like "remove terrain", "no trail", "paved only", "less dirt", "back to roads" → route_variant "flatter". "Shorter / home / way back" → "shorter". "More trails / rougher terrain" → "terrain". Plain "reroute" or "different way" → "mixed".`;

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.35, maxOutputTokens: 160 }
      })
    }
  );
  if (res.status === 429) return null;
  if (!res.ok) return null;
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  if (!text) return null;
  const parsed = parseGeminiJsonObject(text);
  if (!parsed?.message || !parsed?.intent) return null;
  if (parsed.route_mode && parsed.route_mode !== "adapted") parsed.route_mode = null;
  const allowedVariants = new Set(["shorter", "flatter", "terrain", "mixed"]);
  if (parsed.route_variant && !allowedVariants.has(String(parsed.route_variant))) {
    delete parsed.route_variant;
  }
  if (parsed.route_mode === "adapted" && !parsed.route_variant) {
    parsed.route_variant = "mixed";
  }
  if (parsed.route_mode === "adapted") {
    parsed.message = "Rerouting now — your map is updated.";
  }
  return parsed;
}

/** Rich Vapi web / phone reply: one short coach line grounded in Senso + live session. */
async function geminiVapiCoachReply(transcript, session, ruled, sensoContextBlock) {
  const apiKey = process.env.GEMINI_API_KEY;
  const model = resolvedGeminiModel();
  if (!apiKey) return null;

  const senso =
    String(sensoContextBlock || "").trim() ||
    String(session?.senso_context || "").trim() ||
    SENSO_CONTEXT_FALLBACK;
  const mood = paceTrendFromSession(session);
  const interventions = Number(session?.voice_interventions ?? 0);

  const prompt = `You are PaceAI, a live running coach.

Athlete context from their profile:
${senso}

Current run state from the app session:
- Current pace: ${formatPaceMinKm(session?.current_pace ?? 345)}
- Goal pace: ${formatPaceMinKm(session?.goal_pace ?? 330)}
- Distance covered: ${Number(session?.distance ?? 0).toFixed(2)} km
- Pace trend: ${mood}
- Coach interventions so far: ${interventions}

Runner just said: "${String(transcript || "").replace(/"/g, "'")}"

Rule-based classifier hint (respect if it implies a mandatory fixed line):
- intent=${ruled.intent}, tone_hint=${ruled.tone}, route_mode=${ruled.route_mode ?? "null"}

Return JSON only with keys:
- tone: green | yellow | red
- message: max 15 words, first-person coach, specific to this athlete, not robotic.

If the hint implies a route change was already decided (route_mode adapted), set message exactly to: Rerouting now — your map is updated.
If they sound unsure how to reroute but the hint is NOT adapted yet, you may use ONLY this question (nothing else): "Shorter route, or flatter?"`;

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.45, maxOutputTokens: 120 }
      })
    }
  );
  if (res.status === 429) return null;
  if (!res.ok) return null;
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  if (!text) return null;
  const parsed = parseGeminiJsonObject(text);
  if (!parsed?.message || !parsed?.tone) return null;
  if (ruled.route_mode === "adapted") {
    parsed.message = "Rerouting now — your map is updated.";
  }
  const words = String(parsed.message).trim().split(/\s+/).filter(Boolean);
  if (words.length > 18) {
    parsed.message = `${words.slice(0, 15).join(" ")}…`;
  }
  return parsed;
}

/**
 * Transcribe short microphone audio (browser MediaRecorder) when Web Speech API
 * fails with "network" (blocked Google speech endpoints).
 */
async function geminiTranscribeFromAudio(base64, mimeType) {
  const apiKey = process.env.GEMINI_API_KEY;
  const model = resolvedGeminiModel();
  if (!apiKey) return { error: "no-key" };

  /** MediaRecorder WebM/Opus is often rejected as audio/webm; video/webm works for the same bytes. */
  const inlineMime =
    String(mimeType || "").toLowerCase() === "audio/webm" ? "video/webm" : mimeType;

  const prompt =
    "Transcribe the speech to plain text only. Output just the words the runner said, in English. " +
    "If there is no clear speech or only silence/noise, reply exactly with: (silence)";

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              {
                inline_data: {
                  mime_type: inlineMime,
                  data: base64.replace(/\s/g, "")
                }
              },
              { text: prompt }
            ]
          }
        ],
        generationConfig: { temperature: 0.15, maxOutputTokens: 256 }
      })
    }
  );

  const data = await res.json().catch(() => ({}));
  if (res.status === 429) return { error: "rate-limited" };
  if (!res.ok) {
    const detail = String(data?.error?.message || data?.error || "").slice(0, 200);
    return { error: "gemini-request-failed", status: res.status, detail };
  }
  const text = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || "").trim();
  if (!text) return { error: "empty-transcript" };
  const cleaned = text.replace(/^["']|["']$/g, "").trim();
  if (/^\(silence\)$/i.test(cleaned)) return { transcript: "" };
  return { transcript: cleaned };
}

async function handleVoiceUtterance({ transcript, athleteId, source }) {
  const id = athleteId || "demo_runner";
  const session = await readSession(id);
  const tr = String(transcript || "").trim();
  const src = source || "unknown";
  /** Same line from Vapi web client + server webhook within a short window → return one event (avoids double coach lines). */
  const prevEv = session.last_voice_event;
  const prevAt = typeof prevEv?.at === "number" ? prevEv.at : 0;
  if (
    tr &&
    prevEv &&
    String(prevEv.transcript || "").trim() === tr &&
    (prevEv.source === "vapi" || prevEv.source === "unknown") &&
    src === "vapi" &&
    Date.now() - prevAt < 3000
  ) {
    return { ok: true, athlete_id: id, ...prevEv };
  }
  const sensoCtx =
    String(session.senso_context || "").trim() || SENSO_CONTEXT_FALLBACK;

  const ruled = ruleIntentFromTranscript(transcript);
  let decision = { ...ruled };
  const isVapi = src === "vapi";
  const isAdaptedRuled = ruled.route_mode === "adapted";

  if (isVapi && process.env.GEMINI_API_KEY && VOICE_USE_GEMINI && !isAdaptedRuled) {
    const now = Date.now();
    const last = geminiVoiceLast.get(id) || 0;
    if (now - last >= VOICE_GEMINI_MIN_MS) {
      try {
        const g = await geminiVapiCoachReply(transcript, session, ruled, sensoCtx);
        if (g) {
          decision = {
            ...ruled,
            message: g.message,
            tone: g.tone,
            intent: ruled.intent,
            route_mode: ruled.route_mode,
            route_variant: ruled.route_variant
          };
          geminiVoiceLast.set(id, now);
        }
      } catch (_) {
        decision = { ...ruled };
      }
    }
  }

  const needsLLM = !isVapi && ruled.intent === "general" && VOICE_USE_GEMINI;
  if (needsLLM) {
    const now = Date.now();
    const last = geminiVoiceLast.get(id) || 0;
    if (now - last >= VOICE_GEMINI_MIN_MS) {
      try {
        const g2 = await geminiVoiceIntent(transcript, session, sensoCtx);
        if (g2) {
          decision = g2;
          geminiVoiceLast.set(id, now);
        }
      } catch (_) {
        decision = { ...ruled };
      }
    }
  }

  const voiceEvent = {
    transcript,
    source: source || "unknown",
    intent: decision.intent,
    route_mode: decision.route_mode || session.route_mode || "original",
    route_variant:
      decision.route_mode === "adapted" && decision.route_variant
        ? decision.route_variant
        : decision.route_mode === "adapted"
          ? "mixed"
          : null,
    coach_message: decision.message,
    tone: decision.tone || "green",
    at: Date.now()
  };

  if (decision.route_mode === "adapted") {
    voiceEvent.route_mode = "adapted";
    if (!voiceEvent.route_variant) voiceEvent.route_variant = "mixed";
    voiceEvent.coach_message = "Rerouting now — your map is updated.";
  } else {
    voiceEvent.route_variant = null;
  }

  await writeSession(id, {
    last_transcript: transcript,
    last_voice_event: voiceEvent,
    route_mode: voiceEvent.route_mode,
    voice_interventions: (Number(session.voice_interventions) || 0) + 1
  });

  await appendChatLog(id, { role: "user", source: voiceEvent.source, text: transcript });
  await appendChatLog(id, {
    role: "coach",
    source: voiceEvent.source,
    text: voiceEvent.coach_message,
    intent: voiceEvent.intent,
    tone: voiceEvent.tone,
    route_mode: voiceEvent.route_mode,
    route_variant: voiceEvent.route_variant
  });

  return { ok: true, athlete_id: id, ...voiceEvent };
}

/** Shared by POST /voice/transcribe and POST /api/voice/transcribe (some proxies only forward /api). */
async function handleVoiceTranscribe(req, res) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return res.status(503).json({ ok: false, error: "gemini-not-configured" });
  }

  const athleteId = String(req.body?.athlete_id || "demo_runner");
  const b64 = req.body?.audio_base64;
  if (typeof b64 !== "string" || b64.length < 80) {
    return res.status(400).json({ ok: false, error: "missing-or-short-audio_base64" });
  }
  const approxBytes = Math.floor((b64.length * 3) / 4);
  if (approxBytes > 5_000_000) {
    return res.status(413).json({ ok: false, error: "audio-too-large" });
  }

  const mimeType = sanitizeAudioMimeType(req.body?.mime_type);
  const now = Date.now();
  const last = geminiTranscribeLast.get(athleteId) || 0;
  if (TRANSCRIBE_GEMINI_MIN_MS > 0 && now - last < TRANSCRIBE_GEMINI_MIN_MS) {
    return res.status(429).json({
      ok: false,
      error: "transcribe-throttled",
      retry_after_ms: TRANSCRIBE_GEMINI_MIN_MS - (now - last)
    });
  }

  try {
    const out = await geminiTranscribeFromAudio(b64, mimeType);
    if (out.error === "rate-limited") {
      return res.status(429).json({ ok: false, error: "gemini-429" });
    }
    if (out.error) {
      const body = { ok: false, error: out.error };
      if (out.detail) body.detail = out.detail;
      if (out.status) body.status = out.status;
      return res.status(502).json(body);
    }
    const transcriptOut = String(out.transcript || "").trim();
    if (transcriptOut) {
      geminiTranscribeLast.set(athleteId, now);
    }
    return res.json({ ok: true, transcript: transcriptOut, mime_type: mimeType });
  } catch (_) {
    return res.status(502).json({ ok: false, error: "transcribe-failed" });
  }
}

/** Keep empty so the app can play its own start line; Vapi may still merge dashboard defaults — set assistant first message off in Vapi if needed. */
const PACEAI_VAPI_WEB_FIRST_MESSAGE = "";

const PACEAI_VAPI_WEB_SYSTEM_PROMPT = `You are PaceAI — a silent-by-default voice stub for a running demo.
Rules:
- Do NOT speak at call start. Do NOT greet, introduce yourself, or explain the product. Wait until the user has used push-to-talk.
- When the user speaks: at most one short sentence. Pace (too fast / too slow) is handled by the app — do not lecture on pace unless they explicitly ask.
- If they want to change route but are vague: you may ask ONLY "Shorter route, or flatter?" — no trails, terrain menus, GPS, landmarks, or other options.
- If they clearly want a reroute / sound exhausted / say they are tired: say exactly "Rerouting now — your map is updated." (the app updates the map).
- No small talk outside the run.`;

/**
 * Vapi `assistantOverrides.model` must be a full provider block (e.g. `{ provider: "google", model: "gemini-2.0-flash", messages }`).
 * A bare `{ messages }` fails create-web-call validation → client falls back without overrides.
 *
 * Set `VAPI_WEB_LLM_PROVIDER` (+ `VAPI_WEB_LLM_MODEL` unless provider is `google`, then `GEMINI_MODEL` is used when model is empty).
 */
function paceaiVapiWebAssistantOverrides() {
  const base = {
    recordingEnabled: true,
    ...(PACEAI_VAPI_WEB_FIRST_MESSAGE.trim()
      ? { firstMessage: PACEAI_VAPI_WEB_FIRST_MESSAGE }
      : {})
  };
  const provider = String(process.env.VAPI_WEB_LLM_PROVIDER || "").trim().toLowerCase();
  let modelId = String(process.env.VAPI_WEB_LLM_MODEL || "").trim();
  if (!provider) return base;
  if (!modelId && provider === "google") {
    modelId = resolvedGeminiModel();
  }
  if (!modelId) return base;
  return {
    ...base,
    model: {
      provider,
      model: modelId,
      messages: [{ role: "system", content: PACEAI_VAPI_WEB_SYSTEM_PROMPT }]
    }
  };
}

function verifyVapiWebhook(req) {
  const secret = process.env.VAPI_WEBHOOK_SECRET;
  if (!secret) return true;
  const h = req.headers["x-vapi-secret"] || req.headers["x-webhook-secret"];
  const auth = req.headers.authorization;
  if (h && h === secret) return true;
  if (auth && auth === `Bearer ${secret}`) return true;
  return false;
}

app.get("/health", async (_, res) => {
  let redisOk = false;
  if (redis) {
    try {
      await redis.ping();
      redisOk = true;
    } catch (_) {
      redisOk = false;
    }
  }

  res.json({
    ok: true,
    service: "paceai-backend",
    redis: redisOk ? "connected" : redis ? "down" : "in-memory-fallback",
    redis_url_set: Boolean(rawRedisUrl),
    redis_url_valid_format: !rawRedisUrl || redisUrlLooksConnectable(rawRedisUrl),
    gemini: process.env.GEMINI_API_KEY ? "configured" : "missing-key",
    gemini_model: resolvedGeminiModel(),
    vapi: process.env.VAPI_API_KEY ? "configured" : "missing-key",
    vapi_assistant_id: process.env.VAPI_ASSISTANT_ID ? "configured" : "missing-for-assistant-request",
    vapi_webhook: process.env.VAPI_WEBHOOK_SECRET ? "secret-configured" : "open-or-header-optional",
    voice: {
      simulator_post: "POST /voice/utterance",
      transcribe_post: [
        "POST /voice/transcribe",
        "POST /api/voice/transcribe (alias for proxies that mount APIs under /api)"
      ],
      vapi_webhook_post: "POST /webhooks/vapi",
      poll: "GET /session/state?athlete_id=demo_runner",
      session_start_post: "POST /session/start (Senso profile + baseline context → Redis senso_context)",
      chatlog_get: "GET /session/chatlog?athlete_id=demo_runner&limit=50",
      vapi_web_config: "GET /config/vapi-client (public key + assistant id for @vapi-ai/web in demo)"
    },
    persistence: {
      redis_chatlog_key: "paceai:chatlog:<athlete_id> (LPUSH on each voice turn + coach tick)",
      vapi_dashboard_calls:
        "Vapi Logs → Calls only shows conversations that ran through Vapi (phone/web/widget). PaceAI demo.html alone does not create a Vapi call.",
      vapi_try_logs_chat: "Vapi Logs → Chat may show web-chat style sessions if your product uses that surface."
    },
    throttle: {
      coach_gemini_min_ms: COACH_GEMINI_MIN_MS,
      voice_gemini_min_ms: VOICE_GEMINI_MIN_MS,
      transcribe_gemini_min_ms: TRANSCRIBE_GEMINI_MIN_MS,
      voice_skips_gemini_when: "keyword intent is fatigue, avoid_hill, navigation, or empty"
    }
  });
});

app.get("/session/state", async (req, res) => {
  const athleteId = String(req.query.athlete_id || "demo_runner");
  const session = await readSession(athleteId);
  res.json({ ok: true, athlete_id: athleteId, session });
});

/**
 * Safe to expose in the browser (Vapi “public” key). Never put VAPI_API_KEY here.
 * https://docs.vapi.ai/quickstart/web
 */
app.get("/config/vapi-client", (_req, res) => {
  const publicKey = String(process.env.VAPI_PUBLIC_KEY || "").trim();
  const assistantId = String(process.env.VAPI_ASSISTANT_ID || "").trim();
  const ready = Boolean(publicKey && assistantId);
  const missing = [];
  if (!publicKey) missing.push("VAPI_PUBLIC_KEY");
  if (!assistantId) missing.push("VAPI_ASSISTANT_ID");
  const assistantOverrides = ready ? paceaiVapiWebAssistantOverrides() : null;
  const llmOverrideActive = Boolean(assistantOverrides && assistantOverrides.model);
  res.json({
    ok: true,
    ready,
    public_key: ready ? publicKey : null,
    assistant_id: ready ? assistantId : null,
    assistantOverrides,
    missing: ready ? [] : missing,
    note: ready
      ? null
      : "Set every id in `missing` in .env (use Vapi’s public key for web, not your private API key), then restart npm start.",
    prompt_override_mode: ready ? (llmOverrideActive ? "first_message_plus_llm" : "first_message_only") : null,
    prompt_override_hint: ready && !llmOverrideActive
      ? "Add VAPI_WEB_LLM_PROVIDER (and VAPI_WEB_LLM_MODEL, or set provider to google to reuse GEMINI_MODEL) matching your assistant’s LLM in Vapi so the PaceAI system prompt is sent; until then only firstMessage is overridden."
      : null
  });
});

/** Newest-first lines persisted when Redis is connected (Redis Insight: key paceai:chatlog:demo_runner). */
app.get("/session/chatlog", async (req, res) => {
  const athleteId = String(req.query.athlete_id || "demo_runner");
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
  if (!redis) {
    return res.json({
      ok: true,
      athlete_id: athleteId,
      redis_connected: false,
      entries: [],
      note: "Redis not connected — set a valid rediss:// or redis:// REDIS_URL from Redis Cloud → Connect, restart npm start, then try again."
    });
  }
  try {
    const ping = await redis.ping();
    if (ping !== "PONG") throw new Error("no pong");
    const rows = await redis.lrange(chatlogKey(athleteId), 0, limit - 1);
    const entries = rows.map((r) => {
      try {
        return JSON.parse(r);
      } catch (_) {
        return { parse_error: true, raw: r };
      }
    });
    return res.json({ ok: true, athlete_id: athleteId, redis_connected: true, entries });
  } catch (_) {
    return res.status(500).json({
      ok: false,
      athlete_id: athleteId,
      error: "chatlog-read-failed",
      note: "Redis client failed ping or LRANGE. Check REDIS_URL and network."
    });
  }
});

app.post("/session/update", async (req, res) => {
  const prev = await readSession(req.body?.athlete_id || "demo_runner");
  const payload = {
    ...prev,
    athlete_id: req.body?.athlete_id || "demo_runner",
    current_pace: Number(req.body?.current_pace ?? prev.current_pace ?? 345),
    distance: Number(req.body?.distance ?? prev.distance ?? 0),
    elapsed_time: req.body?.elapsed_time ?? prev.elapsed_time ?? "00:00",
    heart_rate: Number(req.body?.heart_rate ?? prev.heart_rate ?? 155),
    goal_pace: Number(req.body?.goal_pace ?? prev.goal_pace ?? 330),
    pace_history: Array.isArray(req.body?.pace_history)
      ? req.body.pace_history
      : prev.pace_history || [],
    route_mode: req.body?.route_mode ?? prev.route_mode ?? "original",
    ts: Date.now()
  };

  await writeSession(payload.athlete_id, payload);
  res.json({ ok: true, stored: true, session: payload });
});

/** Push hardcoded demo athlete profile into Senso (Python `agent.py store`). */
app.post("/senso/bootstrap", async (req, res) => {
  const athlete_id = String(req.body?.athlete_id || "demo_runner");
  const out = await runAgentPy("store", { athlete_id });
  res.json({ ok: Boolean(out?.ok), athlete_id, senso: out });
});

/**
 * Run session start: store profile in Senso, fetch baseline context once into Redis
 * (`senso_context`) for reuse on every Vapi/voice coach call without re-querying Senso.
 */
app.post("/session/start", async (req, res) => {
  const athlete_id = String(req.body?.athlete_id || "demo_runner");
  const storeOut = await runAgentPy("store", { athlete_id });
  const situation =
    "Summarize coaching-relevant memory for this athlete: goal race, training week, injuries, and today's run type.";
  const raw = await querySensoAnswer(athlete_id, situation);
  const usedFallback = !raw;
  const senso_context = raw || SENSO_CONTEXT_FALLBACK;
  const senso_context_source = usedFallback ? "fallback" : "senso";
  if (usedFallback) {
    console.log(`PaceAI: /session/start ${athlete_id} — Senso baseline empty/error, stored fallback context`);
  } else {
    console.log(`PaceAI: /session/start ${athlete_id} — Senso baseline OK (${String(raw).slice(0, 80)}…)`);
  }
  const prev = await readSession(athlete_id);
  await writeSession(athlete_id, {
    ...prev,
    senso_context,
    senso_context_source,
    voice_interventions: 0,
    /** New run: drop prior poll payload so the UI does not replay an adapted reroute on Start Run. */
    last_voice_event: null,
    last_transcript: "",
    route_mode: "original"
  });
  res.json({
    ok: true,
    athlete_id,
    senso_context_source,
    profile_store: storeOut
  });
});

app.post("/coach/advice", async (req, res) => {
  const athleteKey = String(req.body?.athleteId || req.body?.athlete_id || "demo_runner");
  const runState = {
    pace: Number(req.body?.pace || 345),
    goalPace: Number(req.body?.goalPace || 330),
    distance: Number(req.body?.distance || 0),
    elapsedTime: req.body?.elapsedTime || "00:00",
    heartRate: Number(req.body?.heartRate || 155),
    paceHistory: Array.isArray(req.body?.paceHistory) ? req.body.paceHistory : []
  };

  const now = Date.now();
  const last = geminiCoachLast.get(athleteKey) || 0;
  const hasKey = Boolean(process.env.GEMINI_API_KEY);
  const allowGemini = hasKey && now - last >= COACH_GEMINI_MIN_MS;

  let advice = null;
  let source = "fallback";
  if (hasKey && !allowGemini) {
    source = "throttled-interval";
  }
  const sess = await readSession(athleteKey);
  let sensoContext = String(sess?.senso_context || "").trim();
  if (!sensoContext) {
    try {
      const agentOut = await runAgentPy("context", {
        athlete_id: athleteKey,
        run: {
          pace: runState.pace,
          goalPace: runState.goalPace,
          distance: runState.distance,
          elapsedTime: runState.elapsedTime,
          heartRate: runState.heartRate,
          paceHistory: runState.paceHistory
        }
      });
      sensoContext = typeof agentOut?.context === "string" ? agentOut.context.trim() : "";
    } catch (_) {
      sensoContext = "";
    }
    if (!sensoContext) sensoContext = SENSO_CONTEXT_FALLBACK;
  }

  if (allowGemini) {
    try {
      advice = await geminiAdvice(runState, sensoContext);
      if (advice) {
        geminiCoachLast.set(athleteKey, now);
        source = "gemini";
      }
    } catch (e) {
      advice = null;
      if (e?.status === 429) {
        geminiCoachLast.set(athleteKey, now + 60_000);
        source = "throttled-429";
      }
    }
  }

  if (!advice) advice = fallbackAdvice(runState);

  const response = {
    ...advice,
    source,
    ts: Date.now(),
    senso_context_used: Boolean(sensoContext && sensoContext.trim())
  };

  if (redis) {
    try {
      await redis.lpush("paceai:coach:events", JSON.stringify(response));
      await redis.ltrim("paceai:coach:events", 0, 99);
    } catch (_) {
      // Non-blocking
    }
  }

  await appendChatLog(athleteKey, {
    role: "coach",
    source: `pace_advice:${source}`,
    text: response.message,
    tone: response.tone
  });

  res.json(response);
});

/** Dev / browser: same pipeline Vapi will hit server-side once wired. */
app.post("/voice/utterance", async (req, res) => {
  const transcript =
    typeof req.body?.transcript === "string"
      ? req.body.transcript
      : typeof req.body?.text === "string"
        ? req.body.text
        : extractTranscript(req.body);
  const athleteId = req.body?.athlete_id || "demo_runner";
  const out = await handleVoiceUtterance({
    transcript,
    athleteId,
    source: req.body?.source || "simulator"
  });
  res.json(out);
});

/** Browser fallback when Web Speech API returns "network" (blocked Google speech). */
app.post("/voice/transcribe", handleVoiceTranscribe);
app.post("/api/voice/transcribe", handleVoiceTranscribe);

/**
 * Vapi Server URL — same URL in dashboard "Server URL" for your assistant.
 * https://docs.vapi.ai/server-url/events.md
 *
 * Handles: assistant-request, tool-calls, user transcript (final), end-of-call-report.
 * Set VAPI_WEBHOOK_SECRET + send x-vapi-secret or Authorization: Bearer …
 */
app.post("/webhooks/vapi", async (req, res) => {
  if (!verifyVapiWebhook(req)) {
    return res.status(401).json({ ok: false, error: "invalid webhook secret" });
  }

  const msg = req.body?.message;
  const type = msg?.type != null ? String(msg.type) : "";

  if (type === "assistant-request") {
    const assistantId = process.env.VAPI_ASSISTANT_ID?.trim();
    if (!assistantId) {
      return res.status(200).json({
        error:
          "Configure VAPI_ASSISTANT_ID in PaceAI .env (copy assistant ID from Vapi dashboard → Assistants)."
      });
    }
    return res.status(200).json({ assistantId });
  }

  if (type === "tool-calls") {
    const list = Array.isArray(msg.toolCallList) ? msg.toolCallList : [];
    const results = list.map((tc) => ({
      name: tc.name,
      toolCallId: tc.id,
      result: JSON.stringify({
        ok: true,
        note: `PaceAI stub: implement tool "${tc.name}" in server.js (parameters were received).`
      })
    }));
    return res.status(200).json({ results });
  }

  const { transcript, skip } = extractVapiUserTranscript(req.body);
  if (skip) {
    return res.status(200).json({ received: true, skipped: "partial-transcript" });
  }
  if (!transcript) {
    return res.status(200).json({ received: true });
  }

  const athleteId = vapiAthleteId(req.body);
  await handleVoiceUtterance({ transcript, athleteId, source: "vapi" });
  return res.status(200).json({ received: true });
});

const demoHtmlPath = path.join(__dirname, "demo.html");

app.get("/demo.html", (req, res, next) => {
  if (!fs.existsSync(demoHtmlPath)) {
    return next();
  }
  res.sendFile(demoHtmlPath);
});

app.get("/", (_req, res) => {
  res.redirect(302, "/demo.html");
});

app.use(express.static(__dirname));

app.listen(PORT, () => {
  console.log(`STRAVALIVECOACH backend http://localhost:${PORT}`);
  console.log(`Open UI:     http://localhost:${PORT}/demo.html`);
  console.log(`Voice transcribe: POST /voice/transcribe (alias POST /api/voice/transcribe)`);
  console.log(`Vapi webhook POST /webhooks/vapi — setup: docs/VAPI_SETUP.md`);
  if (!process.env.VAPI_ASSISTANT_ID?.trim()) {
    console.log("Tip: set VAPI_ASSISTANT_ID in .env for Vapi assistant-request (inbound calls).");
  }
});
