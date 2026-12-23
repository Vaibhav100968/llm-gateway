import type { AddressInfo } from "node:net";
import type { UsageEvent } from "../src/shared/events.js";
import { buildApp, type Deps } from "../src/gateway/app.js";
import { makeMetrics } from "../src/gateway/metrics.js";
import { WorkerPool } from "../src/gateway/pool.js";
import { Router, type RouterOptions } from "../src/gateway/router.js";
import type { Provider, StreamPart } from "../src/gateway/types.js";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const httpError = (status: number) => Object.assign(new Error(`status ${status}`), { status });
export const END: StreamPart = { type: "end", finish: "stop", usage: { promptTokens: 10, completionTokens: 2 } };

/** A provider whose behaviour is one function per call. Counts calls. */
export function fakeProvider(script: (call: number, signal: AbortSignal) => AsyncIterable<StreamPart>): Provider & { calls: number } {
  const p = { calls: 0, stream: (_m: string, _r: unknown, signal: AbortSignal) => script(++p.calls, signal) };
  return p;
}
export async function* says(...words: string[]): AsyncIterable<StreamPart> {
  for (const text of words) yield { type: "text", text };
  yield END;
}
export async function* fails(err: Error, ...first: string[]): AsyncIterable<StreamPart> {
  for (const text of first) yield { type: "text", text };
  throw err;
}
export async function* hangs(signal: AbortSignal, ...first: string[]): AsyncIterable<StreamPart> {
  for (const text of first) yield { type: "text", text };
  await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
}

export function makeRouter(providers: RouterOptions["providers"], over: Partial<RouterOptions> = {}) {
  return new Router({ providers, firstTokenTimeoutMs: 100, idleTimeoutMs: 100, breakerFailures: 3, breakerCooldownMs: 200, autoSmartChars: 8000, ...over });
}

export async function startApp(over: Partial<Deps> & { router: Router }) {
  const events: UsageEvent[] = [];
  const pool = over.pool ?? new WorkerPool(10, 10, 1000);
  const metrics = makeMetrics(pool, over.router);
  const app = buildApp({
    logLevel: "silent", keys: null, defaultLimit: { rps: 10, burst: 10 },
    limiter: async () => ({ ok: true, retryAfterS: 0 }),
    cache: null, pool, metrics, publisher: { publish: (e) => void events.push(e), close: async () => {} }, isReady: () => true, ...over,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const chat = (body: object, init: RequestInit = {}) =>
    fetch(`${url}/v1/chat/completions`, {
      method: "POST", ...init, headers: { "content-type": "application/json", ...init.headers },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], ...body }),
    });
  return { app, url, chat, events, pool, metrics };
}
