import "server-only";
import { PublicKey } from "@solana/web3.js";
import { WSOL } from "./amm";
import { book } from "./book";
import { lastGood } from "./last-good";
import { type Launched, type PadCoin, quietCard, type Told } from "./launchpad-read";
import { readNodeDirect } from "./node";
import { names, namesOf } from "./pad/names";
import { FINDS_OURS, isOurs, readSplit } from "./pad/ours";
import { curveOf, FEES } from "./pump-trade";
import { type Account, bytesOf, rpc } from "./rpc";
import { slotPace } from "./slot-pace";

// All coins that came out of our launchpad, as the chain has them right now: one question to our own node finds their splits.

/** So many accounts are asked for at once. */
const ONCE = 100;
/** Where a curve has what. Its pair is nothing but zeros for SOL. */
const CURVE = { left: 24, sold: 48, pair: 83, slot: 166 };
/** The rules hold for good, so an old answer will do for a long time. */
const RULES_MS = 24 * 60 * 60_000;

/** The curves of these coins, as they are right now. One that cannot be seen is left out. */
async function curvesOf(mints: string[]): Promise<{ slot: number; curves: Map<string, Buffer> }> {
  const curves = new Map<string, Buffer>();
  let slot = 0;
  for (let i = 0; i < mints.length; i += ONCE) {
    const some = mints.slice(i, i + ONCE);
    const { context, value } = await rpc<{ context: { slot: number }; value: (Account | null)[] }>("getMultipleAccounts", some.map((mint) => curveOf(new PublicKey(mint)).toBase58()), { commitment: "processed", encoding: "base64" });
    slot = Math.max(slot, context.slot);
    value.forEach((account, at) => account && curves.set(some[at], bytesOf(account)));
  }
  return { slot, curves };
}

/** What a coin is paired with stays as it is, so nobody asks twice. */
const pairs = new Map<string, string>();
async function learnPairs(mints: string[]): Promise<void> {
  const { curves } = await curvesOf(mints.filter((mint) => !pairs.has(mint)));
  for (const [mint, data] of curves) {
    const pair = book({ data }).key(CURVE.pair);
    pairs.set(mint, (pair.equals(PublicKey.default) ? WSOL : pair).toBase58());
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

/** The curve knows the slot in which it was made. When that was says the pace of the slots since then. */
function readTold(data: Buffer, slot: number, pace: number | null): Told {
  const { flag, u64 } = book({ data });
  const born = Number(u64(CURVE.slot));
  return { left: Number(u64(CURVE.left)), sold: flag(CURVE.sold), made: born && pace ? Math.round(Date.now() - Math.max(slot - born, 0) * pace) : null };
}

/** The cards of coins that our engine does not know, out of what the chain says of them. */
export async function quietCoins(some: Launched[]): Promise<Map<string, PadCoin>> {
  const mints = some.map(({ mint }) => mint);
  if (!mints.length) return new Map();
  // A coin that nobody can name still has its address.
  const [{ slot, curves }, pace] = await Promise.all([curvesOf(mints), slotPace(), namesOf(mints).catch(() => null)]);
  return new Map(
    some.map((launched) => {
      const curve = curves.get(launched.mint);
      return [launched.mint, quietCard(launched, names.get(launched.mint), curve ? readTold(curve, slot, pace) : null)];
    }),
  );
}
