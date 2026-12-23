import { z } from "zod";

const textPart = z.object({ type: z.literal("text"), text: z.string() });
const message = z.object({
  role: z.enum(["system", "developer", "user", "assistant"]),
  content: z.union([z.string(), z.array(textPart).min(1).transform((p) => p.map((x) => x.text).join("\n"))]),
});

/**
 * The text subset of OpenAI's chat completions request. strictObject on purpose:
 * silently dropping something like `tools` would give the caller a wrong answer.
 */
export const chatRequestSchema = z.strictObject({
  model: z.string().default("auto"),
  messages: z.array(message).min(1),
  stream: z.boolean().default(false),
  stream_options: z.object({ include_usage: z.boolean().optional() }).optional(),
  max_tokens: z.number().int().positive().optional(),
  max_completion_tokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  user: z.string().optional(),
});

export type ChatRequest = z.infer<typeof chatRequestSchema>;
export type FinishReason = "stop" | "length" | "content_filter";

export interface Usage { promptTokens: number; completionTokens: number }

export type StreamPart =
  | { type: "text"; text: string }
  | { type: "end"; finish: FinishReason; usage?: Usage };

export interface Provider {
  stream(model: string, req: ChatRequest, signal: AbortSignal): AsyncIterable<StreamPart>;
}

/** An error we want the client to see, with a status. */
export class GatewayError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly retryAfterS?: number) {
    super(message);
  }
}
