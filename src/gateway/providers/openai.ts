import OpenAI from "openai";
import type { FinishReason, Provider } from "../types.js";

export function openaiProvider(apiKey: string, baseURL: string): Provider {
  // Retries belong to the router, which can also switch provider.
  const client = new OpenAI({ apiKey, baseURL, maxRetries: 0 });
  return {
    async *stream(model, req, signal) {
      const maxTokens = req.max_completion_tokens ?? req.max_tokens;
      const stream = await client.chat.completions.create(
        {
          model,
          messages: req.messages,
          stream: true,
          stream_options: { include_usage: true },
          ...(maxTokens !== undefined && { max_completion_tokens: maxTokens }),
          ...(req.temperature !== undefined && { temperature: req.temperature }),
        },
        { signal },
      );
      let finish: FinishReason | undefined;
      let usage;
      for await (const chunk of stream) {
        const choice = chunk.choices[0];
        if (choice?.delta?.content) yield { type: "text", text: choice.delta.content };
        if (choice?.finish_reason) {
          finish = choice.finish_reason === "length" || choice.finish_reason === "content_filter" ? choice.finish_reason : "stop";
        }
        if (chunk.usage) {
          usage = { promptTokens: chunk.usage.prompt_tokens, completionTokens: chunk.usage.completion_tokens };
        }
      }
      if (!finish) throw new Error("openai stream ended early");
      yield { type: "end", finish, usage };
    },
  };
}
