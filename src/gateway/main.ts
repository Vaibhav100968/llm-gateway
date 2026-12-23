import { buildApp } from "./app.js";
import { parseKeys } from "./auth.js";
import { ResponseCache } from "./cache.js";
import { loadConfig } from "./config.js";
import { loadEmbedder } from "./embed.js";
import { makeMetrics, type Metrics } from "./metrics.js";
import { WorkerPool } from "./pool.js";
import { anthropicProvider } from "./providers/anthropic.js";
import { openaiProvider } from "./providers/openai.js";
import { KafkaPublisher } from "./publisher.js";
import { takeToken } from "./ratelimit.js";
import { makeRedis } from "./redis.js";
import { Router } from "./router.js";

const cfg = loadConfig();
const providers = {
  ...(cfg.ANTHROPIC_API_KEY && { anthropic: anthropicProvider(cfg.ANTHROPIC_API_KEY, cfg.ANTHROPIC_BASE_URL) }),
  ...(cfg.OPENAI_API_KEY && { openai: openaiProvider(cfg.OPENAI_API_KEY, cfg.OPENAI_BASE_URL) }),
};
if (Object.keys(providers).length === 0) {
  console.error("Set ANTHROPIC_API_KEY and/or OPENAI_API_KEY. To run without real keys, see the mock setup in README.md.");
  process.exit(1);
}

let metrics: Metrics;
let ready = false;
const pool = new WorkerPool(cfg.MAX_CONCURRENCY, cfg.MAX_QUEUE, cfg.QUEUE_TIMEOUT_MS);
const router = new Router({
  providers,
  firstTokenTimeoutMs: cfg.FIRST_TOKEN_TIMEOUT_MS,
  idleTimeoutMs: cfg.IDLE_TIMEOUT_MS,
  breakerFailures: cfg.BREAKER_FAILURES,
  breakerCooldownMs: cfg.BREAKER_COOLDOWN_MS,
  autoSmartChars: cfg.AUTO_SMART_CHARS,
  onAttemptFailed: (model, reason) => metrics.attemptsFailed.inc({ model, reason }),
});
metrics = makeMetrics(pool, router);

const redis = makeRedis(cfg.REDIS_URL, (err) => app.log.warn({ err: err.message }, "redis connection"));
const publisher = new KafkaPublisher(
  cfg.KAFKA_BROKERS.split(","),
  (n) => metrics.eventsDropped.inc(n),
  (msg, err) => app.log.warn({ err: (err as Error)?.message }, msg),
);
const embed = cfg.CACHE_ENABLED && cfg.SEMANTIC_ENABLED ? await loadEmbedder(cfg.MODEL_CACHE_DIR) : null;

const defaultLimit = { rps: cfg.RATE_LIMIT_RPS, burst: cfg.RATE_LIMIT_BURST };
const app = buildApp({
  logLevel: cfg.LOG_LEVEL,
  keys: parseKeys(cfg.GATEWAY_KEYS, cfg.RATE_LIMIT_RPS, cfg.RATE_LIMIT_BURST),
  defaultLimit,
  limiter: (c) => takeToken(redis, c.name, c.rps, c.burst),
  cache: cfg.CACHE_ENABLED ? new ResponseCache(redis, embed, { threshold: cfg.SEMANTIC_THRESHOLD, ttlS: cfg.CACHE_TTL_S }) : null,
  pool, router, metrics, publisher,
  isReady: () => ready,
});

redis.connect().catch(() => {}); // keeps retrying in the background, errors are logged above
await app.listen({ port: cfg.PORT, host: "0.0.0.0" });
ready = true;
app.log.info({ providers: Object.keys(providers), auth: cfg.GATEWAY_KEYS !== "" }, "gateway ready");

async function shutdown() {
  if (!ready) return;
  ready = false; // fail readiness first, and give Kubernetes a moment to stop routing here
  await new Promise((r) => setTimeout(r, 3_000));
  await app.close(); // waits for open requests
  await publisher.close();
  redis.destroy();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
