import { MODELS, ROUTES, type ProviderName } from "../shared/catalog.js";
import { Breaker } from "./breaker.js";
import { GatewayError, type ChatRequest, type Provider, type StreamPart } from "./types.js";

export interface RouterOptions {
  providers: Partial<Record<ProviderName, Provider>>;
  firstTokenTimeoutMs: number;
  idleTimeoutMs: number;
  breakerFailures: number;
  breakerCooldownMs: number;
  autoSmartChars: number;
  onAttemptFailed?: (model: string, reason: string) => void;
}

export interface Routed {
  model: string;
  provider: ProviderName;
  /** Models we tried or skipped before this one answered. */
  fallbacks: number;
  parts: AsyncIterable<StreamPart>;
}

const RETRY_DELAY_MS = 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const statusOf = (err: unknown): number | undefined => {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : undefined;
};

export class Router {
  readonly breakers = new Map<string, Breaker>();

  constructor(private opts: RouterOptions) {
    for (const m of Object.values(MODELS)) {
      if (opts.providers[m.provider]) this.breakers.set(m.id, new Breaker(opts.breakerFailures, opts.breakerCooldownMs));
    }
  }

  /** Turns the requested model name into an ordered list of models to try. */
  chainFor(req: ChatRequest): string[] {
    let route = req.model;
    if (route === "auto") {
      const chars = req.messages.reduce((n, m) => n + m.content.length, 0);
      route = chars > this.opts.autoSmartChars ? "smart" : "fast";
    }
    const chain = Object.hasOwn(ROUTES, route) ? ROUTES[route]! : undefined;
    if (!chain) throw new GatewayError(404, "model_not_found", `Unknown model "${req.model}"`);
    const usable = chain.filter((id) => this.breakers.has(id));
    if (usable.length === 0) throw new GatewayError(503, "no_provider", "No provider is configured for this model");
    return usable;
  }

  /**
   * Resolves once a model has produced its first part. Up to that point nothing
   * has reached the client, so switching model is invisible to them. After it,
   * a failure has to surface as an error: we can't unsend half an answer.
   */
  async route(req: ChatRequest, signal: AbortSignal): Promise<Routed> {
    const chain = this.chainFor(req);
    let lastError: unknown;
    for (const [i, model] of chain.entries()) {
      const breaker = this.breakers.get(model)!;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!breaker.allow()) {
          this.opts.onAttemptFailed?.(model, "circuit_open");
          break;
        }
        try {
          const parts = await this.start(model, req, signal, breaker);
          return { model, provider: MODELS[model]!.provider, fallbacks: i, parts };
        } catch (err) {
          if (signal.aborted) { breaker.neutral(); throw signal.reason; }
          lastError = err;
          const status = statusOf(err);
          if (status === 400 || status === 413 || status === 422) {
            // The request itself is bad. Another provider would reject it too.
            breaker.neutral();
            throw new GatewayError(status, "invalid_request", (err as Error).message);
          }
          breaker.failure();
          const timedOut = err instanceof AttemptTimeout;
          this.opts.onAttemptFailed?.(model, timedOut ? "timeout" : status ? String(status) : "network");
          // One quick retry for blips. Not after a timeout (too slow already),
          // a 429 (we'd make it worse) or an auth error (it won't fix itself).
          const blip = !timedOut && (status === undefined || status >= 500);
          if (!blip || attempt === 1) break;
          await sleep(RETRY_DELAY_MS * (0.5 + Math.random()));
        }
      }
    }
    if (statusOf(lastError) === 429) throw new GatewayError(429, "provider_rate_limited", "All providers are rate limiting us", 2);
    throw new GatewayError(502, "all_providers_failed", "Every provider for this model is failing");
  }

  private async start(model: string, req: ChatRequest, signal: AbortSignal, breaker: Breaker): Promise<AsyncIterable<StreamPart>> {
    const provider = this.opts.providers[MODELS[model]!.provider]!;
    const attempt = new AbortController();
    const it = provider.stream(model, req, AbortSignal.any([signal, attempt.signal]))[Symbol.asyncIterator]();
    const next = async (ms: number) => {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => { const e = new AttemptTimeout(`${model} sent nothing for ${ms}ms`); attempt.abort(e); reject(e); }, ms);
      });
      const pending = it.next();
      pending.catch(() => {}); // if the timeout wins the race, this rejects later with no one listening
      try { return await Promise.race([pending, timeout]); } finally { clearTimeout(timer); }
    };
    const first = await next(this.opts.firstTokenTimeoutMs);
    const idle = this.opts.idleTimeoutMs;
    return (async function* () {
      let settled = false;
      try {
        let r = first;
        while (!r.done) {
          if (r.value.type === "end") { settled = true; breaker.success(); }
          yield r.value;
          r = await next(idle);
        }
      } catch (err) {
        if (!signal.aborted && !settled) { settled = true; breaker.failure(); }
        throw err;
      } finally {
        if (!settled) breaker.neutral();
        attempt.abort(); // stop the upstream call if the consumer quit early
      }
    })();
  }
}

class AttemptTimeout extends Error {}
