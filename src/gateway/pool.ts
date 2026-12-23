import { GatewayError } from "./types.js";

interface Waiter { grant: () => void }

/**
 * Caps how many provider calls run at once. When every slot is taken, callers
 * wait in a bounded FIFO queue. When the queue is full too, they get a 503
 * right away. That refusal is the backpressure: it tells callers to slow down
 * instead of letting work pile up in memory until the process dies.
 */
export class WorkerPool {
  active = 0;
  private queue: Waiter[] = [];

  constructor(readonly maxConcurrency: number, readonly maxQueue: number, readonly queueTimeoutMs: number) {}

  get queued() { return this.queue.length; }

  /** Resolves with a release function. The caller must call it exactly when its work ends. */
  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.active < this.maxConcurrency) {
      this.active++;
      return Promise.resolve(this.releaser());
    }
    if (this.queue.length >= this.maxQueue) {
      return Promise.reject(new GatewayError(503, "overloaded", "Gateway is at capacity, retry shortly", 1));
    }
    return new Promise((resolve, reject) => {
      const leave = (err: unknown) => {
        const i = this.queue.indexOf(waiter);
        if (i >= 0) this.queue.splice(i, 1);
        cleanup();
        reject(err);
      };
      const onAbort = () => leave(signal!.reason);
      const timer = setTimeout(
        () => leave(new GatewayError(503, "queue_timeout", "Timed out waiting for a free worker", 1)),
        this.queueTimeoutMs,
      );
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter: Waiter = { grant: () => { cleanup(); resolve(this.releaser()); } };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private releaser() {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // Hand the slot straight to the next waiter, so `active` doesn't change.
      const next = this.queue.shift();
      if (next) next.grant();
      else this.active--;
    };
  }
}
