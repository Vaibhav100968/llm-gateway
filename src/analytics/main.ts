/** Reads usage events from Kafka, rolls them up per minute in Redis, serves the dashboard. */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import Fastify, { LogController } from "fastify";
import { Kafka, logLevel } from "kafkajs";
import { Counter, Gauge, Registry, collectDefaultMetrics } from "prom-client";
import { makeRedis } from "../gateway/redis.js";
import { USAGE_TOPIC, type UsageEvent } from "../shared/events.js";
import { readStats, recordEvent } from "./store.js";

const env = process.env;
const app = Fastify({ logger: { level: env.LOG_LEVEL ?? "info" }, logController: new LogController({ disableRequestLogging: true }) });
const redis = makeRedis(env.REDIS_URL ?? "redis://localhost:6380", (err) => app.log.warn({ err: err.message }, "redis connection"));

const registry = new Registry();
collectDefaultMetrics({ register: registry });
const consumed = new Counter({ name: "analytics_events_total", help: "Events read from Kafka", labelNames: ["result"], registers: [registry] });
const lag = new Gauge({ name: "analytics_lag_seconds", help: "Age of the last event when we counted it", registers: [registry] });

const kafka = new Kafka({ clientId: "analytics", brokers: (env.KAFKA_BROKERS ?? "localhost:9094").split(","), logLevel: logLevel.ERROR });
const consumer = kafka.consumer({ groupId: "analytics" });
let consuming = false;

async function startConsumer() {
  const admin = kafka.admin();
  await admin.connect();
  await admin.createTopics({ topics: [{ topic: USAGE_TOPIC, numPartitions: 3 }], waitForLeaders: true });
  await admin.disconnect();
  await consumer.connect();
  await consumer.subscribe({ topic: USAGE_TOPIC, fromBeginning: true });
  await consumer.run({
    // The offset is committed only after the whole batch is in Redis. If we crash
    // before that, Kafka resends the batch and the dedupe step absorbs the repeats.
    eachBatch: async ({ batch, heartbeat }) => {
      for (let i = 0; i < batch.messages.length; i += 500) {
        await Promise.all(batch.messages.slice(i, i + 500).map(async (msg) => {
          let event: UsageEvent;
          try { event = JSON.parse(msg.value!.toString()) as UsageEvent; } catch { consumed.inc({ result: "malformed" }); return; }
          consumed.inc({ result: (await recordEvent(redis, event)) ? "counted" : "duplicate" });
          lag.set((Date.now() - event.ts) / 1000);
        }));
        await heartbeat();
      }
    },
  });
  consuming = true;
}

app.get("/healthz", async () => ({ ok: true }));
app.get("/readyz", async (_req, reply) => (consuming && redis.isReady ? { ready: true } : reply.code(503).send({ ready: false })));
app.get("/metrics", async (_req, reply) => reply.type(registry.contentType).send(await registry.metrics()));
app.get<{ Querystring: { minutes?: string } }>("/api/stats", async (req) => {
  const minutes = Math.min(1440, Math.max(1, Math.floor(Number(req.query.minutes ?? 60)) || 60));
  return readStats(redis, minutes);
});

const root = resolve("dashboard/dist");
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
app.get("/*", async (req, reply) => {
  const path = (req.params as { "*": string })["*"] || "index.html";
  const file = resolve(join(root, path));
  if (!file.startsWith(root + sep) || !existsSync(file)) return reply.code(404).send({ error: "not found" });
  return reply.type(TYPES[extname(file)] ?? "application/octet-stream").send(await readFile(file));
});

await redis.connect();
await app.listen({ port: Number(env.PORT ?? 8090), host: "0.0.0.0" });
await startConsumer();
app.log.info("analytics ready");

async function shutdown() {
  await consumer.disconnect().catch(() => {});
  await app.close();
  redis.destroy();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
