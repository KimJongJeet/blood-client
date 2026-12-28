import { ask, Said } from "./ask.ts";
import { trade } from "./curve.ts";
import { buy, feeOf, type PumpCoin, sell } from "./pump.ts";
import { type PoolSide, type PoolView, SOL_MINT, type Token, toNumber, USDC_MINT } from "./token.ts";
import { EXCHANGE, fillAt, spotOf, takeOf, type Venue } from "./venue.ts";

// What a swap would bring: from the pools of this AMM, on pump.fun, where a coin has a curve first and a pool later, and
// from the pools of Raydium and Meteora. The best one wins.

export interface Quote {
  from: Token;
  to: Token;
  amount: bigint;
  /** What really leaves the wallet: less than the amount if there are not that many coins left. */
  pays: bigint;
  out: bigint;
  /** The swap fails rather than pay less than this. */
  least: bigint;
  /** How much the swap itself moves the price, 0.01 is one percent. */
  impact: number;
  /** What the pools take on the way, 0.01 is one percent. */
  fee: number;
  /** The pools on the way, in order. */
  way: string[];
  /** Set when a pool of this AMM pays the most. */
  pool: { view: PoolView; into: PoolSide; outOf: PoolSide } | null;
  /** Set when pump.fun does. */
  pump: { coin: PumpCoin; buys: boolean } | null;
  /** Set when a pool of Raydium or Meteora does. `forward` is a swap of its first token into its second, and `turns` says how
   *  much work it is. */
  venue: { at: Venue; forward: boolean; turns: number } | null;
}

/** At least one unit: a swap that may bring nothing is no swap. */
function least(out: bigint, slippage: number): bigint {
  const some = (out * BigInt(10_000 - slippage)) / 10_000n;
  return some > 0n ? some : 1n;
}

/** The best of this AMM's pools for a pair, or null if none of them can do it. */
export function fromPools(pools: PoolView[], from: Token, to: Token, amount: bigint, slippage: number): Quote | null {
  let best: Quote | null = null;
  for (const view of pools) {
    const [into, outOf] = view.a.mint === from.mint ? [view.a, view.b] : [view.b, view.a];
    if (into.mint !== from.mint || outOf.mint !== to.mint) continue;
    const [hasIn, hasOut] = [BigInt(into.has), BigInt(outOf.has)];
    const done = trade(amount, hasIn, hasOut, view.fee);
    if (!done || (best && done.out <= best.out)) continue;
    const before = Number(hasOut) / Number(hasIn);
    const paid = Number(done.out) / Number(amount - done.fee);
    const impact = Math.max(1 - paid / before, 0);
    best = { from, to, amount, pays: amount, out: done.out, least: least(done.out, slippage), impact, fee: view.fee / 10_000, way: ["Blood pool"], pool: { view, into, outOf }, pump: null, venue: null };
  }
  return best;
}

/** What one of a token costs in another one, as the deepest of this AMM's pools has it. Null without a pool. */
export function priceIn(pools: PoolView[], from: Token, to: Token): number | null {
  let [deepest, price]: [number, number | null] = [0, null];
  for (const { a, b } of pools) {
    const [into, outOf] = a.mint === from.mint ? [a, b] : [b, a];
    if (into.mint !== from.mint || outOf.mint !== to.mint) continue;
    const [paid, got] = [toNumber(into.has, into.decimals), toNumber(outOf.has, outOf.decimals)];
    if (paid > deepest && got > 0) [deepest, price] = [paid, got / paid];
  }
  return price;
}

/** What pump.fun makes of an amount. One side of the pair is the coin, the other what it trades against. */
export function fromPump(coin: PumpCoin, from: Token, to: Token, amount: bigint, slippage: number): Quote | null {
  const buys = coin.mint === to.mint;
  const fill = buys ? buy(coin, amount) : sell(coin, amount);
  if (!fill) return null;
  const { pays, out, impact } = fill;
  const left = BigInt(coin.curve?.left ?? 0);
  // A curve that does not go on in its pool sells its last coins by their number: exactly these arrive, or none.
  const last = buys && out === left && (coin.mayhem || coin.cashback !== null);
  const way = coin.pool ? ["PumpSwap pool"] : buys && out > left ? ["pump.fun curve", "PumpSwap pool"] : ["pump.fun curve"];
  return { from, to, amount, pays, out, least: last ? out : least(out, slippage), impact, fee: feeOf(coin), way, pool: null, pump: { coin, buys }, venue: null };
}

/** The best of the pools of Raydium and Meteora, or null if none of them can do it. */
export function fromVenues(venues: Venue[], from: Token, to: Token, amount: bigint, slippage: number): Quote | null {
  let best: Quote | null = null;
  for (const at of venues) {
    const forward = at.a.mint === from.mint;
    const fill = fillAt(at, amount, forward);
    if (!fill || (best && fill.out <= best.out)) continue;
    const { turns, ...rest } = fill;
    best = { from, to, amount, ...rest, least: least(fill.out, slippage), fee: takeOf(at, forward), way: [`${EXCHANGE[at.kind]} pool`], pool: null, pump: null, venue: { at, forward, turns } };
  }
  return best;
}

/** What stands on one side of nearly every swap. Neither is a coin of pump.fun, so nobody has to be asked. */
const MONEY = [SOL_MINT, USDC_MINT];

/** A coin as pump.fun has it right now, or null if it is not one of theirs. */
export async function pumpCoin(mint: string, signal?: AbortSignal): Promise<PumpCoin | null> {
  if (MONEY.includes(mint)) return null;
  try {
    return (await ask<{ coin: PumpCoin }>(`/api/curve/${mint}`, signal && { signal })).coin;
  } catch (error) {
    // Only a clear no means that there is none.
    if (error instanceof Said && /no coin of pump\.fun/.test(error.message)) return null;
    throw error;
  }
}

/** What Raydium and Meteora have for two tokens. Without a pool it says what the coin of the two trades against, if it does. */
export interface Elsewhere {
  venues: Venue[];
  against: string | null;
}

/** The same address whichever way a pair is swapped, so that both share one answer. */
export const venuesOf = (one: string, other: string, signal?: AbortSignal) => ask<Elsewhere>(`/api/venues/${[one, other].sort().join("/")}`, signal && { signal });

/** What people call a token. If nobody can say, its address has to do. */
async function nameOf(mint: string): Promise<string> {
  if (mint === SOL_MINT) return "SOL";
  if (mint === USDC_MINT) return "USDC";
  return ask<{ token: Token }>(`/api/tokens/${mint}`).then(({ token }) => token.symbol, () => mint);
}

/** Why there is no price, in a sentence. `sold` and `bought` are what pump.fun has on the two sides. */
async function refusal(from: Token, to: Token, amount: bigint, sold: PumpCoin | null, bought: PumpCoin | null, { venues, against }: Elsewhere): Promise<string> {
  const buys = bought !== null && (bought.quote.mint === from.mint || sold?.quote.mint !== to.mint);
  const [coin, token, other] = buys ? [bought, to, from] : [sold, from, to];
  if (venues.length) {
    const worth = Math.max(...venues.map((at) => Number(amount) * spotOf(at, at.a.mint === from.mint)));
    return worth < 10 ? "The amount is too small." : `There is not enough ${to.symbol} here for that many ${from.symbol}.`;
  }
  if (against && (!coin || coin.at === "away")) return MONEY.includes(from.mint) ? `${to.symbol} can only be bought with ${await nameOf(against)}.` : `${from.symbol} can only be sold for ${await nameOf(against)}.`;
  if (!coin || coin.at === "away") return `There is no pool for ${from.symbol} and ${to.symbol} here yet.`;
  if (coin.quote.mint !== other.mint) return `${token.symbol} can only be ${buys ? "bought with" : "sold for"} ${await nameOf(coin.quote.mint)}.`;
  if (coin.at === "moving") return `The curve of ${token.symbol} is sold out, and its pool opens in a moment.`;
  if (buys) return "The amount is too small.";
  const { coins, quote, extra = "0" } = { extra: undefined, ...(coin.curve ?? coin.pool!) };
  // A few units go to the fees alone. Whatever is worth more than that is refused because the money is not there.
  const worth = (amount * (BigInt(quote) + BigInt(extra))) / (BigInt(coins) + amount);
  return worth < 10n ? "The amount is too small." : `There is not enough ${other.symbol} here for that many ${token.symbol}.`;
}

/** `slippage` is in hundredths of a percent. Throws a sentence when nobody can do the swap. */
export async function quote(pools: PoolView[], from: Token, to: Token, amount: bigint, slippage: number, signal: AbortSignal): Promise<Quote> {
  const asked = [pumpCoin(from.mint, signal), pumpCoin(to.mint, signal), venuesOf(from.mint, to.mint, signal)] as const;
  const [sold, bought, elsewhere] = await Promise.allSettled(asked);
  signal.throwIfAborted();
  const [out, into] = [sold, bought].map((one) => (one.status === "fulfilled" ? one.value : null));
  const coin = into?.quote.mint === from.mint ? into : out?.quote.mint === to.mint ? out : null;
  const offers = [
    fromPools(pools, from, to, amount, slippage),
    coin && fromPump(coin, from, to, amount, slippage),
    elsewhere.status === "fulfilled" ? fromVenues(elsewhere.value.venues, from, to, amount, slippage) : null,
  ];
  // Of two that bring the same, the one that stands first.
  const best = offers.reduce((one, other) => (other && !(one && one.out >= other.out) ? other : one), null);
  if (best) return best;
  // Whoever did not answer may well have had a price.
  for (const one of [sold, bought, elsewhere]) if (one.status === "rejected") throw one.reason;
  throw new Said(await refusal(from, to, amount, out, into, await asked[2]));
}
