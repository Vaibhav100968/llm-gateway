import { createHash } from "node:crypto";

export interface Client { name: string; rps: number; burst: number }

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Parses "name:key[:rps[:burst]]" entries. Returns null for "no auth" when the list is empty. */
export function parseKeys(spec: string, rps: number, burst: number): Map<string, Client> | null {
  const entries = spec.split(",").map((s) => s.trim()).filter(Boolean);
  if (entries.length === 0) return null;
  return new Map(entries.map((entry) => {
    const [name, key, r, b] = entry.split(":");
    if (!name || !key) throw new Error("GATEWAY_KEYS entries must look like name:key[:rps[:burst]]");
    const clientRps = r ? Number(r) : rps;
    const clientBurst = b ? Number(b) : r ? clientRps * 2 : burst;
    if (!(clientRps > 0) || !(clientBurst >= 1)) throw new Error(`Bad rate limit for client ${name}`);
    return [sha(key), { name, rps: clientRps, burst: clientBurst }];
  }));
}

/** Looks up by hash, so comparison time says nothing about how close a guess was. */
export function findClient(keys: Map<string, Client>, authorization: string | undefined): Client | undefined {
  const key = authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  return key ? keys.get(sha(key)) : undefined;
}
