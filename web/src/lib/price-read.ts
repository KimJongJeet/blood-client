import "server-only";
import { PublicKey } from "@solana/web3.js";
import { bloodFindAccounts, bloodReadQuoteAccounts } from "./blood-chain";
import { type BloodSource, mergeBloodSources } from "./blood-rpc";
import { type Get, unread } from "./book";
import { readMarket } from "./node";
import { bytesOf } from "./rpc";
import type { Find } from "./venue-read";

// What the routes of the prices read with: accounts as they are right now, and the accounts of a program that name a token.

type Found = Awaited<ReturnType<Find>>;

/** The pools of a pair stay the same for a while. If there are none, one may be opened any moment. Whoever could not say it is
 *  asked again right away. */
const [FOUND_MS, NONE_MS, FAILED_MS] = [60_000, 10_000, 1_500];
/** Nobody waits longer than this for a look around. What comes later is there for the next one who asks. */
const LOOK_MS = 1_800;
const MOST_FOUND = 500;
const found = new Map<string, { until: number; items: Promise<Found> }>();

/** The address of a pool stands first in the rows of the engine, and its exchange behind it. They are asked for this often. */
const POOL_ROWS_SECONDS = 5;

/** The pools that the engine has seen a token traded in. It may not know all of them, and it knows nothing of some tokens. */
export async function poolsSeen(mint: string): Promise<PublicKey[]> {
  try {
    const text = await readMarket(`/market/pools/${mint}`, POOL_ROWS_SECONDS);
    const rows = text ? (JSON.parse(text) as { pools?: unknown }).pools : null;
    return Array.isArray(rows) ? rows.flatMap((row) => (Array.isArray(row) && typeof row[0] === "string" ? [new PublicKey(row[0])] : [])) : [];
  } catch {
    return [];
  }
}

export function priceReads() {
  const sources: BloodSource[] = [];
  const slots: number[] = [];
  let rpcCalls = 0;

  /** All accounts in one question, so that every number is of the same moment. */
  const get: Get = async (keys, still = []) => {
    if (keys.length === 0) return [];
    const { value, source, slot } = await bloodReadQuoteAccounts(keys.map(String), still.map(String));
    sources.push(source);
    slots.push(slot);
    return value.map((account) => account && { owner: account.owner, data: bytesOf(account) });
  };

  const find: Find = async (program, size, keys, from, to) => {
    const name = [program, size, ...keys.flat(), from, to].join(" ");
    let look = found.get(name);
    if (look && look.until > Date.now()) {
      sources.push("blood-hybrid-cache");
    } else {
      rpcCalls++;
      sources.push("blood-state");
      const items = bloodFindAccounts(program.toBase58(), size, keys.map(([at, key]) => [at, key.toBase58()]), from, to).then((all) => all.map(({ address, data }) => ({ address: new PublicKey(address), data })));
      const asked = { until: Date.now() + FOUND_MS, items };
      items.then((all) => (all.length ? FOUND_MS : NONE_MS), () => FAILED_MS).then((ms) => (asked.until = Date.now() + ms));
      found.delete(name);
      if (found.size >= MOST_FOUND) found.delete(found.keys().next().value!);
      found.set(name, asked);
      look = asked;
    }
    const { items } = look;
    let timer: ReturnType<typeof setTimeout>;
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(unread()), LOOK_MS)));
    return Promise.race([items, late]).finally(() => clearTimeout(timer));
  };

  /** Where all of this came from, and the slot that it is right at. */
  const origin = () => ({
    "X-Blood-Source": sources.length ? mergeBloodSources(sources) : "blood-hybrid-cache",
    "X-Blood-Rpc-Calls": String(rpcCalls),
    "X-Blood-Slot": slots.length ? String(Math.min(...slots)) : "",
  });

  return { get, find, origin };
}
