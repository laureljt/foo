// Vercel serverless function: sends the sheet music pages and a prompt to an AI model
// and returns its text answer. Used when the page runs outside claude.ai.
//
// Environment variables (Vercel > Project > Settings > Environment Variables):
//   GEMINI_API_KEY     Google Gemini API key (free tier available) - use Gemini
//   ANTHROPIC_API_KEY  Claude API key - use Claude
//   AI_PROVIDER        optional: "gemini" or "claude" when both keys are set (default: gemini)
//   GEMINI_MODEL       optional: Gemini model id (default: gemini-3.8-flash)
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

async function askGemini(prompt, pages) {
  const ai = new GoogleGenAI({});
  const interaction = await ai.interactions.create({
    model: process.env.GEMINI_MODEL || "gemini-3.8-flash",
    input: [
      ...pages.map((data) => ({ type: "image", data, mime_type: "image/jpeg" })),
      { type: "text", text: prompt },
    ],
    response_format: { type: "text", mime_type: "application/json" },
    // Thinking tokens count toward max_output_tokens, so keep thinking at medium
    // and leave plenty of room for the written-out notes.
    generation_config: {
      thinking_level: process.env.GEMINI_THINKING || "medium",
      max_output_tokens: Number(process.env.GEMINI_MAX_TOKENS) || 65536,
    },
    store: false,
  });
  // Shows up in Vercel > Logs for each request.
  console.log("gemini", JSON.stringify({ status: interaction.status, usage: interaction.usage, chars: (interaction.output_text || "").length }));
  return {
    text: interaction.output_text || "",
    truncated: ["incomplete", "budget_exceeded", "requires_continuation"].includes(interaction.status),
    status: interaction.status,
  };
}

async function askClaude(prompt, pages) {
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

  try {
    const out = which === "gemini" ? await askGemini(prompt, pages) : await askClaude(prompt, pages);
    res.status(200).json({ ...out, provider: which });
  } catch (err) {
    const status = err.status || err.code;
    const name = which === "gemini" ? "Gemini" : "Claude";
    // Gemini puts the readable reason in a JSON body; Claude in err.message.
    let detail = String(err.message || err);
    try {
      const b = typeof err.body === "string" ? JSON.parse(err.body) : null;
      const e = (Array.isArray(b) ? b[0] : b)?.error;
      if (e?.message) detail = e.message;
      if (JSON.stringify(e || {}).includes("API_KEY_INVALID")) detail = "API_KEY_INVALID";
    } catch {}
    if (status === 429) res.status(429).json({ error: "rate_limited" });
    else if (status === 401 || status === 403 || detail === "API_KEY_INVALID")
      res.status(500).json({ error: `The server's ${name} API key is missing or wrong.` });
    else if (status === 422) res.status(422).json({ error: err.message });
    else res.status(502).json({ error: `${name} API error: ${detail.slice(0, 300)}` });
  }
}
