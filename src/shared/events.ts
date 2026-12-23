export const USAGE_TOPIC = "llm.usage";

export type CacheOutcome = "exact" | "semantic" | "miss" | "bypass";

/** One per finished request, published to Kafka. */
export interface UsageEvent {
  id: string;
  ts: number;
  client: string;
  requestedModel: string;
  provider: string;
  model: string;
  cache: CacheOutcome;
  status: number;
  /** True when the stream broke or the client left after we had started answering. */
  incomplete: boolean;
  promptTokens: number;
  completionTokens: number;
  /** Token counts are a chars/4 guess because the provider never sent its usage. */
  estimated: boolean;
  costUsd: number;
  savedUsd: number;
  latencyMs: number;
  ttftMs: number;
  fallbacks: number;
}
