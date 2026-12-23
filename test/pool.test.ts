import { expect, test } from "vitest";
import { WorkerPool } from "../src/gateway/pool.js";
import { sleep } from "./helpers.js";

test("never runs more than the limit, and serves waiters in order", async () => {
  const pool = new WorkerPool(3, 100, 1000);
  let running = 0, peak = 0;
  const order: number[] = [];
  await Promise.all(Array.from({ length: 20 }, async (_, i) => {
    const release = await pool.acquire();
    order.push(i);
    peak = Math.max(peak, ++running);
    await sleep(2);
    running--;
    release();
  }));
  expect(peak).toBe(3);
  expect(order).toEqual([...Array(20).keys()]);
  expect([pool.active, pool.queued]).toEqual([0, 0]);
});

test("rejects immediately when the queue is full", async () => {
  const pool = new WorkerPool(1, 1, 1000);
  const release = await pool.acquire();
  const waiting = pool.acquire();
  await expect(pool.acquire()).rejects.toMatchObject({ status: 503, code: "overloaded" });
  release();
  (await waiting)();
  expect(pool.active).toBe(0);
});

test("a waiter that times out or aborts leaves the queue without taking a slot", async () => {
  const pool = new WorkerPool(1, 5, 20);
  const release = await pool.acquire();
  await expect(pool.acquire()).rejects.toMatchObject({ code: "queue_timeout" });
  const c = new AbortController();
  const waiting = pool.acquire(c.signal);
  c.abort(new Error("gone"));
  await expect(waiting).rejects.toThrow("gone");
  expect(pool.queued).toBe(0);
  release();
  release(); // releasing twice must not free a second slot
  expect(pool.active).toBe(0);
});
