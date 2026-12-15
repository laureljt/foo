// Vercel serverless function: sends the sheet music pages and a prompt to an AI model
// and returns its text answer. Used when the page runs outside claude.ai.
//
// Environment variables (Vercel > Project > Settings > Environment Variables):
//   GEMINI_API_KEY     Google Gemini API key (free tier available) - use Gemini
//   ANTHROPIC_API_KEY  Claude API key - use Claude
//   AI_PROVIDER        optional: "gemini" or "claude" when both keys are set (default: gemini)
//   GEMINI_MODEL       optional: Gemini model id (default: gemini-4-hydrogen)
//   GEMINI_THINKING    optional: low | medium | high (default: medium)
//   GEMINI_MAX_TOKENS  optional: answer size limit incl. thinking (default: 65536)
//   APP_PASSWORD       optional: visitors must enter it before the AI reads music
import Anthropic from "@anthropic-ai/sdk";
import { GoogleGenAI } from "@google/genai";

function provider() {
  const p = (process.env.AI_PROVIDER || "").toLowerCase();
  if (p === "claude" || p === "gemini") return p;
  if (process.env.GEMINI_API_KEY) return "gemini";
  if (process.env.ANTHROPIC_API_KEY) return "claude";
  return null;
}

// Gemini runs in background mode: the POST starts the job and returns its id right
// away, and the page polls GET /api/read?id=... until it finishes. That way Gemini
// can think as long as it needs without hitting Vercel's 5-minute request limit.
async function startGemini(prompt, pages, effort) {
  const ai = new GoogleGenAI({});
  const interaction = await ai.interactions.create({
    model: process.env.GEMINI_MODEL || "gemini-4-hydrogen",
    input: [
      ...pages.map((data) => ({ type: "image", data, mime_type: "image/jpeg" })),
      { type: "text", text: prompt },
    ],
    response_format: { type: "text", mime_type: "application/json" },
    generation_config: {
      thinking_level: effort || process.env.GEMINI_THINKING || "medium",
      max_output_tokens: Number(process.env.GEMINI_MAX_TOKENS) || 65536,
    },
    background: true,
  });
  console.log("gemini start", interaction.id, interaction.status);
  return interaction.id;
}

async function pollGemini(id) {
  const ai = new GoogleGenAI({});
  const it = await ai.interactions.get(id);
  const status = it.status;
  if (status === "queued" || status === "in_progress") {
    return { t: "running", status, chars: (it.output_text || "").length };
  }
  const why = (it.errors || []).map((e) => [e.code, e.message].filter(Boolean).join(": ")).join("; ");
  console.log("gemini", JSON.stringify({ id, status, why: why || undefined, usage: it.usage, chars: (it.output_text || "").length }));
  // The answer is in hand: remove the stored job from Google's servers.
  ai.interactions.delete(id).catch(() => {});
  if (status === "completed" || status === "incomplete" || status === "budget_exceeded" || status === "requires_continuation") {
    return { t: "done", text: it.output_text || "", truncated: status !== "completed", status };
  }
  return { t: "error", error: `Gemini stopped (${status})${why ? ": " + why.slice(0, 300) : "."}`, retry: status === "failed" };
}

async function askClaude(prompt, pages, send, effort) {
  const client = new Anthropic();
  const stream = client.beta.messages.stream({
    model: "claude-opus-5-5",
    max_tokens: 64000,
    output_config: { effort: effort || "high" },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    messages: [
      {
        role: "user",
        content: [
          ...pages.map((data) => ({
            type: "image",
            source: { type: "base64", media_type: "image/jpeg", data },
          })),
          { type: "text", text: prompt },
        ],
      },
    ],
  });
  stream.on("text", (delta) => send({ t: "delta", text: delta }));
  stream.on("thinking", () => send({ t: "thinking" }));
  const msg = await stream.finalMessage();
  console.log("claude", JSON.stringify({ stop: msg.stop_reason, usage: msg.usage }));
  if (msg.stop_reason === "refusal") {
    const e = new Error("Claude declined to read this page.");
    e.status = 422;
    throw e;
  }
  const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  return { text, truncated: msg.stop_reason === "max_tokens" };
}

function explain(err, name) {
  const status = err.status || err.code;
  // Gemini puts the readable reason in a JSON body; Claude in err.message.
  let detail = String(err.message || err);
  try {
    const b = typeof err.body === "string" ? JSON.parse(err.body) : null;
    const e = (Array.isArray(b) ? b[0] : b)?.error;
    if (e?.message) detail = e.message;
    if (JSON.stringify(e || {}).includes("API_KEY_INVALID")) detail = "API_KEY_INVALID";
  } catch {}
  console.log("error", name, status, detail.slice(0, 300));
  if (status === 429) return { error: "rate_limited", code: "rate_limited" };
  if (status === 401 || status === 403 || detail === "API_KEY_INVALID") return { error: `The server's ${name} API key is missing or wrong.` };
  if (status === 422) return { error: err.message };
  return { error: `${name} API error: ${detail.slice(0, 300)}` };
}

export default async function handler(req, res) {
  const want = process.env.APP_PASSWORD;
  if (want && req.headers["x-app-password"] !== want) {
    res.status(401).json({ error: "password" });
    return;
  }
  const which = provider();
  if (!which) {
    res.status(500).json({ error: "No AI key is set on the server. Add GEMINI_API_KEY or ANTHROPIC_API_KEY in Vercel." });
    return;
  }
  const name = which === "gemini" ? "Gemini" : "Claude";

  // Poll a background Gemini job.
  if (req.method === "GET") {
    const id = String(req.query?.id || "");
    if (!id || which !== "gemini") {
      res.status(400).json({ error: "Missing job id." });
      return;
    }
    try {
      res.status(200).json(await pollGemini(id));
    } catch (err) {
      res.status(200).json({ t: "error", ...explain(err, name) });
    }
    return;
  }
  if (req.method !== "POST") {
    res.status(405).json({ error: "Use POST." });
    return;
  }
  const { prompt, images } = req.body || {};
  const effort = ["low", "medium", "high"].includes(req.body?.effort) ? req.body.effort : undefined;
  if (typeof prompt !== "string" || !prompt.trim()) {
    res.status(400).json({ error: "Missing prompt." });
    return;
  }
  const pages = Array.isArray(images) ? images.slice(0, 8) : [];

  if (which === "gemini") {
    try {
      const id = await startGemini(prompt, pages, effort);
      res.status(200).json({ t: "background", provider: which, id });
    } catch (err) {
      const e = explain(err, name);
      res.status(e.code === "rate_limited" ? 429 : 502).json(e);
    }
    return;
  }

  // Claude: stream progress as newline-delimited JSON so the page can show it live.
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  const send = (o) => res.write(JSON.stringify(o) + "\n");
  send({ t: "start", provider: which });
  const ping = setInterval(() => send({ t: "ping" }), 10000);
  try {
    const out = await askClaude(prompt, pages, send, effort);
    send({ t: "done", truncated: out.truncated, status: out.status || null });
  } catch (err) {
    send({ t: "error", ...explain(err, name) });
  } finally {
    clearInterval(ping);
    res.end();
  }
}
