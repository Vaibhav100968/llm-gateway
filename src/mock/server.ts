/**
 * A stand-in for both providers that speaks their real wire formats, so the
 * gateway runs its real SDK code against it. For tests, demos and load tests.
 *
 * Change behaviour live: POST /admin/anthropic or /admin/openai with any of
 *   { "mode": "ok" | "down" | "hang" | "die_midway", "failRate": 0.2, "ttftMs": 400, "tokenMs": 10, "tokens": 60 }
 */
import Fastify, { type FastifyReply } from "fastify";

type Mode = "ok" | "down" | "hang" | "die_midway";
const env = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const knobs = () => ({
  mode: "ok" as Mode, failRate: 0,
  ttftMs: env("MOCK_TTFT_MS", 400),
  // Real latency has a long tail. This adds an exponential delay with this mean.
  jitterMs: env("MOCK_JITTER_MS", 150),
  tokenMs: env("MOCK_TOKEN_MS", 10),
  tokens: env("MOCK_TOKENS", 60),
});
const state = { anthropic: knobs(), openai: knobs() };
const stats = { anthropic: 0, openai: 0, promptTokens: 0, completionTokens: 0 };

const WORDS = "this is a canned answer from the mock provider used for local tests and load runs ".split(/(?<= )/);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tokensIn = (messages: { content: string }[]) => Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4);

/** Runs the shared timing and failure script. The callbacks write one provider's wire format. */
async function run(who: "anthropic" | "openai", reply: FastifyReply, wire: { open: () => string; token: (t: string) => string; close: (n: number) => string }, promptTokens: number) {
  const k = state[who];
  stats[who]++;
  if (k.mode === "down" || Math.random() < k.failRate) {
    return reply.code(503).send({ type: "error", error: { type: "overloaded_error", message: "mock outage" } });
  }
  reply.hijack();
  const raw = reply.raw;
  if (k.mode === "hang") return;
  await sleep(k.ttftMs - k.jitterMs * Math.log(1 - Math.random()));
  raw.writeHead(200, { "content-type": "text/event-stream" });
  raw.write(wire.open());
  // Timers fire late under load. Pacing against the clock keeps the mock's speed constant.
  const start = performance.now();
  for (let i = 0; i < k.tokens; i++) {
    if (raw.destroyed) return;
    if (k.mode === "die_midway" && i === Math.floor(k.tokens / 2)) return raw.destroy();
    raw.write(wire.token(WORDS[i % WORDS.length]!));
    const wait = start + (i + 1) * k.tokenMs - performance.now();
    if (wait > 1) await sleep(wait);
  }
  stats.promptTokens += promptTokens;
  stats.completionTokens += k.tokens;
  raw.end(wire.close(k.tokens));
}

const app = Fastify({ logger: false });
app.get("/healthz", async () => ({ ok: true }));
app.get("/admin/stats", async () => stats);
app.post("/admin/reset", async () => {
  Object.assign(state, { anthropic: knobs(), openai: knobs() });
  return Object.assign(stats, { anthropic: 0, openai: 0, promptTokens: 0, completionTokens: 0 });
});
app.post<{ Params: { who: string }; Body: object }>("/admin/:who", async (req, reply) => {
  const { who } = req.params;
  if (who !== "anthropic" && who !== "openai") return reply.code(404).send({ error: "unknown provider" });
  return Object.assign(state[who], req.body);
});

app.post<{ Body: { model: string; messages: { content: string }[] } }>("/v1/chat/completions", (req, reply) => {
  const { model, messages } = req.body;
  const n = tokensIn(messages);
  const data = (o: object) => `data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", created: 0, model, ...o })}\n\n`;
  const choice = (delta: object, finish_reason: string | null = null) => data({ choices: [{ index: 0, delta, finish_reason }] });
  return run("openai", reply, {
    open: () => choice({ role: "assistant", content: "" }),
    token: (t) => choice({ content: t }),
    close: (c) => choice({}, "stop") + data({ choices: [], usage: { prompt_tokens: n, completion_tokens: c, total_tokens: n + c } }) + "data: [DONE]\n\n",
  }, n);
});

app.post<{ Body: { model: string; system?: string; messages: { content: string }[] } }>("/v1/messages", (req, reply) => {
  const { model, messages, system } = req.body;
  const n = tokensIn(messages) + Math.ceil((system?.length ?? 0) / 4);
  const ev = (type: string, o: object = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`;
  return run("anthropic", reply, {
    open: () =>
      ev("message_start", { message: { id: "msg_mock", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: n, output_tokens: 1 } } }) +
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    token: (t) => ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: t } }),
    close: (c) =>
      ev("content_block_stop", { index: 0 }) +
      ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: c } }) + ev("message_stop"),
  }, n);
});

await app.listen({ port: env("PORT", 4000), host: "0.0.0.0" });
console.log("mock providers listening");
process.on("SIGTERM", () => process.exit(0));
