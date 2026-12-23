import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { count, fetchStats, ms, pct, usd, type Stats, type Summary } from "./api";
import { LineChart } from "./LineChart";
import "./style.css";

const RANGES = [[15, "15 min"], [60, "1 hour"], [360, "6 hours"]] as const;
// Fixed order, so a model keeps its colour even when others have no traffic.
const MODELS = ["claude-haiku-5-5", "gpt-6-luna", "claude-sonnet-5-6", "gpt-6.1-terra"];

function App() {
  const [minutes, setMinutes] = useState(15);
  const [stats, setStats] = useState<Stats | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const stop = new AbortController();
    let timer: number;
    const poll = async () => {
      try {
        setStats(await fetchStats(minutes, stop.signal));
        setError(false);
      } catch { if (!stop.signal.aborted) setError(true); }
      if (!stop.signal.aborted) timer = window.setTimeout(poll, 3000);
    };
    void poll();
    return () => { stop.abort(); clearTimeout(timer); };
  }, [minutes]);

  const t = stats?.total;
  const active = MODELS.filter((m) => stats?.models[m]);
  const times = stats?.series.map((p) => p.ts) ?? [];
  const series = (pick: (s: Summary) => number | null) =>
    active.map((name) => ({
      name, color: `var(--series-${MODELS.indexOf(name) + 1})`,
      values: stats!.series.map((p) => (p.byModel[name] ? pick(p.byModel[name]) : null)),
    }));

  return (
    <main>
      <header>
        <h1>LLM Gateway</h1>
        <div className="ranges" role="group" aria-label="Time range">
          {RANGES.map(([m, label]) => <button key={m} aria-pressed={m === minutes} onClick={() => setMinutes(m)}>{label}</button>)}
        </div>
      </header>
      {error && <p className="warn" role="alert">⚠ Can't reach the analytics service. {stats ? "Showing the last numbers we got." : ""} Retrying.</p>}
      {t && (
        <>
          <dl className="tiles">
            <Tile label="Requests" value={count(t.requests)} sub={`${count(t.errors)} failed or rejected`} />
            <Tile label="Cache hit rate" value={t.hitRate === null ? "none" : pct(t.hitRate)} sub={`${count(t.exact)} exact, ${count(t.semantic)} semantic`} />
            <Tile label="p95 latency" value={t.p95Ms === null ? "none" : ms(t.p95Ms)} sub={t.p50Ms === null ? "" : `p50 ${ms(t.p50Ms)}`} />
            <Tile label="Provider spend" value={usd(t.costUsd)} sub={`${usd(t.savedUsd)} saved by cache`} />
          </dl>
          <div className="charts">
            <LineChart title="Spend per minute" note="What providers charged, by model" times={times} series={series((s) => s.costUsd)} format={usd} />
            <LineChart title="Cache hit rate" note="Share of answers served without calling a provider" times={times} series={series((s) => s.hitRate)} format={pct} max={1} />
            <LineChart title="p95 latency" note="95% of requests finished faster than this" times={times} series={series((s) => s.p95Ms)} format={ms} />
          </div>
          <section className="card table">
            <h2>By model</h2>
            <table>
              <thead><tr><th>Model</th><th>Requests</th><th>Failed</th><th>Hit rate</th><th>p50</th><th>p95</th><th>Tokens</th><th>Spend</th><th>Saved</th></tr></thead>
              <tbody>
                {Object.entries(stats.models).map(([name, s]) => (
                  <tr key={name}>
                    <td>{name === "none" ? "Never reached a model" : name}</td><td>{count(s.requests)}</td><td>{count(s.errors)}</td>
                    <td>{s.hitRate === null ? "" : pct(s.hitRate)}</td><td>{s.p50Ms === null ? "" : ms(s.p50Ms)}</td><td>{s.p95Ms === null ? "" : ms(s.p95Ms)}</td>
                    <td>{count(s.tokens)}</td><td>{usd(s.costUsd)}</td><td>{usd(s.savedUsd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {Object.keys(stats.models).length === 0 && <p className="note">No requests yet. Send one to the gateway and it shows up here within a few seconds.</p>}
          </section>
        </>
      )}
    </main>
  );
}

const Tile = ({ label, value, sub }: { label: string; value: string; sub: string }) => (
  <div className="card"><dt>{label}</dt><dd>{value}</dd><dd className="note">{sub}</dd></div>
);

createRoot(document.getElementById("root")!).render(<StrictMode><App /></StrictMode>);
