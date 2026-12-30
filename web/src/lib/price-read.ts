import "server-only";
import { PublicKey } from "@solana/web3.js";
import { bloodFindAccounts, bloodFullestAccounts, bloodReadQuoteAccounts } from "./blood-chain";
import { type BloodSource, mergeBloodSources } from "./blood-rpc";
import { type Get, unread } from "./book";
import { readMarket } from "./node";
import { inTime } from "./patience";
import { bytesOf, rpcSlowly } from "./rpc";
import type { Find, Held } from "./venue-read";

// What the routes of the prices read with: accounts as they are right now, who has the most of a token, and the accounts of a
// program that name it.

/** The pools of a pair stay the same for a while. If there are none, one may be opened any moment. Whoever could not say it is
 *  asked again right away. */
const [FOUND_MS, NONE_MS, FAILED_MS] = [60_000, 10_000, 1_500];
/** But what has taken our state long is not asked for again before so many times as long has passed. */
const REST = 10;
/** Nobody waits longer than this for a look around. What comes later is there for the next one who asks. */
const LOOK_MS = 1_800;
const MOST_FOUND = 500;
const found = new Map<string, { until: number; items: Promise<unknown[]> }>();
/** So many of the accounts with a token are looked at, the fullest ones. */
const MOST_HELD = 300;

/** The address of a pool stands first in the rows of the engine, and its exchange behind it. They are asked for this often, and
 *  nobody waits for them longer than this. */
const [POOL_ROWS_SECONDS, POOL_ROWS_MS] = [5, 1_000];

/** The pools that the engine has seen a token traded in. It may not know all of them, and it knows nothing of some tokens. */
export async function poolsSeen(mint: string): Promise<PublicKey[]> {
  try {
    const text = await inTime(readMarket(`/market/pools/${mint}`, POOL_ROWS_SECONDS), POOL_ROWS_MS, null);
    const rows = text ? (JSON.parse(text) as { pools?: unknown }).pools : null;
    return Array.isArray(rows) ? rows.flatMap((row) => (Array.isArray(row) && typeof row[0] === "string" ? [new PublicKey(row[0])] : [])) : [];
  } catch {
    return [];
  }
}

export function priceReads() {
  const sources: BloodSource[] = [];
  const slots: number[] = [];
  const looks: Promise<unknown>[] = [];
  let rpcCalls = 0;

  /** All accounts in one question, so that every number is of the same moment. */
  const get: Get = async (keys, still = []) => {
    if (keys.length === 0) return [];
    const { value, source, slot } = await bloodReadQuoteAccounts(keys.map(String), still.map(String));
    sources.push(source);
    slots.push(slot);
    return value.map((account) => account && { owner: account.owner, data: bytesOf(account) });
  };

  /** Asks once for all who want to know it, and keeps the answer for a while. */
  const look = <T>(name: string, ask: () => Promise<T[]>): Promise<T[]> => {
    let it = found.get(name) as { until: number; items: Promise<T[]> } | undefined;
    if (it && it.until > Date.now()) {
      sources.push("blood-hybrid-cache");
    } else {
      rpcCalls++;
      sources.push("blood-state");
      const start = Date.now();
      const asked = { until: start + FOUND_MS, items: ask() };
      asked.items.then((all) => (all.length ? FOUND_MS : NONE_MS), () => FAILED_MS).then((ms) => (asked.until = Date.now() + Math.max(ms, REST * (Date.now() - start))));
      found.delete(name);
      if (found.size >= MOST_FOUND) found.delete(found.keys().next().value!);
      found.set(name, asked);
      it = asked;
    }
    const { items } = it;
    looks.push(items);
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(unread()), LOOK_MS)));
    return Promise.race([items, late]).finally(() => clearTimeout(timer));
  };

  const find: Find = (program, size, keys, from, to) =>
    look([program, size, ...keys.flat(), from, to].join(" "), async () => {
      const all = await bloodFindAccounts(program.toBase58(), size, keys.map(([at, key]) => [at, key.toBase58()]), from, to, rpcSlowly);
      return all.map(({ address, data }) => ({ address: new PublicKey(address), data }));
    });

  const held: Held = (coin) =>
    look(`held ${coin}`, async () => {
      // The other one of the two token programs would look for it in vain, and that takes long if many have it.
      const [mint] = await get([coin], [coin]);
      if (mint === undefined) throw unread();
      const { accounts } = mint ? await bloodFullestAccounts(coin.toBase58(), mint.owner, MOST_HELD) : { accounts: [] };
      return accounts.map(({ address, owner, amount }) => ({ address: new PublicKey(address), owner: new PublicKey(owner), amount }));
    });

  /** Comes when nobody is looking around any more, for whoever has not waited for it. */
  const rest = () => Promise.allSettled(looks);

  /** Where all of this came from, and the slot that it is right at. */
  const origin = () => ({
    "X-Blood-Source": sources.length ? mergeBloodSources(sources) : "blood-hybrid-cache",
    "X-Blood-Rpc-Calls": String(rpcCalls),
    "X-Blood-Slot": slots.length ? String(Math.min(...slots)) : "",
  });

  return { get, find, held, origin, rest };
}
