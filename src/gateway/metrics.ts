import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import type { WorkerPool } from "./pool.js";
import type { Router } from "./router.js";

const SECONDS = [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 10, 30];

export function makeMetrics(pool: WorkerPool, router: Router) {
  const registry = new Registry();
  const registers = [registry];
  collectDefaultMetrics({ register: registry });
  new Gauge({ name: "gateway_pool_active", help: "Provider calls running now", registers, collect() { this.set(pool.active); } });
  new Gauge({ name: "gateway_pool_queued", help: "Requests waiting for a worker", registers, collect() { this.set(pool.queued); } });
  new Gauge({
    name: "gateway_circuit_open", help: "1 while we refuse to call this model", labelNames: ["model"], registers,
    collect() { for (const [model, b] of router.breakers) this.set({ model }, b.open ? 1 : 0); },
  });
  return {
    registry,
    requests: new Counter({ name: "gateway_requests_total", help: "Finished requests", labelNames: ["model", "cache", "status"], registers }),
    duration: new Histogram({ name: "gateway_request_duration_seconds", help: "Time until the last byte", labelNames: ["model", "cache"], buckets: SECONDS, registers }),
    ttft: new Histogram({ name: "gateway_ttft_seconds", help: "Time until the first token", labelNames: ["model", "cache"], buckets: SECONDS, registers }),
    overhead: new Histogram({
      name: "gateway_overhead_seconds", help: "Our own work before calling the provider, queue wait excluded",
      buckets: [0.0005, 0.001, 0.002, 0.003, 0.005, 0.0075, 0.01, 0.015, 0.025, 0.05, 0.1, 0.25, 0.5, 1], registers,
    }),
    queueWait: new Histogram({ name: "gateway_queue_wait_seconds", help: "Time spent waiting for a worker", buckets: SECONDS, registers }),
    tokens: new Counter({ name: "gateway_tokens_total", help: "Tokens billed by providers", labelNames: ["model", "kind"], registers }),
    cost: new Counter({ name: "gateway_cost_usd_total", help: "Provider spend", labelNames: ["model"], registers }),
    saved: new Counter({ name: "gateway_saved_usd_total", help: "Spend avoided by cache hits", labelNames: ["model"], registers }),
    rejected: new Counter({ name: "gateway_rejected_total", help: "Requests we refused", labelNames: ["reason"], registers }),
    attemptsFailed: new Counter({ name: "gateway_provider_failures_total", help: "Failed or skipped provider attempts", labelNames: ["model", "reason"], registers }),
    redisErrors: new Counter({ name: "gateway_redis_errors_total", help: "Redis operations that failed and were skipped", labelNames: ["op"], registers }),
    eventsDropped: new Counter({ name: "gateway_events_dropped_total", help: "Usage events lost before reaching Kafka", registers }),
  };
}

export type Metrics = ReturnType<typeof makeMetrics>;
