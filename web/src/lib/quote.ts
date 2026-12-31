import { ask, Said, Unsaid } from "./ask.ts";
import { trade } from "./curve.ts";
import { PADS } from "./launch.ts";
import { fillLaunchCurve, LAUNCH_CURVE_NAME, type LaunchCurve, launchCurveFee } from "./launch-curves.ts";
import { buy, feeOf, type PumpCoin, sell } from "./pump.ts";
import { buyThrough, canGo, feeOver, rungsOf, sellThrough, wayTo } from "./pump-way.ts";
import { type PoolSide, type PoolView, percent, SOL_MINT, type Token, toNumber, USDC_MINT } from "./token.ts";
import { EXCHANGE, fillAt, takeOf, type Venue } from "./venue.ts";

// What a swap would bring: from the pools of this AMM, on pump.fun, where a coin has a curve first and a pool later, and
// from the pools of Raydium, Meteora and Orca. The best one wins. A coin of pump.fun may be paired with another one: then pump.fun
// goes through all of them at once.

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
  /** Set when pump.fun does, through several of its coins at once. The one that is meant comes first. */
  through?: { way: PumpCoin[]; buys: boolean } | null;
  /** Set when a pool of Raydium, Meteora or Orca does. `forward` is a swap of its first token into its second, and `turns` says how
   *  much work it is. */
  venue: { at: Venue; forward: boolean; turns: number } | null;
  /** Set when a Raydium LaunchLab or Meteora DBC bonding curve does. */
  launchCurve?: { curve: LaunchCurve; buys: boolean } | null;
  /** Set when a swap routes through an intermediate token (e.g. SOL -> USDC -> Token). */
  hop?: { bridge: Token; first: Quote; second: Quote } | null;
}

/**
 * What a swap costs, in words. The site takes nothing of it, and beside that stands what the pools on the way take, as soon as
 * it is known. A quarter of what a pool of our own AMM takes is ours: there only the pool's fee is said.
 */
export function feeWords({ fee, pool, hop }: { fee: number | null } & Partial<Pick<Quote, "pool" | "hop">>): string {
  const theirs = fee === null ? [] : [`pool fee ${percent(fee)}`];
  return (pool ?? hop?.first.pool ?? hop?.second.pool ? theirs : ["0% Blood fee", ...theirs]).join(" · ");
}

export const BRIDGE_SOL: Token = { mint: SOL_MINT, symbol: "SOL", name: "Solana", image: null, decimals: 9, newer: false, price: null };
export const BRIDGE_USDC: Token = { mint: USDC_MINT, symbol: "USDC", name: "USD Coin", image: null, decimals: 6, newer: false, price: null };

/** At least one unit: a swap that may bring nothing is no swap. */
function least(out: bigint, slippage: number): bigint {
  const some = (out * BigInt(10_000 - slippage)) / 10_000n;
  return some > 0n ? some : 1n;
}

const clamp01 = (n: number) => Math.min(Math.max(n, 0), 1);

/** Of two quotes that bring the same, the first stands. */
const better = (one: Quote | null, other: Quote | null): Quote | null => (other && !(one && one.out >= other.out) ? other : one);

/** Splits total slippage conservatively across two legs so leg 1's minimum output feeds leg 2 safely. */
function splitSlippage(slippage: number): [number, number] {
  const clamped = Math.min(Math.max(Math.round(slippage), 0), 9_999);
  const first = Math.ceil(clamped / 2);
  const second = clamped === 0 ? 0 : Math.max(clamped - first, 1);
  return [first, second];
}

/** Candidate intermediate bridge tokens for a pair. */
export function bridgesFor(from: Token, to: Token): Token[] {
  if (from.mint === to.mint) return [];
  if (from.mint === SOL_MINT) return to.mint === USDC_MINT ? [] : [BRIDGE_USDC];
  if (to.mint === SOL_MINT) return from.mint === USDC_MINT ? [] : [BRIDGE_USDC];
  if (from.mint === USDC_MINT) return [BRIDGE_SOL];
  if (to.mint === USDC_MINT) return [BRIDGE_SOL];
  return [BRIDGE_SOL, BRIDGE_USDC];
}

/** Combines two sequential quotes (`from -> bridge` and `bridge -> to`, where `second.amount === first.least`) into one 2-hop quote. */
export function combineHop(bridge: Token, first: Quote, second: Quote): Quote {
  const impact = clamp01(1 - (1 - clamp01(first.impact)) * (1 - clamp01(second.impact)));
  const fee = clamp01(1 - (1 - clamp01(first.fee)) * (1 - clamp01(second.fee)));
  const way = first.way.length
    ? [...first.way.slice(0, -1), `${first.way[first.way.length - 1]} to ${bridge.symbol}`, ...second.way]
    : [bridge.symbol, ...second.way];
  return {
    from: first.from,
    to: second.to,
    amount: first.amount,
    pays: first.pays,
    out: second.out,
    least: second.least,
    impact,
    fee,
    way,
    pool: null,
    pump: null,
    venue: null,
    hop: { bridge, first, second },
  };
}

/** The best of this AMM's pools for a pair, or null if none of them can do it. */
export function fromPools(pools: PoolView[], from: Token, to: Token, amount: bigint, slippage: number): Quote | null {
  let best: Quote | null = null;
  for (const view of pools) {
    const [into, outOf] = view.a.mint === from.mint ? [view.a, view.b] : [view.b, view.a];
    if (into.mint !== from.mint || outOf.mint !== to.mint || view.old) continue;
    const [hasIn, hasOut] = [BigInt(into.has), BigInt(outOf.has)];
    const done = trade(amount, hasIn, hasOut, view.fee);
    if (!done || (best && done.out <= best.out)) continue;
    const before = Number(hasOut) / Number(hasIn);
    const paid = Number(done.out) / Number(amount - done.fee);
    const impact = Math.max(1 - paid / before, 0);
    best = { from, to, amount, pays: amount, out: done.out, least: least(done.out, slippage), impact, fee: view.fee / 10_000, way: ["Blood pool"], pool: { view, into, outOf }, pump: null, venue: null, hop: null };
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
  return { from, to, amount, pays, out, least: last ? out : least(out, slippage), impact, fee: feeOf(coin), way, pool: null, pump: { coin, buys }, venue: null, hop: null };
}

/** What tokens are called, as far as somebody has asked. A name stays what it is. */
const names = new Map([[SOL_MINT, "SOL"], [USDC_MINT, "USDC"]]);
const called = (mint: string): string => names.get(mint) ?? `${mint.slice(0, 4)}…`;

/** What pump.fun makes of an amount when the coin is not paired with the other token, but with a coin that is, or with one
 *  that is paired with such a coin, and so on. It is one swap: what has to arrive counts for its end. */
export function fromWay(coin: PumpCoin, from: Token, to: Token, amount: bigint, slippage: number, long = false): Quote | null {
  const buys = coin.mint === to.mint;
  const way = wayTo(coin, buys ? from.mint : to.mint);
  const fill = way && way.length > 1 && canGo(way, long) ? (buys ? buyThrough : sellThrough)(way, amount) : null;
  if (!way || !fill) return null;
  const { pays, out, impact } = fill;
  const steps = way.map(({ pool, mint, quote }) => {
    const next = buys ? mint : quote.mint;
    const place = pool ? "PumpSwap pool" : "pump.fun curve";
    return next === to.mint ? place : `${place} to ${called(next)}`;
  });
  return { from, to, amount, pays, out, least: least(out, slippage), impact, fee: feeOver(way), way: buys ? steps.reverse() : steps, pool: null, pump: null, through: { way, buys }, venue: null, hop: null };
}

/** The best of the pools of Raydium, Meteora and Orca, or null if none of them can do it. */
export function fromVenues(venues: Venue[], from: Token, to: Token, amount: bigint, slippage: number): Quote | null {
  let best: Quote | null = null;
  for (const at of venues) {
    const forward = at.a.mint === from.mint && at.b.mint === to.mint;
    const backward = at.b.mint === from.mint && at.a.mint === to.mint;
    if (!forward && !backward) continue;
    const fill = fillAt(at, amount, forward);
    if (!fill || (best && fill.out <= best.out)) continue;
    const { turns, ...rest } = fill;
    best = { from, to, amount, ...rest, least: least(fill.out, slippage), fee: takeOf(at, forward), way: [`${EXCHANGE[at.kind]} pool`], pool: null, pump: null, venue: { at, forward, turns }, hop: null };
  }
  return best;
}

/** What a Raydium LaunchLab or Meteora DBC bonding curve brings for an amount. */
export function fromLaunchCurve(curve: LaunchCurve, from: Token, to: Token, amount: bigint, slippage: number): Quote | null {
  const buys = curve.mint === to.mint && curve.quote.mint === from.mint;
  const sells = curve.mint === from.mint && curve.quote.mint === to.mint;
  if (!buys && !sells) return null;
  const fill = fillLaunchCurve(curve, amount, buys);
  if (!fill) return null;
  return {
    from,
    to,
    amount,
    pays: fill.pays,
    out: fill.out,
    least: least(fill.out, slippage),
    impact: fill.impact,
    fee: launchCurveFee(curve, buys),
    way: [`${LAUNCH_CURVE_NAME[curve.kind]} curve`],
    pool: null,
    pump: null,
    venue: null,
    launchCurve: { curve, buys },
    hop: null,
  };
}

export interface DirectSources {
  pools: PoolView[];
  sold?: PumpCoin | null;
  bought?: PumpCoin | null;
  soldCurve?: LaunchCurve | null;
  boughtCurve?: LaunchCurve | null;
  venues?: Venue[];
  /** Whether whoever swaps signs transactions of any length. */
  long?: boolean;
}

/** Pure direct quote selection across our pools, pump.fun, LaunchLab/DBC curves, and external venues for a single leg. */
export function quoteDirect(
  { pools, sold = null, bought = null, soldCurve = null, boughtCurve = null, venues = [], long }: DirectSources,
  from: Token,
  to: Token,
  amount: bigint,
  slippage: number,
): Quote | null {
  const coin =
    bought?.quote.mint === from.mint && bought.mint === to.mint
      ? bought
      : sold?.quote.mint === to.mint && sold.mint === from.mint
        ? sold
        : null;
  const curve =
    boughtCurve?.quote.mint === from.mint && boughtCurve.mint === to.mint
      ? boughtCurve
      : soldCurve?.quote.mint === to.mint && soldCurve.mint === from.mint
        ? soldCurve
        : null;
  const offers = [
    fromPools(pools, from, to, amount, slippage),
    coin && fromPump(coin, from, to, amount, slippage),
    coin || !bought ? null : fromWay(bought, from, to, amount, slippage, long),
    coin || !sold ? null : fromWay(sold, from, to, amount, slippage, long),
    curve && fromLaunchCurve(curve, from, to, amount, slippage),
    venues.length ? fromVenues(venues, from, to, amount, slippage) : null,
  ];
  return offers.reduce(better, null);
}

export interface BridgeSources {
  pools: PoolView[];
  sold?: PumpCoin | null;
  bought?: PumpCoin | null;
  /** The token in between, if that is a coin of pump.fun as well. */
  between?: PumpCoin | null;
  soldCurve?: LaunchCurve | null;
  boughtCurve?: LaunchCurve | null;
  firstVenues?: Venue[];
  secondVenues?: Venue[];
  long?: boolean;
}

/** Pure 2-hop quote routing `from -> bridge -> to`, passing leg 1's minimum output into leg 2. */
export function quoteViaBridge(
  { pools, sold = null, bought = null, between = null, soldCurve = null, boughtCurve = null, firstVenues = [], secondVenues = [], long }: BridgeSources,
  from: Token,
  bridge: Token,
  to: Token,
  amount: bigint,
  slippage: number,
): Quote | null {
  if (from.mint === bridge.mint || to.mint === bridge.mint || from.mint === to.mint || amount <= 0n) return null;
  const [firstSlip, secondSlip] = splitSlippage(slippage);
  const first = quoteDirect({ pools, sold, bought: between, soldCurve, boughtCurve: null, venues: firstVenues, long }, from, bridge, amount, firstSlip);
  if (!first || first.least <= 0n) return null;
  const second = quoteDirect({ pools, sold: between, bought, soldCurve: null, boughtCurve, venues: secondVenues, long }, bridge, to, first.least, secondSlip);
  if (!second || second.out <= 0n) return null;
  return combineHop(bridge, first, second);
}

/** What stands on one side of nearly every swap. Neither is a coin of pump.fun, so nobody has to be asked. */
const MONEY = [SOL_MINT, USDC_MINT];
/** The coins that were launched somewhere else, as soon as somebody knows it. */
const others = new Set<string>();
export function launchedOn(mint: string, launchpad: string | null | undefined): void {
  if (launchpad && launchpad !== PADS[0]) others.add(mint);
}

/** A coin as Raydium LaunchLab or Meteora DBC has it right now, or null if it is not an active bonding curve there. */
export async function launchCurveOf(mint: string, signal?: AbortSignal): Promise<LaunchCurve | null> {
  if (MONEY.includes(mint)) return null;
  try {
    return (await ask<{ curve: LaunchCurve }>(`/api/launch-curve/${mint}`, signal && { signal })).curve;
  } catch (error) {
    // Only a clear no means that there is none.
    if (error instanceof Said && /no LaunchLab or DBC curve/i.test(error.message)) return null;
    throw error;
  }
}

/** A coin as pump.fun has it right now, or null if it is not one of theirs. */
export async function pumpCoin(mint: string, signal?: AbortSignal): Promise<PumpCoin | null> {
  if (MONEY.includes(mint) || others.has(mint)) return null;
  try {
    return (await ask<{ coin: PumpCoin }>(`/api/curve/${mint}`, signal && { signal })).coin;
  } catch (error) {
    // Only a clear no means that there is none.
    if (error instanceof Said && /no coin of pump\.fun/.test(error.message)) return null;
    throw error;
  }
}

/** What Raydium, Meteora and Orca have for two tokens. Without a pool it says what the coin of the two trades against, if it does. */
export interface Elsewhere {
  venues: Venue[];
  against: string | null;
}

/** The same address whichever way a pair is swapped, so that both share one answer. */
export const venuesOf = (one: string, other: string, signal?: AbortSignal) => ask<Elsewhere>(`/api/venues/${[one, other].sort().join("/")}`, signal && { signal });

/** What people call a token. If nobody can say, its address has to do. */
async function nameOf(mint: string): Promise<string> {
  const known = names.get(mint);
  if (known) return known;
  return ask<{ token: Token }>(`/api/tokens/${mint}`).then(({ token }) => (names.set(mint, token.symbol), token.symbol), () => mint);
}

/** Whether pump.fun gets from a coin to that token in one swap, and back. */
const reaches = (coin: PumpCoin | null, money: string, long: boolean): boolean => {
  const way = coin && wayTo(coin, money);
  return way !== null && (way.length === 1 || canGo(way, long));
};

/** What a coin of pump.fun is paid with at first, and what a swap for that costs, if that is known before there is a price. It is
 *  what the coin is paired with if that is SOL or USDC. Most people have nothing else, so it is SOL for any other coin, unless
 *  it is sure that nobody has it for that. */
export async function payFor(coin: PumpCoin): Promise<{ mint: string; fee: number | null }> {
  const [pair, way] = [coin.quote.mint, wayTo(coin, SOL_MINT)];
  if (MONEY.includes(pair)) return { mint: pair, fee: feeOf(coin) };
  if (way && canGo(way)) return { mint: SOL_MINT, fee: feeOver(way) };
  const end = rungsOf(coin).at(-1)!.quote.mint;
  const some = way || end === USDC_MINT || (await venuesOf(end, SOL_MINT).then(({ venues }) => venues.length > 0, () => true));
  return some ? { mint: SOL_MINT, fee: null } : { mint: pair, fee: feeOf(coin) };
}

/** The same for a coin that pump.fun does not have. It is null for SOL. */
export async function payElsewhere(mint: string): Promise<string | null> {
  const { venues, against } = await venuesOf(mint, SOL_MINT);
  if (venues.length || against) return against;
  const pair = (await launchCurveOf(mint))?.quote.mint ?? SOL_MINT;
  if (MONEY.includes(pair)) return pair;
  const [other, coin] = await Promise.all([venuesOf(pair, SOL_MINT), pumpCoin(pair)]);
  return other.venues.length || reaches(coin, SOL_MINT, false) ? null : pair;
}

/** A token that a coin of pump.fun stands on. A swap can change over there, between two of its halves. */
export interface Gate {
  at: PumpCoin["quote"];
  /** The coin of pump.fun that this token is, if it is one, with all those below it. */
  coin: PumpCoin | null;
  /** Which of the two halves pump.fun does not do itself. */
  asks: "first" | "second" | null;
}

/** Where a swap may change over because of what its coins stand on. SOL and USDC are not among them: those are tried in any
 *  case. Nobody else is asked for a half as long as a coin has a way to one of the two. */
export function gatesFor(from: Token, to: Token, sold: PumpCoin | null, bought: PumpCoin | null, long = false): Gate[] {
  if (reaches(bought, from.mint, long) || reaches(sold, to.mint, long)) return [];
  const gates = new Map<string, Gate>();
  for (const one of [bought, sold]) {
    const [rungs, stuck] = [one ? rungsOf(one) : [], !MONEY.some((money) => reaches(one, money, long))];
    for (const [i, { quote: at }] of rungs.entries()) {
      if ([from.mint, to.mint, ...MONEY].includes(at.mint) || gates.has(at.mint) || !reaches(one, at.mint, long)) continue;
      const coin = rungs[i + 1] ? { ...rungs[i + 1], under: rungs.slice(i + 2) } : null;
      const first = reaches(sold, at.mint, long) || reaches(coin, from.mint, long);
      const second = reaches(bought, at.mint, long) || reaches(coin, to.mint, long);
      if ((first && second) || stuck) gates.set(at.mint, { at, coin, asks: first && second ? null : first ? "second" : "first" });
    }
  }
  return [...gates.values()];
}

/** Why there is no price, in a sentence. `sold` and `bought` are what pump.fun has on the two sides, and `curve` is the one of
 *  another launchpad that a side is still on. */
async function refusal(from: Token, to: Token, sold: PumpCoin | null, bought: PumpCoin | null, { venues, against }: Elsewhere, curve: LaunchCurve | null, reached: boolean): Promise<string> {
  const buys = bought !== null && (bought.quote.mint === from.mint || sold?.quote.mint !== to.mint);
  const [coin, token, other] = buys ? [bought, to, from] : [sold, from, to];
  const scarce = `There is not enough ${to.symbol} here for that many ${from.symbol}.`;
  if (venues.length || against === from.mint || against === to.mint || (curve && reached)) return scarce;
  if (curve) return curve.mint === to.mint ? `${to.symbol} can only be bought with ${await nameOf(curve.quote.mint)}.` : `${from.symbol} can only be sold for ${await nameOf(curve.quote.mint)}.`;
  if (against && (!coin || coin.at === "away")) return MONEY.includes(from.mint) ? `${to.symbol} can only be bought with ${await nameOf(against)}.` : `${from.symbol} can only be sold for ${await nameOf(against)}.`;
  if (!coin || coin.at === "away") return `There is no pool for ${from.symbol} and ${to.symbol} here yet.`;
  const way = wayTo(coin, other.mint) ?? [];
  const shut = way.find(({ at }) => at === "moving");
  if (shut) return `The curve of ${shut.mint === token.mint ? token.symbol : await nameOf(shut.mint)} is sold out, and its pool opens in a moment.`;
  return way.length === 1 || canGo(way) ? scarce : `${token.symbol} can only be ${buys ? "bought with" : "sold for"} ${await nameOf(coin.quote.mint)}.`;
}

/** Whoever has a price waits no longer than this for those who may have a better one. In a moment they are all asked again. */
const BETTER_MS = 600;
/** So long they have when it is a poor one. */
const WORSE_MS = 4_000;
/** From here on a swap moves the price so much that somebody has to hear of it. */
export const HEAVY = 0.1;

/** The price of a pool of ours with too little in it. Our pools are known before anybody is asked, so it is none as long as
 *  somebody else may have a better one. */
const isPoor = ({ impact, pool, hop }: Quote) => impact >= HEAVY && Boolean(pool ?? hop?.first.pool ?? hop?.second.pool);

/** Waits until all of them have answered or failed. `left` says how long they still have, or null while there is no price. */
function hear(asked: Promise<unknown>[], left: () => number | null): Promise<PromiseSettledResult<unknown>[]> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let end = Infinity;
    const look = () => {
      const ms = left();
      if (ms === null || performance.now() + ms >= end) return;
      end = performance.now() + ms;
      clearTimeout(timer);
      timer = setTimeout(resolve, ms, []);
    };
    look();
    for (const one of asked) one.then(look, () => undefined);
    void Promise.allSettled(asked).then((answers) => {
      clearTimeout(timer);
      resolve(answers);
    });
  });
}

/** What is shown for an order: the last price for it, or why there is none. The key says which order it is. */
export interface Asked {
  key: string;
  quote: Quote | null;
  why: string | null;
  at: number;
}

/** So long a price stays on the page while nobody can say a newer one. */
const STANDS_MS = 60_000;

/** What is shown when no price has come for an order: the last one for the very same order, or else why there is none. */
export const afterMiss = (before: Asked, key: string, error: unknown): Asked =>
  before.quote && before.key === key && error instanceof Unsaid && Date.now() - before.at < STANDS_MS ? before : { key, quote: null, why: error instanceof Error ? error.message : null, at: Date.now() };

/** So many times an amount is tried before it is anything but too small. A unit of a coin may be worth a billionth of a lamport. */
const TIMES = [10n ** 3n, 10n ** 6n, 10n ** 9n, 10n ** 12n];

/** Said when somebody who may have a price does not answer. The site's own routes say the same. */
const SILENT = "There is no price right now. Try again.";

/**
 * `slippage` is in hundredths of a percent, and `known` are the pools of this AMM, or null if they could not be read yet.
 * `long` says that whoever swaps signs transactions of any length. Throws a sentence when nobody can do the swap.
 */
export async function quote(known: PoolView[] | null, from: Token, to: Token, amount: bigint, slippage: number, signal: AbortSignal, long = false): Promise<Quote> {
  const pools = known ?? [];
  const bridges = bridgesFor(from, to);
  // The pair itself, and the two halves of every way around it.
  const pairs = [[from, to], ...bridges.flatMap((bridge) => [[from, bridge], [bridge, to]])];
  const has = {
    sold: null as PumpCoin | null,
    bought: null as PumpCoin | null,
    soldCurve: null as LaunchCurve | null,
    boughtCurve: null as LaunchCurve | null,
    venues: pairs.map((): Elsewhere | null => null),
    gates: [] as (Omit<BridgeSources, "pools"> & Pick<Gate, "at">)[],
    long,
  };
  for (const { mint, symbol } of [from, to]) names.set(mint, symbol);
  const best = (units = amount): Quote | null => {
    const [direct, ...halves] = has.venues.map((one) => one?.venues);
    const straight = quoteDirect({ ...has, pools, venues: direct }, from, to, units, slippage);
    const around = bridges.map((bridge, i) => quoteViaBridge({ ...has, pools, firstVenues: halves[2 * i], secondVenues: halves[2 * i + 1] }, from, bridge, to, units, slippage));
    const over = has.gates.map(({ at, ...gate }) => {
      const symbol = called(at.mint);
      return quoteViaBridge({ ...has, ...gate, pools }, from, { ...at, symbol, name: symbol, image: null, price: null }, to, units, slippage);
    });
    return [...around, ...over].reduce(better, straight);
  };
  /** What there is to know beyond that when a coin of pump.fun is paired with another one. */
  const further = async () => {
    const { sold, bought } = has;
    const below = [sold, bought].flatMap((coin) => (coin ? rungsOf(coin).map(({ quote }) => quote.mint) : []));
    await Promise.all([
      ...[...new Set(below)].map(nameOf),
      ...gatesFor(from, to, sold, bought, long).map(async ({ at, coin, asks }) => {
        const { venues } = asks ? await venuesOf(asks === "first" ? from.mint : to.mint, at.mint, signal) : { venues: [] };
        has.gates.push({ at, between: coin, [asks === "first" ? "firstVenues" : "secondVenues"]: venues });
      }),
    ]);
  };
  /** Nobody has a price for this amount, but there is one for more of the same. */
  const isTooSmall = () => TIMES.some((times) => best(amount * times) !== null);

  const coins = [pumpCoin(from.mint, signal).then((coin) => (has.sold = coin)), pumpCoin(to.mint, signal).then((coin) => (has.bought = coin))];
  const answers = await hear(
    [
      ...coins,
      ...pairs.map(([one, other], i) => venuesOf(one.mint, other.mint, signal).then((some) => (has.venues[i] = some))),
      Promise.all(coins).then(further),
    ],
    () => {
      const price = best();
      return price ? (isPoor(price) ? WORSE_MS : BETTER_MS) : isTooSmall() ? BETTER_MS : null;
    },
  );
  signal.throwIfAborted();
  const price = best();
  const all = answers.length > 0 && answers.every(({ status }) => status === "fulfilled");
  if (price && isPoor(price) && !all) throw new Unsaid(SILENT);
  if (price) return price;

  // If no Blood pool, pump.fun curve/pool, or DEX venue matched, check Raydium LaunchLab and Meteora DBC bonding curves.
  const curves = await Promise.allSettled([
    has.sold ? null : launchCurveOf(from.mint, signal).then((curve) => (has.soldCurve = curve)),
    has.bought ? null : launchCurveOf(to.mint, signal).then((curve) => (has.boughtCurve = curve)),
  ]);
  signal.throwIfAborted();
  // A curve that stands on another coin is reached over that coin.
  const stands = [has.soldCurve, has.boughtCurve].map((curve) => (curve && ![from.mint, to.mint, ...MONEY].includes(curve.quote.mint) ? curve.quote : null));
  const over = await Promise.allSettled(
    stands.map(async (at, i) => {
      if (!at) return true;
      const [{ venues }, between] = await Promise.all([venuesOf((i ? from : to).mint, at.mint, signal), pumpCoin(at.mint, signal), nameOf(at.mint)]);
      has.gates.push({ at, between, [i ? "firstVenues" : "secondVenues"]: venues });
      return venues.length > 0 || reaches(between, (i ? from : to).mint, long);
    }),
  );
  signal.throwIfAborted();
  const onCurve = has.soldCurve || has.boughtCurve ? best() : null;
  if (onCurve) return onCurve;
  // Too small for one is too small for all of them, whoever did not answer.
  if (isTooSmall()) throw new Said("The amount is too small.");

  // Whoever did not answer may well have had a price.
  for (const one of [...answers, ...curves, ...over]) if (one.status === "rejected") throw one.reason;
  const pair = [from.mint, to.mint];
  if (!known || pools.some(({ old, a, b }) => old && pair.includes(a.mint) && pair.includes(b.mint))) throw new Unsaid(SILENT);
  // Each of the two can be had for SOL, but one stands on so many coins that there is no room for the other half beside it.
  const inSol = [has.sold && wayTo(has.sold, SOL_MINT), has.bought && wayTo(has.bought, SOL_MINT)];
  const both = bridges[0]?.mint === SOL_MINT && inSol.every((way, i) => way || has.venues[1 + i]?.venues.length);
  if (both && inSol.some((way) => way && way.length > 1 && !canGo(way, long))) throw new Said(`Swap ${from.symbol} for SOL first.`);
  const far = over.findIndex((one) => one.status === "fulfilled" && !one.value);
  const curve = [has.soldCurve, has.boughtCurve][far] ?? has.boughtCurve ?? has.soldCurve;
  throw new Said(await refusal(from, to, has.sold, has.bought, has.venues[0]!, curve, far < 0));
}
