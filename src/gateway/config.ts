import { z } from "zod";

const schema = z.object({
  PORT: z.coerce.number().default(8080),
  LOG_LEVEL: z.string().default("info"),
  ANTHROPIC_API_KEY: z.string().default(""),
  OPENAI_API_KEY: z.string().default(""),
  ANTHROPIC_BASE_URL: z.string().default("https://api.anthropic.com"),
  OPENAI_BASE_URL: z.string().default("https://api.openai.com/v1"),
  REDIS_URL: z.string().default("redis://localhost:6380"),
  KAFKA_BROKERS: z.string().default("localhost:9094"),
  GATEWAY_KEYS: z.string().default(""),
  RATE_LIMIT_RPS: z.coerce.number().positive().default(20),
  RATE_LIMIT_BURST: z.coerce.number().positive().default(40),
  // Worker pool
  MAX_CONCURRENCY: z.coerce.number().int().positive().default(200),
  MAX_QUEUE: z.coerce.number().int().nonnegative().default(400),
  QUEUE_TIMEOUT_MS: z.coerce.number().positive().default(5_000),
  // Routing
  FIRST_TOKEN_TIMEOUT_MS: z.coerce.number().positive().default(15_000),
  IDLE_TIMEOUT_MS: z.coerce.number().positive().default(20_000),
  BREAKER_FAILURES: z.coerce.number().int().positive().default(5),
  BREAKER_COOLDOWN_MS: z.coerce.number().positive().default(10_000),
  AUTO_SMART_CHARS: z.coerce.number().positive().default(8_000),
  // Cache
  CACHE_ENABLED: z.stringbool().default(true),
  SEMANTIC_ENABLED: z.stringbool().default(true),
  SEMANTIC_THRESHOLD: z.coerce.number().min(0).max(1).default(0.95),
  CACHE_TTL_S: z.coerce.number().int().positive().default(3_600),
  MODEL_CACHE_DIR: z.string().default(".models"),
});

export type Config = z.infer<typeof schema>;

export const loadConfig = (env: Record<string, string | undefined> = process.env): Config => schema.parse(env);
