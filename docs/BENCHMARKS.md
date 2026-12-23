# Benchmarks

Run on one Apple M5 laptop (10 cores) that also ran the load generator, the mock and other containers. **The provider is a mock** with set timing (400 ms to the first token plus random delay, 60 tokens), so these show what the gateway does, not how fast real models are. Raw output is in [`bench/results`](../bench/results).

## Cache

`bench/run.sh cache`

3,600 requests at 60/s over about 1,000 real Quora questions in two human wordings each, popularity by Zipf's law. 74% of requests repeat an earlier one word for word.

| | cache off | cache on |
|---|---|---|
| Provider calls | 3,600 | 949 |
| Provider tokens | 267,297 | 70,211 (**-73.7%**) |
| Median latency | 1,106 ms | 1.2 ms |
| p95, all requests | 1,455 ms | 1,263 ms |
| p95, cache hits only | | **3.1 ms** |

- The hit rate was 73.6%: 71.1% exact and 2.6% semantic. It depends on how repetitive the traffic is, so expect a different figure on yours.
- p95 over all requests barely moves, because 26% of them still go to the provider.

## Streaming

`bench/run.sh stream`

One gateway container against calling the mock directly, no cache, 40 tokens/s per stream, 5 s warm-up excluded. No stream broke at any level.

| Concurrent streams | added to median first token | added to p95 first token |
|---|---|---|
| 100 | 0.9 ms | 2.1 ms |
| 250 | 0.6 ms | **4.6 ms** |
| 500 | 5.1 ms | 57 ms |
| 1,000 | 244 ms | 679 ms |

## Overload

`bench/run.sh overload`

400 users against 100 slots and a queue of 50. 1,297 answers completed with p95 2.1 s. 3,746 refusals, p95 1.8 ms.

## Autoscaling

`bench/scale.sh`

300 concurrent streams for two minutes. The cluster went from 2 to 6 pods in about a minute, and one pod was killed on purpose. 26,899 streams completed, 0 broke.

### The first try failed

`scale-before-fix.*`: 1,536 broken requests, and it never scaled. The overloaded pod was too slow for its strict readiness probe, so Kubernetes pulled it, and the autoscaler ignores pods that aren't ready. Tolerant probes and a lower limit per pod fixed it.

## Semantic threshold

`npx tsx bench/threshold.ts`

On 4,000 human-labelled question pairs, 87.7% of matches at our cutoff of 0.95 were labelled the same question. These pairs were picked to be confusable, so normal traffic should do better, but wrong matches are possible.
