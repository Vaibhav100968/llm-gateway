// k6 load test. Scenarios (-e SCENARIO=...):
//   cache    replays bench/data/workload.json at a fixed rate. CACHE=on|off
//   stream   holds VUS streaming requests open, every prompt unique. TARGET=gateway|direct
//   overload same as stream, but refusals (503) are expected and measured apart
import { check, sleep } from "k6";
import exec from "k6/execution";
import http from "k6/http";
import { Counter, Trend } from "k6/metrics";

const E = __ENV;
const scenario = E.SCENARIO || "cache";
const direct = E.TARGET === "direct";
const url = E.URL || (direct ? "http://localhost:4000/v1/chat/completions" : "http://localhost:8080/v1/chat/completions");
const rate = Number(E.RATE || 60), vus = Number(E.VUS || 100), duration = E.DURATION || "20s";
const workload = scenario === "cache" ? JSON.parse(open("./data/workload.json")) : [];
const RAMP_S = 5;
const run = E.RUN || String(Date.now());

const hitMs = new Trend("lat_hit", true), semanticMs = new Trend("lat_semantic", true), missMs = new Trend("lat_miss", true);
const okMs = new Trend("lat_ok", true), ttft = new Trend("ttft", true), refusedMs = new Trend("lat_refused", true);
const outcomes = { exact: new Counter("n_exact"), semantic: new Counter("n_semantic"), miss: new Counter("n_miss"), bypass: new Counter("n_bypass") };
const good = new Counter("n_ok"), refused = new Counter("n_refused"), broken = new Counter("n_broken");

export const options = {
  summaryTrendStats: ["avg", "med", "p(95)", "p(99)", "max"],
  scenarios: {
    main: scenario === "cache"
      ? { executor: "constant-arrival-rate", rate, timeUnit: "1s", duration: `${Math.ceil(workload.length / rate)}s`, preAllocatedVUs: 400, maxVUs: 800 }
      : { // Users arrive over RAMP_S seconds. Without that they all run in lockstep and we'd measure one big burst.
          executor: "ramping-vus", startVUs: 0, gracefulStop: "30s",
          stages: [{ duration: `${RAMP_S}s`, target: vus }, { duration, target: vus }],
        },
  },
};

export default function () {
  const i = exec.scenario.iterationInTest;
  const startedAt = Date.now() - exec.scenario.startTime;
  if (scenario === "cache" && i >= workload.length) return;
  const stream = scenario !== "cache";
  const content = stream ? `unique load test prompt ${run} ${i}` : workload[i];
  const res = http.post(url, JSON.stringify({
    model: direct ? "gpt-6-luna" : (E.MODEL || "gpt-6-luna"), stream, messages: [{ role: "user", content }],
  }), {
    timeout: "60s",
    headers: { "content-type": "application/json", authorization: "Bearer sk-loadtest", ...((E.CACHE === "off") && { "x-gateway-cache": "off" }) },
  });
  const ms = res.timings.duration;
  // Ramp-up and cold start don't count toward the results, but a broken answer always does.
  const warm = !stream || startedAt >= RAMP_S * 1000;
  if (res.status === 503) {
    if (warm) { refused.add(1); refusedMs.add(ms); }
    sleep(Number(res.headers["Retry-After"] || 1)); // behave like a client that respects backpressure
    return;
  }
  const complete = res.status === 200 && (!stream || res.body.endsWith("data: [DONE]\n\n"));
  check(res, { "complete answer": () => complete });
  if (!complete) { broken.add(1); return; }
  if (!warm) return;
  good.add(1); okMs.add(ms); ttft.add(res.timings.waiting);
  const cache = res.headers["X-Gateway-Cache"];
  if (cache) outcomes[cache].add(1);
  if (cache === "exact" || cache === "semantic") hitMs.add(ms); else missMs.add(ms);
  if (cache === "semantic") semanticMs.add(ms);
}

export function handleSummary(data) {
  const m = data.metrics, round = (v) => Math.round(v * 100) / 100;
  const out = { scenario, env: { CACHE: E.CACHE, TARGET: E.TARGET, VUS: E.VUS, RATE: E.RATE }, seconds: round(data.state.testRunDurationMs / 1000) };
  for (const [name, metric] of Object.entries(m)) {
    if (/^n_/.test(name)) out[name] = metric.values.count;
    if (/^(lat_|ttft)/.test(name)) out[name] = Object.fromEntries(Object.entries(metric.values).map(([k, v]) => [k, round(v)]));
  }
  if (m.dropped_iterations) out.not_sent = m.dropped_iterations.values.count;
  if (scenario === "cache") out.ok_per_second = round((out.n_ok || 0) / out.seconds);
  return { stdout: JSON.stringify(out) + "\n", ...(E.OUT && { [E.OUT]: JSON.stringify(out, null, 2) + "\n" }) };
}
