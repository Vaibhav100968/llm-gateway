// Prices are USD per 1M tokens, checked Dec 2026 against
// platform.claude.com and developers.openai.com/api/docs/pricing.
export type ProviderName = "anthropic" | "openai";

export interface ModelInfo {
  id: string;
  provider: ProviderName;
  inputPrice: number;
  outputPrice: number;
  /** Some models switch to a higher rate card for very long prompts. */
  longPrompt?: { overTokens: number; inputPrice: number; outputPrice: number };
}

export const MODELS: Record<string, ModelInfo> = {
  "claude-haiku-5-5": {
    id: "claude-haiku-5-5", provider: "anthropic", inputPrice: 0.1, outputPrice: 0.5,
    longPrompt: { overTokens: 100_000, inputPrice: 0.5, outputPrice: 2.5 },
  },
  "gpt-6-luna": { id: "gpt-6-luna", provider: "openai", inputPrice: 0.1, outputPrice: 0.5 },
  "claude-sonnet-5-6": { id: "claude-sonnet-5-6", provider: "anthropic", inputPrice: 2, outputPrice: 10 },
  "gpt-6.1-terra": { id: "gpt-6.1-terra", provider: "openai", inputPrice: 1, outputPrice: 5 },
};

/** Ordered: the first healthy entry serves the request, the rest are fallbacks. */
export const ROUTES: Record<string, string[]> = {
  fast: ["claude-haiku-5-5", "gpt-6-luna"],
  smart: ["claude-sonnet-5-6", "gpt-6.1-terra"],
  // Naming a model puts it first, with its peer from the other provider behind it.
  "claude-haiku-5-5": ["claude-haiku-5-5", "gpt-6-luna"],
  "gpt-6-luna": ["gpt-6-luna", "claude-haiku-5-5"],
  "claude-sonnet-5-6": ["claude-sonnet-5-6", "gpt-6.1-terra"],
  "gpt-6.1-terra": ["gpt-6.1-terra", "claude-sonnet-5-6"],
};

export function costUsd(modelId: string, promptTokens: number, completionTokens: number): number {
  const m = MODELS[modelId];
  if (!m) return 0;
  const rate = m.longPrompt && promptTokens > m.longPrompt.overTokens ? m.longPrompt : m;
  return (promptTokens * rate.inputPrice + completionTokens * rate.outputPrice) / 1_000_000;
}
