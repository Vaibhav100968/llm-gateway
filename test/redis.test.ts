/** Runs against a real Redis (docker compose up -d redis). Uses its own logical data, cleaned up after. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "vitest";
import { bucketOf, percentile, readStats, recordEvent } from "../src/analytics/store.js";
import { ResponseCache, sameSpecifics } from "../src/gateway/cache.js";
import { loadEmbedder, type Embedder } from "../src/gateway/embed.js";
import { takeToken } from "../src/gateway/ratelimit.js";
import { makeRedis } from "../src/gateway/redis.js";
import { chatRequestSchema } from "../src/gateway/types.js";
import type { UsageEvent } from "../src/shared/events.js";
import { fakeProvider, makeRouter, says, startApp } from "./helpers.js";

const redis = makeRedis(process.env.REDIS_URL ?? "redis://localhost:6380", () => {});
const run = randomUUID(); // client name, so runs never see each other's entries
let embed: Embedder;
let cache: ResponseCache;

beforeAll(async () => {
  await redis.connect();
  embed = await loadEmbedder(".models");
  cache = new ResponseCache(redis, embed, { threshold: 0.9, ttlS: 60 });
}, 60_000);
afterAll(() => redis.destroy());

const ask = (content: string, extra: object = {}) => chatRequestSchema.parse({ messages: [{ role: "user", content }], ...extra });
const answer = { text: "Paris", model: "gpt-6-luna", provider: "openai", usage: { promptTokens: 8, completionTokens: 1 } };

test("exact hit, paraphrase hit, and misses for anything that changes the meaning", async () => {
  const q = ask("What is the capital of France?");
  const miss = await cache.lookup(run, q);
  expect(miss.hit).toBeUndefined();
  await cache.store(run, q, answer, miss.vector);

  expect((await cache.lookup(run, q)).hit).toMatchObject({ kind: "exact", text: "Paris" });
  const near = await cache.lookup(run, ask("what's the capital of France"));
  expect(near.hit).toMatchObject({ kind: "semantic", text: "Paris" });
  expect(near.hit!.similarity).toBeGreaterThan(0.9);

  expect((await cache.lookup(run, ask("What is the capital of Germany?"))).hit).toBeUndefined();
  expect((await cache.lookup(`${run}-other`, q)).hit).toBeUndefined(); // another client's answers stay private
  expect((await cache.lookup(run, ask(q.messages[0]!.content, { max_tokens: 5 }))).hit).toBeUndefined();
  const withSystem = chatRequestSchema.parse({ messages: [{ role: "system", content: "Answer in French" }, ...q.messages] });
  expect((await cache.lookup(run, withSystem)).hit).toBeUndefined();
});

test("losing the vector index costs one miss, not the semantic cache", async () => {
  const own = new ResponseCache(redis, embed, { threshold: 0.9, ttlS: 60 });
  await own.lookup(run, ask("warm up the index flag"));
  await redis.ft.dropIndex("idx:cache"); // keeps the data, like losing only the index
  const q = ask("How tall is Mount Everest?");
  const miss = await own.lookup(run, q);
  expect(miss.vector).toBeDefined();
  await own.store(run, q, answer, miss.vector);
  await expect.poll(async () => (await own.lookup(run, ask("how tall is mount everest"))).hit?.kind).toBe("semantic");
});

test("numbers and negation block a match", () => {
  expect(sameSpecifics("Sum of 2 and 3", "sum of 2 and 4")).toBe(false);
  expect(sameSpecifics("Is it safe to eat?", "Is it not safe to eat?")).toBe(false);
  expect(sameSpecifics("Top 10 films", "best 10 films")).toBe(true);
});

test("through HTTP: the second ask never reaches the provider", async () => {
  const provider = fakeProvider(() => says("forty", " two"));
  const s = await startApp({ router: makeRouter({ anthropic: provider }), cache });
  const body = { messages: [{ role: "user", content: `meaning of life ${run}` }] };
  expect((await s.chat(body)).headers.get("x-gateway-cache")).toBe("miss");
  await expect.poll(async () => (await s.chat(body)).headers.get("x-gateway-cache")).toBe("exact");
  const before = provider.calls;
  const streamed = await s.chat({ ...body, stream: true });
  expect(await streamed.text()).toContain("forty two");
  expect(provider.calls).toBe(before);
  expect(s.events.at(-1)).toMatchObject({ cache: "exact", costUsd: 0 });
  expect(s.events.at(-1)!.savedUsd).toBeGreaterThan(0);
  expect((await s.chat(body, { headers: { "x-gateway-cache": "off" } })).headers.get("x-gateway-cache")).toBe("bypass");
  await s.app.close();
});

test("token bucket allows the burst, then refuses, even with parallel callers", async () => {
  const res = await Promise.all(Array.from({ length: 30 }, () => takeToken(redis, `t-${run}`, 1, 10)));
  expect(res.filter((r) => r.ok)).toHaveLength(10);
  expect(res.at(-1)!.retryAfterS).toBeGreaterThanOrEqual(1);
});

test("a redelivered event is counted once", async () => {
  // A minute far in the past, so this can't mix with real stats.
  const ts = 1_000_000_000_000 + Math.floor(Math.random() * 1e6) * 60_000;
  const e: UsageEvent = {
    id: randomUUID(), ts, client: "c", requestedModel: "auto", provider: "openai", model: "gpt-6-luna", cache: "miss", status: 200, incomplete: false,
    promptTokens: 10, completionTokens: 5, estimated: false, costUsd: 0.5, savedUsd: 0, latencyMs: 120, ttftMs: 50, fallbacks: 0,
  };
  expect([await recordEvent(redis, e), await recordEvent(redis, e)]).toEqual([true, false]);
  await recordEvent(redis, { ...e, id: randomUUID(), cache: "exact", costUsd: 0, savedUsd: 0.5, latencyMs: 3 });
  await recordEvent(redis, { ...e, id: randomUUID(), status: 502, costUsd: 0 });
  const { total } = await readStats(redis, 1, ts);
  expect(total).toMatchObject({ requests: 3, errors: 1, exact: 1, miss: 1, costUsd: 0.5, savedUsd: 0.5, hitRate: 0.5 });
});

test("percentiles from buckets", () => {
  const counts = Array(24).fill(0) as number[];
  for (let ms = 1; ms <= 1000; ms++) counts[bucketOf(ms)]!++;
  expect(percentile(counts, 0.95)).toBeCloseTo(950, -1);
  expect(percentile([], 0.5)).toBeNull();
});
