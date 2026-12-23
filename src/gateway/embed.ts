import { env, pipeline } from "@huggingface/transformers";

export const EMBED_DIM = 384;
export type Embedder = (text: string) => Promise<Float32Array>;

/** all-MiniLM-L6-v2, 8-bit, run in-process. No API key, no network hop, no cost per call. */
export async function loadEmbedder(cacheDir: string): Promise<Embedder> {
  env.cacheDir = cacheDir;
  const pipe = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", {
    dtype: "q8",
    session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
  });
  const embed: Embedder = async (text) => (await pipe(text, { pooling: "mean", normalize: true })).data as Float32Array;
  await embed("warm up");
  return embed;
}
