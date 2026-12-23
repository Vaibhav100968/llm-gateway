export interface Summary {
  requests: number; errors: number; exact: number; semantic: number; miss: number;
  costUsd: number; savedUsd: number; tokens: number;
  hitRate: number | null; p50Ms: number | null; p95Ms: number | null;
}
export interface Point extends Summary { ts: number; byModel: Record<string, Summary> }
export interface Stats { total: Summary; models: Record<string, Summary>; series: Point[] }

export async function fetchStats(minutes: number, signal: AbortSignal): Promise<Stats> {
  const res = await fetch(`/api/stats?minutes=${minutes}`, { signal });
  if (!res.ok) throw new Error(`stats request failed (${res.status})`);
  return res.json() as Promise<Stats>;
}

/** Two significant digits under a dollar, because one request costs a tiny fraction of a cent. */
export function usd(v: number): string {
  if (v === 0) return "$0";
  if (v >= 1) return `$${v.toFixed(2)}`;
  return `$${v.toFixed(Math.min(8, 1 - Math.floor(Math.log10(v))))}`;
}
export const pct = (v: number) => `${(v * 100).toFixed(v > 0 && v < 0.1 ? 1 : 0)}%`;
export const ms = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(2)} s` : `${v > 0 && v < 10 ? v.toFixed(1) : Math.round(v)} ms`);
export const count = (v: number) => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 10_000 ? `${(v / 1000).toFixed(1)}K` : v.toLocaleString("en-US"));
