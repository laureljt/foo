// Vercel serverless function: sends the sheet music pages and a prompt to an AI model
// and returns its text answer. Used when the page runs outside claude.ai.
//
// Environment variables (Vercel > Project > Settings > Environment Variables):
//   GEMINI_API_KEY     Google Gemini API key (free tier available) - use Gemini
//   ANTHROPIC_API_KEY  Claude API key - use Claude
//   AI_PROVIDER        optional: "gemini" or "claude" when both keys are set (default: gemini)
//   GEMINI_MODEL       optional: Gemini model id (default: gemini-3.8-flash)
//   GEMINI_THINKING    optional: low | medium | high (default: low)
//   GEMINI_MAX_TOKENS  optional: answer size limit incl. thinking (default: 32768)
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

async function askGemini(prompt, pages, send) {
  const ai = new GoogleGenAI({});
  const stream = await ai.interactions.create({
    model: process.env.GEMINI_MODEL || "gemini-3.8-flash",
    input: [
      ...pages.map((data) => ({ type: "image", data, mime_type: "image/jpeg" })),
      { type: "text", text: prompt },
    ],
    response_format: { type: "text", mime_type: "application/json" },
    // Thinking tokens count toward max_output_tokens and take time; Vercel stops a
    // request after 5 minutes. Low thinking keeps a two-page hymn well inside that.
    generation_config: {
      thinking_level: process.env.GEMINI_THINKING || "low",
      max_output_tokens: Number(process.env.GEMINI_MAX_TOKENS) || 32768,
    },
    store: false,
    stream: true,
  });
  let text = "", status, usage;
  for await (const ev of stream) {
    if (ev.event_type === "step.delta") {
      if (ev.delta?.type === "text" && ev.delta.text) {
        text += ev.delta.text;
        send({ t: "delta", text: ev.delta.text });
      } else if (ev.delta?.type === "thought_summary" || ev.delta?.type === "thought_signature" || ev.delta?.type === "thought") {
        send({ t: "thinking" });
      }
      if (ev.metadata?.total_usage) usage = ev.metadata.total_usage;
    } else if (ev.event_type === "interaction.completed") {
      status = ev.interaction?.status;
      if (ev.interaction?.usage) usage = ev.interaction.usage;
    } else if (ev.event_type === "error") {
      throw Object.assign(new Error(ev.error?.message || "Gemini stopped with an error."), { status: ev.error?.code });
    }
  }
  // Shows up in Vercel > Logs for each request.
  console.log("gemini", JSON.stringify({ status, usage, chars: text.length }));
  return { text, truncated: ["incomplete", "budget_exceeded", "requires_continuation"].includes(status), status };
}

async function askClaude(prompt, pages, send) {
  const client = new Anthropic();
  const stream = client.beta.messages.stream({
    model: "claude-opus-5-5",
    max_tokens: 64000,
    output_config: { effort: "high" },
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

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Use POST." });
    return;
  }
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
  const { prompt, images } = req.body || {};
  if (typeof prompt !== "string" || !prompt.trim()) {
    res.status(400).json({ error: "Missing prompt." });
    return;
  }
  const pages = Array.isArray(images) ? images.slice(0, 8) : [];

  // Stream progress as newline-delimited JSON so the page can show it live.
  res.statusCode = 200;
  res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("X-Accel-Buffering", "no");
  const send = (o) => res.write(JSON.stringify(o) + "\n");
  send({ t: "start", provider: which });
  const ping = setInterval(() => send({ t: "ping" }), 10000);
  const name = which === "gemini" ? "Gemini" : "Claude";
  try {
    const out = which === "gemini" ? await askGemini(prompt, pages, send) : await askClaude(prompt, pages, send);
    send({ t: "done", truncated: out.truncated, status: out.status || null });
  } catch (err) {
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
    let msg;
    if (status === 429) msg = "rate_limited";
    else if (status === 401 || status === 403 || detail === "API_KEY_INVALID") msg = `The server's ${name} API key is missing or wrong.`;
    else if (status === 422) msg = err.message;
    else msg = `${name} API error: ${detail.slice(0, 300)}`;
    send({ t: "error", error: msg, code: status === 429 ? "rate_limited" : undefined });
  } finally {
    clearInterval(ping);
    res.end();
  }
}
