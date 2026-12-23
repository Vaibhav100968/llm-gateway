import { expect, test } from "vitest";
import { Breaker } from "../src/gateway/breaker.js";
import { chatRequestSchema, type StreamPart } from "../src/gateway/types.js";
import { fails, fakeProvider, hangs, httpError, makeRouter, says, sleep } from "./helpers.js";

const req = (o: object = {}) => chatRequestSchema.parse({ messages: [{ role: "user", content: "hi" }], ...o });
const live = new AbortController().signal;
const textOf = async (parts: AsyncIterable<StreamPart>) => {
  let s = "";
  for await (const p of parts) if (p.type === "text") s += p.text;
  return s;
};

test("picks the route by rule: auto goes smart for long prompts, a named model goes first", () => {
  const r = makeRouter({ anthropic: fakeProvider(() => says("a")), openai: fakeProvider(() => says("b")) });
  expect(r.chainFor(req())[0]).toBe("claude-haiku-5-5");
  expect(r.chainFor(req({ messages: [{ role: "user", content: "x".repeat(9000) }] }))[0]).toBe("claude-sonnet-5-6");
  expect(r.chainFor(req({ model: "gpt-6-luna" }))).toEqual(["gpt-6-luna", "claude-haiku-5-5"]);
  expect(() => r.chainFor(req({ model: "constructor" }))).toThrow(/Unknown model/);
});

test("retries a blip once, then falls back to the other provider", async () => {
  const bad = fakeProvider(() => fails(httpError(503)));
  const r = makeRouter({ anthropic: bad, openai: fakeProvider(() => says("ok")) });
  const out = await r.route(req(), live);
  expect(await textOf(out.parts)).toBe("ok");
  expect(out).toMatchObject({ provider: "openai", fallbacks: 1 });
  expect(bad.calls).toBe(2);
});

test("falls back when the first token never comes, without retrying", async () => {
  const slow = fakeProvider((_n, s) => hangs(s));
  const r = makeRouter({ anthropic: slow, openai: fakeProvider(() => says("ok")) });
  expect((await r.route(req(), live)).provider).toBe("openai");
  expect(slow.calls).toBe(1);
});

test("a bad request goes back to the caller, not to the next provider", async () => {
  const other = fakeProvider(() => says("ok"));
  const r = makeRouter({ anthropic: fakeProvider(() => fails(httpError(400))), openai: other });
  await expect(r.route(req(), live)).rejects.toMatchObject({ status: 400 });
  expect(other.calls).toBe(0);
});

test("the circuit opens after repeated failures and closes after a good probe", async () => {
  let healthy = false;
  const flaky = fakeProvider(() => (healthy ? says("back") : fails(httpError(500))));
  const r = makeRouter({ anthropic: flaky, openai: fakeProvider(() => says("ok")) });
  for (let i = 0; i < 5; i++) await textOf((await r.route(req(), live)).parts);
  expect(flaky.calls).toBe(3); // then we stopped asking
  healthy = true;
  await sleep(220);
  expect(await textOf((await r.route(req(), live)).parts)).toBe("back");
  expect(r.breakers.get("claude-haiku-5-5")!.open).toBe(false);
});

test("a stream that stalls midway fails instead of hanging forever", async () => {
  const r = makeRouter({ anthropic: fakeProvider((_n, s) => hangs(s, "half")) });
  await expect(textOf((await r.route(req(), live)).parts)).rejects.toThrow(/sent nothing/);
});

test("breaker lets exactly one probe through after the cooldown", () => {
  let now = 0;
  const b = new Breaker(1, 100, () => now);
  b.failure();
  expect(b.allow()).toBe(false);
  now = 100;
  expect([b.allow(), b.allow()]).toEqual([true, false]);
  b.failure();
  expect(b.allow()).toBe(false);
  now = 200;
  expect(b.allow()).toBe(true);
  b.success();
  expect([b.allow(), b.allow()]).toEqual([true, true]);
});
