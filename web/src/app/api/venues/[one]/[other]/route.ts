import { PublicKey } from "@solana/web3.js";
import { bloodReadQuoteAccounts } from "@/lib/blood-chain";
import { type BloodSource, mergeBloodSources } from "@/lib/blood-rpc";
import type { Get } from "@/lib/book";
import { isTooMuch } from "@/lib/pace";
import { type Account, ADDRESS, bytesOf, refuse, rpc } from "@/lib/rpc";
import { SOL_MINT, USDC_MINT } from "@/lib/token";
import { type Find, readVenues, tradesAgainst } from "@/lib/venue-read";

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

/** What coins are paid with. */
const MONEY = [SOL_MINT, USDC_MINT];
/** As with a price on pump.fun: old after a second, and the next one is asked for while this one still goes out. */
const KEEP = { "cache-control": "public, max-age=0, s-maxage=1, stale-while-revalidate=1" };
/** A first look at a pair is six questions to the chain. So much of that a visitor may ask for in a minute. */
const MOST = 90;

/** The pools of Raydium and Meteora for two tokens. If there are none, it says what the coin of the two trades against. */
export async function GET(request: Request, { params }: RouteContext<"/api/venues/[one]/[other]">) {
  if (isTooMuch(request, "venues", MOST)) return refuse("Too much at once. Wait a minute.", 429);
  const names = Object.values(await params);
  let keys: PublicKey[];
  try {
    if (!names.every((name) => ADDRESS.test(name)) || names[0] === names[1]) throw 0;
    keys = names.map((name) => new PublicKey(name));
  } catch {
    return refuse("These are no two addresses.", 400);
  }

  const sources: BloodSource[] = [];
  let rpcCalls = 0;

  const get: Get = async (accounts) => {
    if (accounts.length === 0) return [];
    const res = await bloodReadQuoteAccounts(accounts.map(String));
    sources.push(res.source);
    rpcCalls += res.rpcCalls;
    return res.value.map((account) => account && { owner: account.owner, data: bytesOf(account) });
  };

  const find: Find = async (program, size, memcmpKeys, from, to) => {
    const cacheKey = discoveryKey(program, size, memcmpKeys, from, to);
    const cached = readDiscoveryCache(cacheKey, Date.now());
    if (cached) {
      sources.push("blood-hybrid-cache");
      return cached;
    }
    const filters = [{ dataSize: size }, ...memcmpKeys.map(([offset, key]) => ({ memcmp: { offset, bytes: key.toBase58() } }))];
    const { accounts } = await rpc<{ accounts: { pubkey: string; account: Account }[] }>("getProgramAccountsV2", program.toBase58(), { encoding: "base64", commitment: "confirmed", filters, dataSlice: { offset: from, length: to - from }, limit: 1_000 });
    rpcCalls += 1;
    sources.push("rpc-fallback");
    const items = accounts.map(({ pubkey, account }) => ({ address: new PublicKey(pubkey), data: bytesOf(account) }));
    writeDiscoveryCache(cacheKey, items, Date.now());
    return items;
  };

  try {
    const venues = await readVenues(keys[0], keys[1], find, get);
    const coins = keys.filter((key) => !MONEY.includes(key.toBase58()));
    const against = venues.length || coins.length !== 1 ? null : await tradesAgainst(coins[0], find, get);
    const headers = {
      ...KEEP,
      "X-Blood-Source": sources.length ? mergeBloodSources(sources) : "blood-hybrid-cache",
      "X-Blood-Rpc-Calls": String(rpcCalls),
    };
    return Response.json({ venues, against: against?.toBase58() ?? null }, { headers });
  } catch {
    return refuse("There is no price right now. Try again.", 502);
  }
}
