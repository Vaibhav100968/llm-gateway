import { afterEach, expect, test } from "vitest";
import { parseKeys } from "../src/gateway/auth.js";
import { WorkerPool } from "../src/gateway/pool.js";
import { fails, fakeProvider, hangs, httpError, makeRouter, says, sleep, startApp } from "./helpers.js";

let running: Awaited<ReturnType<typeof startApp>> | undefined;
const start = async (o: Parameters<typeof startApp>[0]) => (running = await startApp(o));
afterEach(() => running?.app.close());

test("answers in OpenAI's JSON shape", async () => {
  const { chat, events } = await start({ router: makeRouter({ anthropic: fakeProvider(() => says("hel", "lo")) }) });
  const res = await chat({ model: "fast" });
  expect(res.headers.get("x-gateway-provider")).toBe("anthropic");
  expect(await res.json()).toMatchObject({
    object: "chat.completion", model: "claude-haiku-5-5",
    choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  });
  expect(events).toMatchObject([{ status: 200, promptTokens: 10, costUsd: (10 * 0.1 + 2 * 0.5) / 1e6 }]);
});

test("streams tokens as they come and ends with [DONE]", async () => {
  const { chat } = await start({
    router: makeRouter({ anthropic: fakeProvider(async function* () { yield { type: "text", text: "a" }; await sleep(60); yield* says("b"); }) }),
  });
  const res = await chat({ stream: true, stream_options: { include_usage: true } });
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const arrived: number[] = [];
  let body = "";
  for await (const c of res.body!.pipeThrough(new TextDecoderStream())) { arrived.push(performance.now()); body += c; }
  expect(arrived.at(-1)! - arrived[0]!).toBeGreaterThan(40);
  expect(body).toContain('"content":"a"');
  expect(body).toContain('"total_tokens":12');
  expect(body.endsWith("data: [DONE]\n\n")).toBe(true);
});

test("a stream that dies midway tells the client and never claims [DONE]", async () => {
  const { chat, events, pool } = await start({ router: makeRouter({ anthropic: fakeProvider(() => fails(httpError(500), "half")) }) });
  const body = await (await chat({ stream: true })).text();
  expect(body).toContain("provider_stream_failed");
  expect(body).not.toContain("[DONE]");
  expect(events).toMatchObject([{ status: 502, incomplete: true, estimated: true }]);
  expect(pool.active).toBe(0);
});

test("when the client leaves, the provider call stops and the slot is freed", async () => {
  let aborted = false;
  const { chat, events, pool } = await start({
    router: makeRouter({ anthropic: fakeProvider((_n, s) => { s.addEventListener("abort", () => { aborted = true; }); return hangs(s, "a"); }) }, { idleTimeoutMs: 5000 }),
  });
  const c = new AbortController();
  const res = await chat({ stream: true }, { signal: c.signal });
  await res.body!.getReader().read();
  expect(pool.active).toBe(1);
  c.abort();
  await expect.poll(() => events.length).toBe(1);
  expect(aborted).toBe(true);
  expect(events[0]!.status).toBe(499);
  expect(pool.active).toBe(0);
});

test("overload gets a 503 with Retry-After while admitted requests still finish", async () => {
  const { chat } = await start({
    pool: new WorkerPool(1, 1, 1000),
    router: makeRouter({ anthropic: fakeProvider(async function* () { await sleep(50); yield* says("ok"); }) }),
  });
  const res = await Promise.all([chat({}), chat({}), chat({}), chat({})]);
  expect(res.map((r) => r.status).sort()).toEqual([200, 200, 503, 503]);
  expect(res.find((r) => r.status === 503)!.headers.get("retry-after")).toBe("1");
});

test("auth, rate limit and validation errors", async () => {
  let ok = true;
  const { chat } = await start({
    keys: parseKeys("me:secret:5:10", 1, 1),
    limiter: async (c) => { expect(c).toEqual({ name: "me", rps: 5, burst: 10 }); return { ok, retryAfterS: 3 }; },
    router: makeRouter({ anthropic: fakeProvider(() => says("ok")) }),
  });
  const auth = { headers: { authorization: "Bearer secret" } };
  expect((await chat({})).status).toBe(401);
  expect((await chat({}, { headers: { authorization: "Bearer nope" } })).status).toBe(401);
  expect((await chat({}, auth)).status).toBe(200);
  expect((await chat({ tools: [] }, auth)).status).toBe(400); // unsupported: say so, don't ignore it
  expect((await chat({ model: "nope" }, auth)).status).toBe(404);
  expect((await chat({ messages: [] }, auth)).status).toBe(400);
  ok = false;
  const limited = await chat({}, auth);
  expect([limited.status, limited.headers.get("retry-after")]).toEqual([429, "3"]);
});

test("Redis being down costs us the cache, not the request", async () => {
  const boom = async () => { throw new Error("redis down"); };
  const { chat } = await start({
    limiter: boom, cache: { lookup: boom, store: boom } as never,
    router: makeRouter({ anthropic: fakeProvider(() => says("ok")) }),
  });
  expect((await chat({})).status).toBe(200);
});
