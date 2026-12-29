import { PublicKey } from "@solana/web3.js";
import { bloodReadQuoteAccounts } from "@/lib/blood-chain";
import { type BloodSource, mergeBloodSources } from "@/lib/blood-rpc";
import type { Get } from "@/lib/book";
import { readLaunchCurve } from "@/lib/launch-curves-read";
import { isTooMuch } from "@/lib/pace";
import { type Account, ADDRESS, bytesOf, refuse, rpc } from "@/lib/rpc";
import type { Find } from "@/lib/venue-read";

const DISCOVERY_TTL_MS = 60_000;
const DISCOVERY_MAX = 500;

interface FoundAccount {
  address: PublicKey;
  data: Uint8Array;
}

const discoveryCache = new Map<string, { until: number; items: FoundAccount[] }>();

function discoveryKey(
  program: PublicKey,
  size: number,
  keys: [number, PublicKey][],
  from: number,
  to: number,
): string {
  const memcmp = keys.map(([offset, key]) => `${offset}:${key.toBase58()}`).join(",");
  return `${program.toBase58()}|${size}|${memcmp}|${from}|${to}`;
}

function readDiscoveryCache(cacheKey: string, now: number): FoundAccount[] | null {
  const hit = discoveryCache.get(cacheKey);
  if (!hit) return null;
  if (hit.until <= now) {
    discoveryCache.delete(cacheKey);
    return null;
  }
  discoveryCache.delete(cacheKey);
  discoveryCache.set(cacheKey, hit);
  return hit.items;
}

function writeDiscoveryCache(cacheKey: string, items: FoundAccount[], now: number): void {
  discoveryCache.delete(cacheKey);
  if (discoveryCache.size >= DISCOVERY_MAX) {
    const oldest = discoveryCache.keys().next().value;
    if (oldest !== undefined) discoveryCache.delete(oldest);
  }
  discoveryCache.set(cacheKey, { until: now + DISCOVERY_TTL_MS, items });
}

const KEEP = { "cache-control": "public, max-age=0, s-maxage=1, stale-while-revalidate=1" };

/** An active Raydium LaunchLab or Meteora DBC curve for a token mint, with everything needed to quote and swap. */
export async function GET(request: Request, { params }: { params: Promise<{ mint: string }> }) {
  if (isTooMuch(request, "launch-curve", 120)) return refuse("Too much at once. Wait a minute.", 429);
  const { mint } = await params;
  let key: PublicKey;
  try {
    if (!ADDRESS.test(mint)) throw 0;
    key = new PublicKey(mint);
  } catch {
    return refuse("This is no address.", 400);
  }

  const sources: BloodSource[] = [];
  let rpcCalls = 0;

  const get: Get = async (keys) => {
    if (keys.length === 0) return [];
    const res = await bloodReadQuoteAccounts(keys.map(String));
    sources.push(res.source);
    rpcCalls += res.rpcCalls;
    return res.value.map((account) => account && { owner: account.owner, data: bytesOf(account) });
  };

  const find: Find = async (program, size, keys, from, to) => {
    const cacheKey = discoveryKey(program, size, keys, from, to);
    const cached = readDiscoveryCache(cacheKey, Date.now());
    if (cached) {
      sources.push("blood-hybrid-cache");
      return cached;
    }
    const filters = [{ dataSize: size }, ...keys.map(([offset, key]) => ({ memcmp: { offset, bytes: key.toBase58() } }))];
    const { accounts } = await rpc<{ accounts: { pubkey: string; account: Account }[] }>("getProgramAccountsV2", program.toBase58(), {
      encoding: "base64",
      commitment: "confirmed",
      filters,
      dataSlice: { offset: from, length: to - from },
      limit: 1_000,
    });
    rpcCalls += 1;
    sources.push("rpc-fallback");
    const items = accounts.map(({ pubkey, account }) => ({ address: new PublicKey(pubkey), data: bytesOf(account) }));
    writeDiscoveryCache(cacheKey, items, Date.now());
    return items;
  };

  try {
    const curve = await readLaunchCurve(key, find, get);
    const headers = {
      ...KEEP,
      "X-Blood-Source": sources.length ? mergeBloodSources(sources) : "blood-hybrid-cache",
      "X-Blood-Rpc-Calls": String(rpcCalls),
    };
    return curve
      ? Response.json({ curve }, { headers })
      : Response.json({ error: "This is no LaunchLab or DBC curve." }, { status: 404, headers });
  } catch {
    return refuse("There is no price right now. Try again.", 502);
  }
}
