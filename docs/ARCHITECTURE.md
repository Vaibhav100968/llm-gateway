# Architecture

## Design decisions

**The router only switches providers before the first token.** Until then the client has seen nothing, so a fallback is invisible. After that, half an answer is on screen and can't be unsent. The client gets an error event and no `[DONE]`, so a cut-off answer never looks complete.

**The cache matches loosely on one thing only.** The final message can match by meaning. Everything else (client, model, earlier messages, system prompt, settings) must match exactly. Embeddings barely notice a changed number or an added "not", so a separate check refuses those. Prompts over 800 characters skip semantic matching, because the embedding model only reads the first 256 tokens.

**Embeddings run inside the gateway.** MiniLM takes 1 to 2 ms on a laptop CPU, with no API key, network call, or cost per request. The price is memory and CPU in every pod.

**Overload is refused, not absorbed.** Without a limit, a traffic spike becomes thousands of open calls and the process slows for everyone until it dies. A fast `503` with `Retry-After` keeps the accepted requests healthy.

**Kafka sits off the request path.** The gateway adds an event to an in-memory buffer and moves on. A slow or dead Kafka never delays an answer. Kafka can deliver an event twice, so the consumer marks and counts each one in a single atomic Redis script.

**Rate limits live in Redis.** Six pods counting separately would allow six times the limit. The refill and spend happen in one script, so two pods can't spend the same token.

**Liveness checks nothing external.** If it checked Redis, one Redis blip would restart every gateway pod at once.

## What happens when things fail

| Failure | Result |
|---|---|
| Provider errors before the first token | One retry, then the other provider |
| Provider hangs | Timeout, then the other provider |
| Provider keeps failing | After 5 failures in a row, skipped for 10 s, then tested with one request |
| Provider dies mid-answer | Error event to the client, nothing cached |
| All providers down | `502` |
| Redis down | Answers continue without caching or rate limits |
| Kafka down | Answers continue, events wait in a bounded buffer |
| Client disconnects | Provider call cancelled, slot freed |
| Pod shutting down | Stops taking traffic, finishes open streams, sends remaining events |

## Known gaps

- Never run against the real OpenAI or Anthropic APIs. It uses their official SDKs, but only against the mock.
- A semantic hit can be wrong. A question about the Atacama desert matched the same one about the Namib. A second model checking each match would be the stronger fix.
- Text only. Tools, images, JSON mode, and `n` get a clear `400`.
- `temperature` is dropped for Claude models, which no longer accept it.
- Metrics and logs, but no distributed tracing.
- Redis and Kafka are single nodes without disks. Worker pools and circuit breakers are per pod.
- Two identical requests at the same moment both go to the provider.
- A pod that is killed hard loses its unsent events, so don't bill customers from them.
