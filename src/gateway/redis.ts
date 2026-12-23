import { createClient } from "redis";

export function makeRedis(url: string, onError: (e: Error) => void) {
  const client = createClient({
    url,
    // While disconnected, fail at once instead of queueing. Callers treat a
    // Redis failure as "no cache", so waiting would only add latency.
    disableOfflineQueue: true,
    socket: { connectTimeout: 2_000, reconnectStrategy: (n) => Math.min(100 * 2 ** n, 3_000) },
  });
  client.on("error", onError);
  return client;
}

export type Redis = ReturnType<typeof makeRedis>;
