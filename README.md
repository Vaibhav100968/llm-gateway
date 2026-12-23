# LLM Gateway

**A drop-in proxy that makes LLM calls faster, cheaper, and harder to break.**

[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![Node.js](https://img.shields.io/badge/Node.js-24-5FA04E?logo=nodedotjs&logoColor=white)](package.json)
[![Redis](https://img.shields.io/badge/Redis-8-FF4438?logo=redis&logoColor=white)](src/gateway/cache.ts)
[![Kafka](https://img.shields.io/badge/Kafka-4.1-231F20?logo=apachekafka&logoColor=white)](src/analytics/main.ts)
[![Kubernetes](https://img.shields.io/badge/Kubernetes-kind-326CE5?logo=kubernetes&logoColor=white)](deploy/k8s)
[![Prometheus](https://img.shields.io/badge/Prometheus-Grafana-E6522C?logo=prometheus&logoColor=white)](deploy/grafana/dashboards/gateway.json)

---

## Overview

Calling an LLM provider directly means paying again for questions you already answered, waiting on a slow model every time, and going down whenever the provider does.

This gateway sits in between. It speaks OpenAI's chat completions format, so an app switches over by changing its base URL. Behind that one endpoint it routes across Anthropic and OpenAI, caches answers, limits load, streams tokens, and reports what everything costs.

### Key results

| Metric | Result |
|---|---|
| Provider tokens saved by caching | **74%** on a repeat-heavy workload |
| p95 latency, cache hit vs. no cache | **3.1 ms** vs. 1,455 ms |
| Added p95 time to first token, 250 concurrent streams | **4.6 ms** on one instance |
| Kubernetes autoscaling under load | 2 to 6 pods, **26,899 streams, 0 failures**, one pod killed mid-test |

Measured on one laptop against **simulated providers** with fixed delays, so these numbers describe the gateway, not real model speed. Method, full tables, and weak spots: **[docs/BENCHMARKS.md](docs/BENCHMARKS.md)**.

<p align="center">
  <img src="docs/images/dashboard.png" alt="Dashboard with request count, cache hit rate, p95 latency and spend, charted per model" width="90%">
  <br><sub>Live dashboard during a simulated outage and overload burst. Spend uses real list prices on mock tokens.</sub>
</p>

---

## How it works

```mermaid
flowchart LR
    App["Your app"] -->|"POST /v1/chat/completions"| Auth

    subgraph Gateway["Gateway (Node.js, scales 2 to 6 pods)"]
        Auth["Auth and<br/>rate limit"] --> Cache{"Cache<br/>hit?"}
        Cache -->|no| Pool["Worker pool<br/>bounded queue"]
        Pool --> Router["Router<br/>circuit breaker"]
    end

    Cache <--> Redis[("Redis<br/>HNSW index")]
    Router --> Anthropic
    Router -.->|fallback| OpenAI
    Gateway -->|usage events| Kafka[["Kafka"]]
    Kafka --> Analytics["Analytics<br/>consumer"] --> Dashboard["React<br/>dashboard"]
    Prometheus -->|scrapes| Gateway
    Prometheus --> Grafana
```

1. **Check the caller.** API key, then a token bucket kept in Redis so all pods share one count.
2. **Check the cache.** Exact match first, then the nearest earlier prompt by embedding similarity.
3. **Take a slot.** Only so many provider calls run at once. A short queue waits, and the rest get a fast `503` with `Retry-After`.
4. **Route.** Call the chosen model. If it fails or stalls before the first token, retry or switch provider without the client noticing.
5. **Stream and record.** Tokens go out as they arrive. A usage event goes to Kafka off the request path.

---

## Features

| Area | What it does |
|---|---|
| **Routing** | `auto` picks a cheap or a strong model by prompt length, or name one. Each has a backup from the other provider |
| **Resilience** | One retry, provider fallback, timeouts, circuit breakers. Keeps answering with Redis or Kafka down |
| **Caching** | Exact and semantic, separate per client. Prompts that differ in a number or a "not" never match |
| **Load control** | Worker pool, bounded queue, per-client rate limits, slow-reader backpressure |
| **Streaming** | Server-sent events end to end. If the client leaves, the provider call stops |
| **Analytics** | Kafka events, a consumer that skips duplicates, live React dashboard for cost, latency, and hit rate |
| **Operations** | Prometheus metrics, Grafana dashboard, structured logs, health probes, autoscaling, graceful shutdown |

---

## Quick start

You only need Docker. This runs against mock providers, so it needs no API keys and costs nothing:

```bash
git clone https://github.com/Vaibhav100968/llm-gateway.git
cd llm-gateway
docker compose up --build
```

Ask it something, twice. The second answer comes from the cache:

```bash
curl -i localhost:8080/v1/chat/completions \
  -H 'authorization: Bearer sk-demo' -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"What is a reverse proxy?"}]}'
```

The `x-gateway-cache` response header says `miss`, then `exact`. Add `"stream": true` to stream.

| Service | URL |
|---|---|
| Gateway | http://localhost:8080 |
| Dashboard | http://localhost:8090 |
| Grafana | http://localhost:3001 |

### Real providers

This spends real money. Copy `.env.example` to `.env`, add one or both API keys, then:

```bash
docker compose -f compose.yml -f compose.real.yml up --build
```

### Kubernetes

Needs [kind](https://kind.sigs.k8s.io) and kubectl. Creates a local cluster and prints its URLs:

```bash
deploy/up.sh
```

### Tests

```bash
npm ci && docker compose up -d redis && npm test
bench/smoke.sh --outages   # with the full stack up: breaks providers, Redis and Kafka on purpose
```

---

## Observability

<p align="center">
  <img src="docs/images/grafana.png" alt="Grafana dashboard during a provider outage and an overload burst" width="90%">
</p>

Grafana during `bench/demo.sh`, which takes one provider down and then sends more traffic than the gateway accepts.

---

## Repository structure

```
llm-gateway/
├── src/
│   ├── gateway/        # HTTP server, router, cache, worker pool, rate limiter, provider adapters
│   ├── analytics/      # Kafka consumer, per-minute rollups, dashboard API
│   ├── mock/           # Fake Anthropic and OpenAI servers with switchable outages
│   └── shared/         # Model prices, routes, event format
├── dashboard/          # React + Vite dashboard
├── deploy/
│   ├── k8s/            # Deployments, Services, probes, autoscaler
│   ├── grafana/        # Dashboard and data source
│   └── up.sh           # One-command local cluster
├── bench/              # Load tests, threshold evaluation, raw results
├── test/               # Unit and Redis integration tests
├── docs/
└── compose.yml
```

---

## Documentation

| Doc | What it covers |
|---|---|
| **[Architecture](docs/ARCHITECTURE.md)** | Design decisions, what happens in each kind of failure, known gaps |
| **[Benchmarks](docs/BENCHMARKS.md)** | How each number was measured, full tables, the autoscaling bug and its fix |

---

## About the author

Built by **Vaibhav** as a hands-on project in distributed systems and backend infrastructure. Feedback welcome: open an issue or reach out on [GitHub](https://github.com/Vaibhav100968).
