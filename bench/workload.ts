/**
 * Builds the request sequence for the cache benchmark: 1,000 distinct questions,
 * each in two wordings written by different people (Quora duplicates). Popularity
 * follows Zipf's law, like most real query logs. Seeded, so every run is the same.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { loadPairs } from "./threshold.js";

const REQUESTS = 3600, TOPICS = 1000;
let seed = 42;
const random = () => { // mulberry32
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
const topics = (await loadPairs()).filter((p) => p.label === 1).slice(0, TOPICS);
const cumulative: number[] = [];
topics.reduce((sum, _t, i) => (cumulative[i] = sum + 1 / (i + 1)), 0);
const out = Array.from({ length: REQUESTS }, () => {
  const r = random() * cumulative.at(-1)!;
  const t = topics[cumulative.findIndex((c) => c >= r)]!;
  return random() < 0.5 ? t.question1 : t.question2;
});
mkdirSync("bench/data", { recursive: true });
writeFileSync("bench/data/workload.json", JSON.stringify(out));
const seen = new Set<string>();
const repeats = out.filter((q) => (seen.has(q) ? true : (seen.add(q), false))).length;
console.log(`${REQUESTS} requests, ${new Set(out).size} distinct strings, ${((100 * repeats) / REQUESTS).toFixed(1)}% verbatim repeats`);
