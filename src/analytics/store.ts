import type { Redis } from "../gateway/redis.js";
import type { UsageEvent } from "../shared/events.js";

/** Upper edges in ms. The last bucket catches everything slower. */
export const LATENCY_BUCKETS = [2, 5, 10, 20, 35, 50, 75, 100, 150, 200, 300, 400, 500, 650, 800, 1000, 1250, 1500, 2000, 3000, 5000, 10000, 30000];
const KEEP_S = 48 * 3600;
const DEDUPE_S = 3600;

// Kafka delivers at least once, so an event can arrive twice. Marking it as seen
// and counting it happen in one script: either both take effect or neither does.
const RECORD = `
if not redis.call('SET', KEYS[1], '1', 'NX', 'EX', ARGV[1]) then return 0 end
for i = 3, #ARGV, 2 do redis.call('HINCRBYFLOAT', KEYS[2], ARGV[i], ARGV[i + 1]) end
redis.call('EXPIRE', KEYS[2], ARGV[2])
return 1
`;

export function bucketOf(ms: number): number {
  const i = LATENCY_BUCKETS.findIndex((edge) => ms <= edge);
  return i === -1 ? LATENCY_BUCKETS.length : i;
}

/** Returns false for an event we already counted. */
export async function recordEvent(redis: Redis, e: UsageEvent): Promise<boolean> {
  const ok = e.status === 200;
  const p = `${e.model}|${ok ? e.cache : "error"}|`;
  const add: [string, number][] = [[`${p}n`, 1], [`${p}cost`, e.costUsd], [`${p}saved`, e.savedUsd], [`${p}tokens`, e.promptTokens + e.completionTokens]];
  if (ok) add.push([`${p}h${bucketOf(e.latencyMs)}`, 1]);
  const args = [DEDUPE_S, KEEP_S, ...add.filter(([, v]) => v !== 0).flat()].map(String);
  const minute = Math.floor(e.ts / 60_000);
  return (await redis.eval(RECORD, { keys: [`seen:${e.id}`, `stats:${minute}`], arguments: args })) === 1;
}

/** Percentile from bucket counts, assuming values spread evenly inside a bucket. */
export function percentile(counts: number[], q: number): number | null {
  const total = counts.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  let need = q * total;
  for (const [i, c] of counts.entries()) {
    if (c > 0 && need <= c) {
      const lo = i === 0 ? 0 : LATENCY_BUCKETS[i - 1]!;
      const hi = LATENCY_BUCKETS[i] ?? lo; // open-ended last bucket: report its floor
      return lo + (hi - lo) * (need / c);
    }
    need -= c;
  }
  return LATENCY_BUCKETS.at(-1)!;
}

interface Tally { requests: number; errors: number; exact: number; semantic: number; miss: number; costUsd: number; savedUsd: number; tokens: number; hist: number[] }
const empty = (): Tally => ({ requests: 0, errors: 0, exact: 0, semantic: 0, miss: 0, costUsd: 0, savedUsd: 0, tokens: 0, hist: Array(LATENCY_BUCKETS.length + 1).fill(0) });

function addFields(t: Tally, outcome: string, metric: string, v: number) {
  if (metric === "n") {
    t.requests += v;
    if (outcome === "error") t.errors += v;
    else if (outcome === "exact" || outcome === "semantic") t[outcome] += v;
    else t.miss += v; // misses and requests that opted out of the cache both reached a provider
  } else if (metric === "cost") t.costUsd += v;
  else if (metric === "saved") t.savedUsd += v;
  else if (metric === "tokens") t.tokens += v;
  else t.hist[Number(metric.slice(1))]! += v;
}

const summarize = ({ hist, ...t }: Tally) => {
  const served = t.exact + t.semantic + t.miss;
  return { ...t, hitRate: served ? (t.exact + t.semantic) / served : null, p50Ms: percentile(hist, 0.5), p95Ms: percentile(hist, 0.95) };
};

export async function readStats(redis: Redis, minutes: number, now = Date.now()) {
  const last = Math.floor(now / 60_000);
  const range = Array.from({ length: minutes }, (_, i) => last - minutes + 1 + i);
  const rows = await Promise.all(range.map((m) => redis.hGetAll(`stats:${m}`)));
  const total = empty();
  const models = new Map<string, Tally>();
  const series = rows.map((row, i) => {
    const t = empty();
    const perModel = new Map<string, Tally>();
    for (const [field, raw] of Object.entries(row)) {
      const [model, outcome, metric] = field.split("|") as [string, string, string];
      const v = Number(raw);
      if (!models.has(model)) models.set(model, empty());
      if (!perModel.has(model)) perModel.set(model, empty());
      for (const target of [t, total, models.get(model)!, perModel.get(model)!]) addFields(target, outcome, metric, v);
    }
    return { ts: range[i]! * 60_000, ...summarize(t), byModel: Object.fromEntries([...perModel].map(([k, v]) => [k, summarize(v)])) };
  });
  return { total: summarize(total), models: Object.fromEntries([...models].map(([k, v]) => [k, summarize(v)])), series };
}
export type Stats = Awaited<ReturnType<typeof readStats>>;
