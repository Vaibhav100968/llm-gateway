import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import Fastify, { LogController, type FastifyReply, type FastifyRequest } from "fastify";
import { costUsd } from "../shared/catalog.js";
import type { CacheOutcome } from "../shared/events.js";
import { findClient, type Client } from "./auth.js";
import type { Lookup, ResponseCache } from "./cache.js";
import type { Metrics } from "./metrics.js";
import type { WorkerPool } from "./pool.js";
import type { Publisher } from "./publisher.js";
import type { Router } from "./router.js";
import { chatRequestSchema, GatewayError, type ChatRequest, type StreamPart, type Usage } from "./types.js";

export interface Deps {
  logLevel: string;
  keys: Map<string, Client> | null;
  defaultLimit: { rps: number; burst: number };
  limiter: (client: Client) => Promise<{ ok: boolean; retryAfterS: number }>;
  cache: ResponseCache | null;
  pool: WorkerPool;
  router: Router;
  metrics: Metrics;
  publisher: Publisher;
  /** False during startup and shutdown, so Kubernetes sends traffic elsewhere. */
  isReady: () => boolean;
}

/** What we learn while serving one request. Becomes the metrics, the log line and the Kafka event. */
interface Trace {
  id: string; start: number; client: string; requestedModel: string;
  cache: CacheOutcome; provider: string; model: string;
  usage: Usage; estimated: boolean; fallbacks: number;
  queueMs: number; overheadMs: number; ttftMs: number; incomplete: boolean;
}

const guessTokens = (text: string) => Math.ceil(text.length / 4);
const CLIENT_GONE = new Error("client disconnected");

export function buildApp(d: Deps) {
  const app = Fastify({
    logger: { level: d.logLevel },
    logController: new LogController({ disableRequestLogging: true }), // we write one richer line per request ourselves
    genReqId: () => randomUUID(),
    bodyLimit: 4 * 1024 * 1024,
  });

  app.get("/healthz", async () => ({ ok: true }));
  app.get("/readyz", async (_req, reply) => (d.isReady() ? { ready: true } : reply.code(503).send({ ready: false })));
  app.get("/metrics", async (_req, reply) => reply.type(d.metrics.registry.contentType).send(await d.metrics.registry.metrics()));
  app.post("/v1/chat/completions", (req, reply) => handleChat(d, req, reply));
  app.setErrorHandler((err, _req, reply) => sendError(reply, err));
  return app;
}

function toGatewayError(err: unknown): GatewayError {
  if (err instanceof GatewayError) return err;
  const status = (err as { statusCode?: number }).statusCode; // fastify body errors
  if (status && status < 500) return new GatewayError(status, "invalid_request", (err as Error).message);
  return new GatewayError(500, "internal_error", "Internal gateway error");
}

function sendError(reply: FastifyReply, raw: unknown) {
  const err = toGatewayError(raw);
  if (err.status === 500) reply.log.error({ err: raw }, "unhandled error");
  if (err.retryAfterS) reply.header("retry-after", String(err.retryAfterS));
  return reply.code(err.status).send({ error: { message: err.message, type: err.code, code: err.code } });
}

async function handleChat(d: Deps, request: FastifyRequest, reply: FastifyReply) {
  const start = performance.now();
  const since = () => performance.now() - start;

  const client = d.keys
    ? findClient(d.keys, request.headers.authorization)
    : { name: "anonymous", ...d.defaultLimit };
  if (!client) {
    d.metrics.rejected.inc({ reason: "auth" });
    return sendError(reply, new GatewayError(401, "invalid_api_key", "Missing or unknown gateway key"));
  }

  const parsed = chatRequestSchema.safeParse(request.body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    return sendError(reply, new GatewayError(400, "invalid_request", `${issue.path.join(".") || "body"}: ${issue.message}`));
  }
  const body = parsed.data;
  if (body.messages.at(-1)!.role !== "user") {
    return sendError(reply, new GatewayError(400, "invalid_request", "The last message must have role user"));
  }

  const trace: Trace = {
    id: request.id, start, client: client.name, requestedModel: body.model, cache: "bypass", provider: "none", model: "none",
    usage: { promptTokens: 0, completionTokens: 0 }, estimated: false,
    fallbacks: 0, queueMs: 0, overheadMs: 0, ttftMs: 0, incomplete: false,
  };

  // Stop paying for tokens nobody will read.
  const gone = new AbortController();
  reply.raw.on("close", () => { if (!reply.raw.writableFinished) gone.abort(CLIENT_GONE); });

  let status = 200;
  let failure: unknown;
  let release: (() => void) | undefined;
  let lookup: Lookup = {};
  let savedUsd = 0;
  const useCache = d.cache !== null && request.headers["x-gateway-cache"] !== "off";

  try {
    d.router.chainFor(body); // unknown model: fail before spending anything on it

    // Redis trouble must not take the gateway down, so both uses of it fail open.
    const limit = await d.limiter(client).catch(redisFailed(d, request, "ratelimit"));
    if (limit && !limit.ok) {
      d.metrics.rejected.inc({ reason: "rate_limited" });
      throw new GatewayError(429, "rate_limited", `Rate limit is ${client.rps} requests/s`, limit.retryAfterS);
    }
    if (useCache) {
      trace.cache = "miss";
      lookup = (await d.cache!.lookup(client.name, body).catch(redisFailed(d, request, "lookup"))) ?? {};
    }

    let parts: AsyncIterable<StreamPart>;
    if (lookup.hit) {
      const { hit } = lookup;
      Object.assign(trace, { cache: hit.kind, provider: hit.provider, model: hit.model, overheadMs: since() });
      savedUsd = costUsd(hit.model, hit.usage.promptTokens, hit.usage.completionTokens);
      parts = replay(hit.text);
    } else {
      const beforeQueue = since();
      release = await d.pool.acquire(gone.signal).catch((err: unknown) => {
        if (err instanceof GatewayError) d.metrics.rejected.inc({ reason: err.code });
        throw err;
      });
      trace.queueMs = since() - beforeQueue;
      trace.overheadMs = beforeQueue;
      const routed = await d.router.route(body, gone.signal);
      Object.assign(trace, { provider: routed.provider, model: routed.model, fallbacks: routed.fallbacks });
      parts = routed.parts;
    }

    const headers: Record<string, string> = {
      "x-request-id": trace.id, "x-gateway-cache": trace.cache, "x-gateway-provider": trace.provider, "x-gateway-model": trace.model,
      ...(lookup.hit && { "x-gateway-similarity": lookup.hit.similarity.toFixed(4) }),
    };
    const { text, finish, usage } = body.stream
      ? await sendStream(reply, headers, body, trace, parts, since)
      : await sendJson(reply, headers, trace, parts, since, lookup.hit?.usage);

    if (!lookup.hit) {
      trace.usage = usage ?? { promptTokens: guessTokens(promptText(body)), completionTokens: guessTokens(text) };
      trace.estimated = !usage;
      // A cut-off or refused answer is not worth serving twice.
      if (useCache && finish === "stop" && text) {
        d.cache!.store(client.name, body, { text, model: trace.model, provider: trace.provider, usage: trace.usage }, lookup.vector)
          .catch(redisFailed(d, request, "store"));
      }
    }
  } catch (err) {
    failure = err;
    trace.incomplete = reply.raw.headersSent;
    if (gone.signal.aborted) status = 499; // nginx's code for "client went away"
    else if (reply.raw.headersSent) status = 502;
    else { status = toGatewayError(err).status; await sendError(reply, err); }
    if (err instanceof BrokenStream) {
      trace.estimated = true;
      trace.usage = { promptTokens: guessTokens(promptText(body)), completionTokens: guessTokens(err.partial) };
    }
  } finally {
    release?.();
    record(d, request, trace, status, savedUsd, since(), failure);
  }
  return reply;
}

const promptText = (b: ChatRequest) => b.messages.map((m) => m.content).join("\n");

const redisFailed = (d: Deps, request: FastifyRequest, op: string) => (err: unknown): undefined => {
  d.metrics.redisErrors.inc({ op });
  request.log.warn({ op, err: (err as Error).message }, "redis failed, continuing without it");
};

/** The provider died, or the client left, after part of the answer existed. */
class BrokenStream extends Error {
  constructor(readonly partial: string, cause: unknown) { super("stream broke midway", { cause }); }
}

async function* replay(text: string): AsyncIterable<StreamPart> {
  for (const chunk of text.match(/[\s\S]{1,64}/g) ?? []) yield { type: "text", text: chunk };
  yield { type: "end", finish: "stop" };
}

interface Sent { text: string; finish: string; usage?: Usage }

const usageJson = (u: Usage) => ({
  prompt_tokens: u.promptTokens, completion_tokens: u.completionTokens, total_tokens: u.promptTokens + u.completionTokens,
});

async function sendJson(
  reply: FastifyReply, headers: Record<string, string>, trace: Trace, parts: AsyncIterable<StreamPart>, since: () => number, cachedUsage?: Usage,
): Promise<Sent> {
  const sent: Sent = { text: "", finish: "stop" };
  try {
    for await (const part of parts) {
      trace.ttftMs ||= since();
      if (part.type === "text") sent.text += part.text;
      else { sent.finish = part.finish; sent.usage = part.usage; }
    }
  } catch (err) {
    // Nothing went out yet, so the client can still get a clean error status.
    if (reply.raw.destroyed) throw new BrokenStream(sent.text, err);
    throw new GatewayError(502, "provider_stream_failed", "The provider failed partway through the answer");
  }
  const usage = cachedUsage ?? sent.usage;
  await reply.headers(headers).send({
    id: `chatcmpl-${trace.id}`, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: trace.model,
    choices: [{ index: 0, message: { role: "assistant", content: sent.text }, finish_reason: sent.finish }],
    ...(usage && { usage: usageJson(usage) }),
  });
  return sent;
}

async function sendStream(
  reply: FastifyReply, headers: Record<string, string>, body: ChatRequest, trace: Trace, parts: AsyncIterable<StreamPart>, since: () => number,
): Promise<Sent> {
  reply.hijack(); // from here we write to the socket ourselves
  const raw = reply.raw;
  raw.writeHead(200, { ...headers, "content-type": "text/event-stream", "cache-control": "no-cache", "x-accel-buffering": "no" });
  const base = { id: `chatcmpl-${trace.id}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: trace.model };
  const chunk = (delta: object, finish: string | null) => write(raw, { ...base, choices: [{ index: 0, delta, finish_reason: finish }] });

  const sent: Sent = { text: "", finish: "stop" };
  try {
    await chunk({ role: "assistant", content: "" }, null);
    for await (const part of parts) {
      trace.ttftMs ||= since();
      if (part.type === "text") { sent.text += part.text; await chunk({ content: part.text }, null); }
      else { sent.finish = part.finish; sent.usage = part.usage; }
    }
    await chunk({}, sent.finish);
    if (body.stream_options?.include_usage && sent.usage) await write(raw, { ...base, choices: [], usage: usageJson(sent.usage) });
    raw.end("data: [DONE]\n\n");
    return sent;
  } catch (err) {
    // Half an answer is already on screen. Say so, and leave out [DONE] so it can't pass for a full one.
    if (!raw.destroyed) raw.end(`data: ${JSON.stringify({ error: { message: "The provider failed partway through the answer", type: "provider_stream_failed" } })}\n\n`);
    throw new BrokenStream(sent.text, err);
  }
}

/** Waits when the client reads slower than the model writes, so chunks don't pile up in our memory. */
async function write(raw: ServerResponse, data: object) {
  if (raw.destroyed) throw CLIENT_GONE;
  if (!raw.write(`data: ${JSON.stringify(data)}\n\n`)) {
    const stop = new AbortController();
    try {
      await Promise.race([once(raw, "drain", { signal: stop.signal }), once(raw, "close", { signal: stop.signal })]);
    } finally { stop.abort(); }
  }
}

function record(d: Deps, request: FastifyRequest, t: Trace, status: number, savedUsd: number, latencyMs: number, failure: unknown) {
  const m = d.metrics;
  const { model, cache } = t;
  const hit = cache === "exact" || cache === "semantic";
  const cost = hit ? 0 : costUsd(model, t.usage.promptTokens, t.usage.completionTokens);
  m.requests.inc({ model, cache, status: String(status) });
  if (status === 200) {
    m.duration.observe({ model, cache }, latencyMs / 1000);
    m.ttft.observe({ model, cache }, t.ttftMs / 1000);
    m.overhead.observe(t.overheadMs / 1000);
    if (!hit) m.queueWait.observe(t.queueMs / 1000);
  }
  if (!hit && t.usage.completionTokens + t.usage.promptTokens > 0) {
    m.tokens.inc({ model, kind: "prompt" }, t.usage.promptTokens);
    m.tokens.inc({ model, kind: "completion" }, t.usage.completionTokens);
    m.cost.inc({ model }, cost);
  }
  if (savedUsd) m.saved.inc({ model }, savedUsd);

  const cause = failure instanceof Error ? (failure.cause instanceof Error ? failure.cause.message : failure.message) : undefined;
  request.log[status >= 500 ? "warn" : "info"]({
    client: t.client, model, provider: t.provider, cache, status, fallbacks: t.fallbacks,
    latencyMs: Math.round(latencyMs), ttftMs: Math.round(t.ttftMs), queueMs: Math.round(t.queueMs),
    overheadMs: +t.overheadMs.toFixed(2), costUsd: cost, ...(cause && { error: cause }),
  }, "request");

  d.publisher.publish({
    id: t.id, ts: Date.now(), client: t.client, requestedModel: t.requestedModel, provider: t.provider, model, cache, status,
    incomplete: t.incomplete, promptTokens: t.usage.promptTokens, completionTokens: t.usage.completionTokens, estimated: t.estimated,
    costUsd: cost, savedUsd, latencyMs, ttftMs: t.ttftMs, fallbacks: t.fallbacks,
  });
}
