import "server-only";
import { PublicKey } from "@solana/web3.js";
import { WSOL } from "./amm";
import { lastGood } from "./last-good";
import type { Launched } from "./launchpad-read";
import { readNodeDirect } from "./node";
import { FINDS_OURS, isOurs, readSplit } from "./pad/ours";
import { curveOf, FEES } from "./pump-trade";
import { type Account, bytesOf, rpc } from "./rpc";

// All coins that came out of our launchpad, as the chain has them right now: one question to our own node finds their splits.

/** So many accounts are asked for at once. */
const ONCE = 100;
/** Where a curve says what it is paired with. Nothing but zeros stands for SOL. */
const PAIR = { offset: 83, length: 32 };
/** The rules hold for good, so an old answer will do for a long time. */
const RULES_MS = 24 * 60 * 60_000;

/** What a coin is paired with stays as it is, so nobody asks twice. */
const pairs = new Map<string, string>();
async function learnPairs(mints: string[]): Promise<void> {
  const open = mints.filter((mint) => !pairs.has(mint));
  for (let i = 0; i < open.length; i += ONCE) {
    const some = open.slice(i, i + ONCE);
    const keys = some.map((mint) => curveOf(new PublicKey(mint)).toBase58());
    const { value } = await rpc<{ value: (Account | null)[] }>("getMultipleAccounts", keys, { commitment: "processed", encoding: "base64", dataSlice: PAIR });
    value.forEach((account, at) => {
      if (!account) return;
      const pair = new PublicKey(bytesOf(account));
      pairs.set(some[at], pair.equals(PublicKey.default) ? WSOL.toBase58() : pair.toBase58());
    });
  }
}

type Rule = Pick<Launched, "fees" | "burn">;
/** The coins whose fees go to a wallet that our own server holds, and what it does with them. All others pay their creator. */
const rules = lastGood<Map<string, Rule>>(() => true, RULES_MS);
async function readRules(): Promise<Map<string, Rule>> {
  const page = await readNodeDirect("/pad/coins");
  if (!page) throw new Error("no answer");
  const { coins } = JSON.parse(page) as { coins: ({ mint: string } & Rule)[] };
  return new Map(coins.map(({ mint, fees, burn }) => [mint, { fees, burn }]));
}

/** All coins that came out of our launchpad, in no order. */
export async function ourCoins(): Promise<Launched[]> {
  const [found, known] = await Promise.all([
    rpc<{ account: Account }[]>("getProgramAccounts", FEES.toBase58(), { filters: FINDS_OURS, commitment: "processed", encoding: "base64" }),
    rules("", readRules).catch(() => new Map<string, Rule>()),
  ]);
  const mints = found.map(({ account }) => readSplit({ owner: account.owner, data: bytesOf(account) })).filter(isOurs).map(({ mint }) => mint);
  await learnPairs(mints);
  // One that is this new may lack its curve for a moment. It is there with the next look.
  return mints.flatMap((mint) => (pairs.has(mint) ? [{ mint, pair: pairs.get(mint)!, ...(known.get(mint) ?? { fees: "creator", burn: null }) }] : []));
}
