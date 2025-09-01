/**
 * Minimal-prompt inbound voice agent (EU-optimized path)
 * Twilio press-1 -> fallback to OpenAI Realtime via bidirectional Media Streams
 *
 * Prompt: "Speak with a natural British accent and UK phrasing. Keep replies brief."
 * (Optionally add: set SLOW_SPEECH=1 to append "Speak a little slower than normal.")
 *
 * Includes:
 * - perMessageDeflate: false + 15s ping (reduces stutter)
 * - Voice A/B: /voice-test?voice=marin|cedar  (default marin for PSTN clarity)
 * - Concurrency cap: MAX_ACTIVE_SESSIONS (default 25)
 * - TTFR logging
 * - Clean hangups + transcript POST to n8n
 */

const express = require("express");
const { twiml } = require("twilio");
const { WebSocketServer } = require("ws");
const url = require("url");

const app = express();
app.use(express.urlencoded({ extended: false }));

// ===== ENV / CONFIG =====
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN;

const TWILIO_NUMBER = process.env.TWILIO_NUMBER || "";
const MY_MOBILE = process.env.MY_MOBILE || "+447450308491";

const N8N_MOBILE_STATUS_URL = process.env.N8N_MOBILE_STATUS_URL || "";       // optional
const N8N_AGENT_TRANSCRIPT_URL = process.env.N8N_AGENT_TRANSCRIPT_URL || ""; // optional

// Hang-up behaviour
const END_CALL_AFTER_SILENCE_MS = Number(process.env.END_CALL_AFTER_SILENCE_MS || 45000); // 45s
const MAX_CALL_DURATION_MS      = Number(process.env.MAX_CALL_DURATION_MS || 480000);     // 8 min
const MIN_BRIDGE_SECONDS        = Number(process.env.MIN_BRIDGE_SECONDS || 3);            // treat <3s as "not handled"

// Concurrency cap (per instance)
let ACTIVE_SESSIONS = 0;
const MAX_ACTIVE_SESSIONS = Number(process.env.MAX_ACTIVE_SESSIONS || 25);

// Twilio REST client (for server-initiated hangup; optional)
const twilioClient =
  TWILIO_ACCOUNT_SID && TWILIO_AUTH_TOKEN
    ? require("twilio")(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN)
    : null;

// ===== Helpers =====
function isE164(num) { return typeof num === "string" && /^\+[1-9]\d{6,14}$/.test(num.trim()); }
function chooseCallerId(from) { return isE164(from) ? from.trim() : TWILIO_NUMBER; }

// ===== Inbound flow =====

// 1) Inbound call: dial your mobile with press-1; fallback if not bridged
app.post("/voice", (req, res) => {
  const originalFrom = (req.body.From || req.query.From || "").trim();
  const callerIdForLegs = chooseCallerId(originalFrom);

  const vr = new twiml.VoiceResponse();
  const dial = vr.dial({
    callerId: callerIdForLegs,
    timeout: 20,
    action: `/fallback?origFrom=${encodeURIComponent(originalFrom)}`,
    answerOnBridge: true,
  });

  const numberOpts = { url: "/screen" };
  if (N8N_MOBILE_STATUS_URL) {
    const urlWithOrig = `${N8N_MOBILE_STATUS_URL}${
      N8N_MOBILE_STATUS_URL.includes("?") ? "&" : "?"
    }origFrom=${encodeURIComponent(originalFrom)}`;
    numberOpts.statusCallback = urlWithOrig;
    numberOpts.statusCallbackEvent = "completed";
    numberOpts.statusCallbackMethod = "POST";
  }

  dial.number(numberOpts, MY_MOBILE);
  res.type("text/xml").send(vr.toString());
});

// 1a) Press-1 screening
app.post("/screen", (req, res) => {
  const vr = new twiml.VoiceResponse();
  const g = vr.gather({ numDigits: 1, timeout: 4, action: "/screen/handle", method: "POST" });
  g.say("Inbound business call. Press 1 to accept.");
  vr.redirect("/screen/timeout");
  res.type("text/xml").send(vr.toString());
});
app.post("/screen/handle", (req, res) => {
  const vr = new twiml.VoiceResponse();
  if ((req.body.Digits || "") === "1") vr.say("Connecting.");
  else vr.hangup();
  res.type("text/xml").send(vr.toString());
});
app.post("/screen/timeout", (req, res) => {
  const vr = new twiml.VoiceResponse();
  vr.hangup();
  res.type("text/xml").send(vr.toString());
});

// 2) Fallback to voice agent via bidirectional Media Stream
app.post("/fallback", (req, res) => {
  const status = (req.body.DialCallStatus || req.query.DialCallStatus || "").toLowerCase();
  const durStr = (req.body.DialCallDuration || req.query.DialCallDuration || "0").trim();
  const dur = Number.isFinite(parseInt(durStr, 10)) ? parseInt(durStr, 10) : 0;

  const handledByYou = status === "completed" && dur >= MIN_BRIDGE_SECONDS;
  const vr = new twiml.VoiceResponse();

  // Concurrency guard
  if (!handledByYou && ACTIVE_SESSIONS >= MAX_ACTIVE_SESSIONS) {
    const busy = new twiml.VoiceResponse();
    busy.say("Sorry, all lines are busy right now. Please try again shortly.");
    return res.type("text/xml").send(busy.toString());
  }

  if (handledByYou) {
    vr.hangup();
    return res.type("text/xml").send(vr.toString());
  }

  const host = req.headers.host;
  const baseParams = new URLSearchParams({
    callSid: (req.body.CallSid || req.query.CallSid || "").trim(),
    from: (req.body.From || req.query.From || "").trim(),
    to: (req.body.To || req.query.To || "").trim(),
  }).toString();

  const voiceParam = (req.query.voice || "").toLowerCase();
  const streamUrl = `wss://${host}/media-stream?${baseParams}${voiceParam ? `&voice=${encodeURIComponent(voiceParam)}` : ""}`;

  const connect = vr.connect();
  connect.stream({ url: streamUrl });
  res.type("text/xml").send(vr.toString());
});

// Optional: Bot-only number (skips press-1)
app.post("/voice-test", (req, res) => {
  const vr = new twiml.VoiceResponse();
  const host = req.headers.host;
  const baseParams = new URLSearchParams({
    callSid: (req.body.CallSid || "").trim(),
    from: (req.body.From || "").trim(),
    to: (req.body.To || "").trim(),
  }).toString();
  const voiceParam = (req.query.voice || "").toLowerCase();
  const streamUrl = `wss://${host}/media-stream?${baseParams}${voiceParam ? `&voice=${encodeURIComponent(voiceParam)}` : ""}`;

  const connect = vr.connect();
  connect.stream({ url: streamUrl });
  res.type("text/xml").send(vr.toString());
});

// Healthcheck
app.get("/health", (_req, res) => res.json({ ok: true }));

// ===== WS bridge: Twilio Media Stream <-> OpenAI Realtime =====
const server = app.listen(process.env.PORT || 3000, () => {
  console.log("✅ Server running");
});

// perMessageDeflate OFF + 15s ping
const wss = new WebSocketServer({ server, path: "/media-stream", perMessageDeflate: false });

wss.on("connection", async (ws, req) => {
  if (!OPENAI_API_KEY) { console.error("❌ Missing OPENAI_API_KEY"); ws.close(); return; }

  const pingIv = setInterval(() => { if (ws.readyState === ws.OPEN) { try { ws.ping(); } catch {} } }, 15000);
  ws.on("close", () => clearInterval(pingIv));

  const u = url.parse(req.url, true);
  const callSid = u.query.callSid || "";
  const from     = u.query.from || "";
  const to       = u.query.to   || "";
  const voice    = (u.query.voice || process.env.REALTIME_VOICE || "marin").toLowerCase(); // default marin

  let ended = false;
  let tStart = 0, tFirst = 0;

  // Hangup helpers
  async function endCall({ reason = "normal" } = {}) {
    if (ended) return; ended = true;
    try {
      if (twilioClient && callSid) await twilioClient.calls(callSid).update({ status: "completed" });
    } catch (e) { console.error("End call error:", e?.message || e); }
    finally {
      try { ws.close(); } catch {}
      try { await session.close(); } catch {}
      ACTIVE_SESSIONS = Math.max(0, ACTIVE_SESSIONS - 1);
      console.log(`☎️  Call ${callSid} ended (${reason}). Active: ${ACTIVE_SESSIONS}`);
    }
  }

  let silenceTimer = null;
  function resetSilenceTimer() {
    if (!END_CALL_AFTER_SILENCE_MS) return;
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(() => endCall({ reason: "silence_timeout" }), END_CALL_AFTER_SILENCE_MS);
  }
  const hardCapTimer = setTimeout(() => endCall({ reason: "max_duration" }), MAX_CALL_DURATION_MS);

  try {
    const { TwilioRealtimeTransportLayer } = await import("@openai/agents-extensions");
    const { RealtimeAgent, RealtimeSession } = await import("@openai/agents-realtime");

    const transport = new TwilioRealtimeTransportLayer({ twilioWebSocket: ws });

    // Minimal prompt (optionally append slower speech)
    const baseInstructions = "Speak with a natural British accent and UK phrasing. Keep replies brief.";
    const instructions = process.env.SLOW_SPEECH ? `${baseInstructions} Speak a little slower than normal.` : baseInstructions;

    const agent = new RealtimeAgent({ name: "Phone Agent", instructions });

    const session = new RealtimeSession(agent, {
      transport,
      model: "gpt-realtime",
      voice,
      config: {
        turnDetection: { type: "server_vad" },
        inputAudioTranscription: { model: "gpt-4o-mini-transcribe" }
      }
    });

    // Lightweight transcript + TTFR
    const transcript = { caller: [], assistant: [] };
    const startedAt = new Date().toISOString();

    transport.on("*", (evt) => {
      if (evt.type === "twilio_message") {
        const ev = evt.data?.event;
        if (ev === "start") tStart = Date.now();
        if (ev === "media") resetSilenceTimer();
      }
    });

    session.on("*", (evt) => {
      if (evt?.type?.includes("input_audio_transcription") && (evt.text || evt.transcript)) {
        transcript.caller.push(evt.text || evt.transcript);
        resetSilenceTimer();
      }
      if (!tFirst && evt?.type === "response.completed") {
        tFirst = Date.now();
        console.log(`⏱️ TTFR(ms) ${callSid}:`, tFirst - tStart);
      }
      if (evt?.type === "response.completed") {
        const out = [];
        const outputs = evt.response?.output || evt.output || [];
        for (const item of outputs) {
          if (item?.content) for (const c of item.content) if (c?.type === "output_text" && c.text) out.push(c.text);
          if (item?.type === "output_text" && item.text) out.push(item.text);
        }
        if (out.length) transcript.assistant.push(out.join(" "));
      }
    });

    ACTIVE_SESSIONS++;
    console.log(`🔊 Realtime session connected for CallSid ${callSid} (voice=${voice}). Active: ${ACTIVE_SESSIONS}`);
    await session.connect({ apiKey: OPENAI_API_KEY });
    resetSilenceTimer();

    ws.on("close", async () => {
      clearTimeout(silenceTimer);
      clearTimeout(hardCapTimer);
      try { await session.close(); } catch {}
      if (!ended) await endCall({ reason: "ws_closed" });

      if (N8N_AGENT_TRANSCRIPT_URL) {
        const endedAt = new Date().toISOString();
        const payload = {
          callSid, from, to, startedAt, endedAt, transcript,
          combined_text: [
            ...transcript.caller.map(t => `Caller: ${t}`),
            ...transcript.assistant.map(t => `Agent: ${t}`)
          ].join("\n")
        };
        try {
          await fetch(N8N_AGENT_TRANSCRIPT_URL, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          });
        } catch (e) { console.error("Transcript POST error:", e?.message || e); }
      }
    });

    ws.on("error", async () => { try { await session.close(); } catch {} });

  } catch (err) {
    console.error("WS bridge error", err);
    try { ws.close(); } catch {}
  }
});

// 1) Inbound bot-only path will include ?voice if you add it to the webhook URL.
// 2) Set your Twilio number's Voice Region to IE1 (Ireland) in Console for EU-only media path.
// 3) Run this service on >=1 vCPU / 1–2GB in UK/IE/EU, no autosleep (stops stutter).
