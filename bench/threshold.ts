/**
 * Picks the semantic cache threshold from data. Uses Quora question pairs that
 * people labelled "same question" or "not". For each threshold we ask: of the
 * pairs we'd serve from cache, how many are really the same question?
 *
 *   npx tsx bench/threshold.ts
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { normalize, sameSpecifics } from "../src/gateway/cache.js";
import { loadEmbedder } from "../src/gateway/embed.js";

interface Pair { question1: string; question2: string; label: 0 | 1 }
const FILE = "bench/data/qqp.json";
const PAGES = 40;

export async function loadPairs(): Promise<Pair[]> {
  if (existsSync(FILE)) return JSON.parse(readFileSync(FILE, "utf8")) as Pair[];
  const pairs: Pair[] = [];
  for (let page = 0; page < PAGES; page += 8) {
    const got = await Promise.all(Array.from({ length: 8 }, async (_, i) => {
      const res = await fetch(`https://datasets-server.huggingface.co/rows?dataset=nyu-mll%2Fglue&config=qqp&split=validation&offset=${(page + i) * 1000}&length=100`);
      if (!res.ok) throw new Error(`dataset download failed: ${res.status}`);
      return ((await res.json()) as { rows: { row: Pair }[] }).rows.map((r) => r.row);
    }));
    pairs.push(...got.flat());
  }
  mkdirSync("bench/data", { recursive: true });
  writeFileSync(FILE, JSON.stringify(pairs));
  return pairs;
}

if (process.argv[1]?.endsWith("threshold.ts")) {
  const pairs = await loadPairs();
  const embed = await loadEmbedder(".models");
  const t0 = performance.now();
  const scored: (Pair & { sim: number; guard: boolean })[] = [];
  for (const p of pairs) {
    const [a, b] = [await embed(normalize(p.question1)), await embed(normalize(p.question2))];
    let sim = 0;
    for (let i = 0; i < a.length; i++) sim += a[i]! * b[i]!;
    scored.push({ ...p, sim, guard: sameSpecifics(p.question1, p.question2) });
  }
  const perEmbed = (performance.now() - t0) / (pairs.length * 2);
  const dupes = pairs.filter((p) => p.label === 1).length;
  const table = [0.8, 0.85, 0.88, 0.9, 0.92, 0.94, 0.95, 0.96, 0.97, 0.98].map((threshold) => {
    const stat = (guarded: boolean) => {
      const hits = scored.filter((s) => s.sim >= threshold && (!guarded || s.guard));
      const right = hits.filter((s) => s.label === 1).length;
      return { hits: hits.length, precision: +(right / hits.length).toFixed(3), recall: +(right / dupes).toFixed(3) };
    };
    const g = stat(true);
    return { threshold, precision_no_guard: stat(false).precision, precision: g.precision, recall: g.recall, hits: g.hits };
  });
  console.log(`${pairs.length} pairs, ${dupes} labelled duplicate, ${perEmbed.toFixed(2)} ms per embedding`);
  console.table(table);
  mkdirSync("bench/results", { recursive: true });
  writeFileSync("bench/results/threshold.json", JSON.stringify({ pairs: pairs.length, duplicates: dupes, table }, null, 2) + "\n");
  console.log("\nWrong hits at 0.95:");
  for (const s of scored.filter((s) => s.sim >= 0.95 && s.guard && s.label === 0).slice(0, 12)) console.log(`  ${s.sim.toFixed(3)}  ${s.question1}  |  ${s.question2}`);
}
