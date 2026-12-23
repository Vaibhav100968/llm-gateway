import { createHash } from "node:crypto";
import { EMBED_DIM, type Embedder } from "./embed.js";
import type { Redis } from "./redis.js";
import type { ChatRequest, Usage } from "./types.js";

export interface CachedAnswer { text: string; model: string; provider: string; usage: Usage }
export interface Lookup {
  hit?: CachedAnswer & { kind: "exact" | "semantic"; similarity: number };
  /** Kept from the lookup so storing the answer doesn't embed the prompt twice. */
  vector?: Float32Array;
}

const INDEX = "idx:cache";
// MiniLM only reads the first 256 tokens. Two long prompts that share an opening
// would look identical to it, so long prompts only get the exact cache.
const MAX_SEMANTIC_CHARS = 800;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const bytes = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);

/** Everything except the final message. Must match exactly even for a semantic hit. */
function scopeOf(client: string, req: ChatRequest): string {
  return sha(JSON.stringify([
    client, req.model, req.messages.slice(0, -1).map((m) => [m.role, m.content]),
    req.max_completion_tokens ?? req.max_tokens ?? null, req.temperature ?? null,
  ]));
}

/**
 * A missing "?" alone moves MiniLM's similarity by almost 0.1. Remove differences
 * that carry no meaning before embedding, so the threshold judges the words.
 */
export function normalize(prompt: string): string {
  return prompt.toLowerCase().replace(/’/g, "'")
    .replace(/\b(what|who|where|when|how|that|it|there)'s\b/g, "$1 is")
    .replace(/\s+/g, " ").trim().replace(/[\s?!.]+$/, "");
}

const NEGATIONS = /\b(not|no|never|without|cannot|\w+n['’]t)\b/i;

/**
 * Embeddings barely move when a number or a "not" changes, yet the right answer
 * flips. Refuse the match when the two prompts disagree on either.
 */
export function sameSpecifics(a: string, b: string): boolean {
  const nums = (s: string) => (s.match(/\d+(?:\.\d+)?/g) ?? []).sort().join(",");
  return nums(a) === nums(b) && NEGATIONS.test(a) === NEGATIONS.test(b);
}

export class ResponseCache {
  private indexReady = false;

  constructor(
    private redis: Redis,
    private embed: Embedder | null,
    private opts: { threshold: number; ttlS: number },
  ) {}

  private async ensureIndex() {
    if (this.indexReady) return;
    try {
      await this.redis.ft.create(
        INDEX,
        {
          scope: { type: "TAG" },
          vec: { type: "VECTOR", ALGORITHM: "HNSW", TYPE: "FLOAT32", DIM: EMBED_DIM, DISTANCE_METRIC: "COSINE" },
        },
        { ON: "HASH", PREFIX: "sem:" },
      );
    } catch (err) {
      if (!/already exists/i.test((err as Error).message)) throw err;
    }
    this.indexReady = true;
  }

  async lookup(client: string, req: ChatRequest): Promise<Lookup> {
    const scope = scopeOf(client, req);
    const prompt = req.messages.at(-1)!.content;
    const exact = await this.redis.get(`exact:${scope}:${sha(prompt)}`);
    if (exact) return { hit: { ...(JSON.parse(exact) as CachedAnswer), kind: "exact", similarity: 1 } };
    if (!this.embed || prompt.length > MAX_SEMANTIC_CHARS) return {};

    const vector = await this.embed(normalize(prompt));
    try {
      await this.ensureIndex();
      // Take a few neighbours: the closest may fail the specifics check while the next one passes.
      const res = await this.redis.ft.search(INDEX, `(@scope:{${scope}})=>[KNN 3 @vec $v AS dist]`, {
        PARAMS: { v: bytes(vector) }, RETURN: ["dist", "prompt", "answer"], SORTBY: "dist", DIALECT: 2,
      });
      for (const { value } of res.documents) {
        const doc = value as { dist: string; prompt?: string; answer?: string };
        const similarity = 1 - Number(doc.dist); // Redis returns cosine distance
        if (similarity < this.opts.threshold) break;
        if (!doc.answer || !doc.prompt || !sameSpecifics(prompt, doc.prompt)) continue;
        return { vector, hit: { ...(JSON.parse(doc.answer) as CachedAnswer), kind: "semantic", similarity } };
      }
      return { vector };
    } catch (err) {
      if (!/index not found|no such index/i.test((err as Error).message)) throw err;
      // Redis restarted empty. Rebuild the index and call this a miss, but keep
      // the vector so the answer still gets stored with it.
      this.indexReady = false;
      await this.ensureIndex();
      return { vector };
    }
  }

  async store(client: string, req: ChatRequest, answer: CachedAnswer, vector?: Float32Array) {
    const scope = scopeOf(client, req);
    const prompt = req.messages.at(-1)!.content;
    const id = `${scope}:${sha(prompt)}`;
    const json = JSON.stringify(answer);
    const tx = this.redis.multi().set(`exact:${id}`, json, { EX: this.opts.ttlS });
    if (vector) tx.hSet(`sem:${id}`, { scope, prompt, answer: json, vec: bytes(vector) }).expire(`sem:${id}`, this.opts.ttlS);
    await tx.exec();
  }
}
