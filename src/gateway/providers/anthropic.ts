import Anthropic from "@anthropic-ai/sdk";
import type { FinishReason, Provider } from "../types.js";

const DEFAULT_MAX_TOKENS = 4096; // Anthropic requires a value, OpenAI callers often send none.

const finishFor = (stop: string | null): FinishReason =>
  stop === "max_tokens" ? "length" : stop === "refusal" ? "content_filter" : "stop";

export function anthropicProvider(apiKey: string, baseURL: string): Provider {
  const client = new Anthropic({ apiKey, baseURL, maxRetries: 0 });
  return {
    async *stream(model, req, signal) {
      // Anthropic takes system text as its own field, not as a message.
      const system = req.messages.filter((m) => m.role === "system" || m.role === "developer").map((m) => m.content).join("\n\n");
      const messages = req.messages.flatMap((m) =>
        m.role === "user" || m.role === "assistant" ? [{ role: m.role, content: m.content }] : [],
      );
      // temperature is not forwarded: current Claude models reject it with a 400.
      const stream = await client.messages.create(
        {
          model,
          messages,
          stream: true,
          max_tokens: req.max_completion_tokens ?? req.max_tokens ?? DEFAULT_MAX_TOKENS,
          ...(system && { system }),
          // Haiku thinks by default, which would eat small max_tokens caps. Sonnet can't turn it off.
          ...(model.startsWith("claude-haiku") ? { thinking: { type: "disabled" as const } } : { output_config: { effort: "low" as const } }),
        },
        { signal },
      );
      let promptTokens = 0;
      let completionTokens = 0;
      let finish: FinishReason | undefined;
      let done = false;
      for await (const event of stream) {
        if (event.type === "message_start") {
          promptTokens = event.message.usage.input_tokens;
        } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
          yield { type: "text", text: event.delta.text };
        } else if (event.type === "message_delta") {
          completionTokens = event.usage.output_tokens;
          finish = finishFor(event.delta.stop_reason);
        } else if (event.type === "message_stop") {
          done = true;
        }
      }
      if (!done || !finish) throw new Error("anthropic stream ended early");
      yield { type: "end", finish, usage: { promptTokens, completionTokens } };
    },
  };
}
