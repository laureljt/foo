// Vercel serverless function: sends the sheet music pages and a prompt to Claude
// and returns Claude's text answer. Used when the page runs outside claude.ai.
//
// Environment variables (set them in Vercel > Project > Settings > Environment Variables):
//   ANTHROPIC_API_KEY  required - your Claude API key
//   APP_PASSWORD       optional - if set, visitors must enter it before Claude reads music
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic();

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

  const { prompt, images } = req.body || {};
  if (typeof prompt !== "string" || !prompt.trim()) {
    res.status(400).json({ error: "Missing prompt." });
    return;
  }
  const pages = Array.isArray(images) ? images.slice(0, 8) : [];

  try {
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

    if (msg.stop_reason === "refusal") {
      res.status(422).json({ error: "Claude declined to read this page." });
      return;
    }
    const text = msg.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    res.status(200).json({ text, truncated: msg.stop_reason === "max_tokens" });
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) {
      res.status(429).json({ error: "rate_limited" });
    } else if (err instanceof Anthropic.AuthenticationError) {
      res.status(500).json({ error: "The server's Claude API key is missing or wrong." });
    } else if (err instanceof Anthropic.APIError) {
      res.status(502).json({ error: `Claude API error: ${err.message}` });
    } else {
      res.status(500).json({ error: "Server error while reading the music." });
    }
  }
}
