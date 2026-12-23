# LLM Gateway

A proxy that sits between your apps and LLM providers. It speaks OpenAI's chat completions format, so an app switches over by changing its base URL. Behind that one endpoint it routes between Anthropic and OpenAI, falls back when one fails, answers repeat questions from a cache, and refuses work it can't handle instead of falling over.

```
                       ┌──────────────── gateway (Node, TypeScript) ────────────────┐
app ── POST /v1/chat ─▶│ auth ▸ rate limit ▸ cache lookup ▸ worker pool ▸ router ───┼─▶ Anthropic
    ◀── SSE tokens ────│            │              │                      └ fallback ┼─▶ OpenAI
                       └────────────┼──────────────┼───────────────┬──────────┬──────┘
                                    └─── Redis ◀───┘               │          └ /metrics ▶ Prometheus ▶ Grafana
                                           ▲                 usage events
                                           └── analytics ◀──── Kafka
                                                   └ dashboard (React)
```

## Run it

You need Docker. This uses mock providers, so it costs nothing:

```bash
docker compose up --build
```

| | |
|---|---|
| Gateway | http://localhost:8080 |
| Dashboard | http://localhost:8090 |
| Grafana | http://localhost:3001 |

```bash
curl -N localhost:8080/v1/chat/completions -H 'authorization: Bearer sk-demo' -H 'content-type: application/json' \
  -d '{"model":"auto","stream":true,"messages":[{"role":"user","content":"What is a reverse proxy?"}]}'
```

Response headers say what happened: `x-gateway-cache` (`exact`, `semantic`, `miss`, `bypass`), `x-gateway-provider`, `x-gateway-model`. Send `x-gateway-cache: off` to skip the cache.

**Real providers (costs money).** Copy `.env.example` to `.env`, add one or both keys, then:

```bash
docker compose -f compose.yml -f compose.real.yml up --build
```

**Kubernetes.** Needs `kind` and `kubectl`. Creates a local cluster, prints its URLs:

```bash
deploy/up.sh
```

Remove it with `kind delete cluster --name llm-gateway`.

**Tests.** `npm ci && docker compose up -d redis && npm test`. With the full stack up, `bench/smoke.sh --outages` also breaks providers, Redis and Kafka and checks the gateway copes.

## How it behaves

- **Models.** `auto` picks `fast` or, for prompts over 8,000 characters, `smart`. You can also name a model. Each has a backup from the other provider. See `src/shared/catalog.ts`.
- **Provider fails before the first token.** One retry for blips, then the backup. The client never notices. Five failures in a row open a circuit breaker, so we stop asking for 10 seconds.
- **Provider fails mid-answer.** The client gets an error event and no `[DONE]`. Half an answer can't be unsent, so there is no silent switch.
- **Cache.** Exact match first, then nearest neighbour by embedding (MiniLM, run inside the gateway, Redis HNSW index). Everything before the last message must match exactly, clients never see each other's answers, and prompts that differ in a number or a "not" never match.
- **Overload.** A fixed number of provider calls run at once, a bounded queue waits, and the rest get `503` with `Retry-After` in about a millisecond.
- **Redis or Kafka down.** Requests still work. You lose caching and rate limiting, or some analytics.

## Measured results

Run on one Apple M5 laptop (10 cores) that also ran the load generator, the mock and other containers. **The provider is a mock** with set timing (400 ms to the first token plus random delay, 60 tokens), so these show what the gateway does, not how fast real models are. Raw output is in `bench/results`.

**Cache** (`bench/run.sh cache`): 3,600 requests at 60/s over about 1,000 real Quora questions in two human wordings each, popularity by Zipf's law. 74% of requests repeat an earlier one word for word.

| | cache off | cache on |
|---|---|---|
| Provider calls | 3,600 | 949 |
| Provider tokens | 267,297 | 70,211 (**-73.7%**) |
| Median latency | 1,106 ms | 1.2 ms |
| p95, all requests | 1,455 ms | 1,263 ms |
| p95, cache hits only | | **3.1 ms** |

- The hit rate was 73.6%: 71.1% exact and 2.6% semantic. It depends on how repetitive the traffic is, so expect a different figure on yours.
- p95 over all requests barely moves, because 26% of them still go to the provider.

**Streaming** (`bench/run.sh stream`): one gateway container against calling the mock directly, no cache, 40 tokens/s per stream, 5 s warm-up excluded. No stream broke at any level.

| Concurrent streams | added to median first token | added to p95 first token |
|---|---|---|
| 100 | 0.9 ms | 2.1 ms |
| 250 | 0.6 ms | **4.6 ms** |
| 500 | 5.1 ms | 57 ms |
| 1,000 | 244 ms | 679 ms |

**Overload** (`bench/run.sh overload`): 400 users against 100 slots and a queue of 50. 1,297 answers completed with p95 2.1 s. 3,746 refusals, p95 1.8 ms.

**Autoscaling** (`bench/scale.sh`): 300 concurrent streams for two minutes. The cluster went from 2 to 6 pods in about a minute, and one pod was killed on purpose. 26,899 streams completed, 0 broke.

The first try at this failed (`scale-before-fix.*`: 1,536 broken requests, never scaled). The overloaded pod was too slow for its strict readiness probe, so Kubernetes pulled it, and the autoscaler ignores pods that aren't ready. Tolerant probes and a lower limit per pod fixed it.

**Semantic threshold** (`npx tsx bench/threshold.ts`): on 4,000 human-labelled question pairs, 87.7% of matches at our cutoff of 0.95 were labelled the same question. These pairs were picked to be confusable, so normal traffic should do better, but wrong matches are possible.

## Known gaps

- Never run against the real OpenAI or Anthropic APIs. The official SDKs are used, but only against the mock.
- Semantic hits can be wrong: "compare the Sonoran and Atacama deserts" matched the same question about the Namib. A stronger fix is a second model that checks each match.
- Text only. Tools, images, JSON mode and `n` get a clear `400`.
- `temperature` is dropped for Claude models, which no longer accept it.
- Metrics and logs, but no distributed tracing.
- Redis and Kafka are single nodes without disks. The worker pool and circuit breakers are per pod, not shared.
- Two identical requests at the same moment both go to the provider.
- Usage events can be lost if a gateway pod is killed hard, so don't bill customers from them.
