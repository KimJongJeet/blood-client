// What a swap on pump.fun brings, to the last unit. A coin starts on a curve, and when that is sold out it moves to a pool.
// The figures come from /api/curve; here is only the arithmetic of pump.fun's two programs, with every rounding as they do
// it. No Solana library in here: a page that only shows a price does not have to load one.

/** What a token keeps of every transfer, in hundredths of a percent, and the most it keeps. Few do. */
export interface Tax {
  rate: number;
  most: string;
}

/** What a coin trades against: SOL for most of them, another token for some. */
export interface PumpQuote {
  mint: string;
  decimals: number;
  /** Whether it belongs to Token-2022, the newer of the two token programs. */
  newer: boolean;
  tax: Tax | null;
}

/** The numbers a curve makes its price of. It counts with more than it holds. */
export interface PumpCurve {
  coins: string;
  quote: string;
  /** What it still has to sell, and what it has taken in for the rest. */
  left: string;
  raised: string;
  /** Everything in its account. What it does not sell goes into the pool. */
  holds: string;
  /** What pump.fun takes out of the raised SOL when the pool opens. */
  toll: string;
}

export interface PumpPool {
  coins: string;
  quote: string;
  /** Counts for the price on top of `quote`, but is not there to be paid out. It can be below zero. */
  extra: string;
  /** Fees that still lie in the pool's account and are no longer the pool's. */
  owed: string;
  /** Its account is an old one that has to grow before the older instructions take it. */
  small: boolean;
}

/** One coin, as /api/curve has it. Amounts are in the smallest units, rates in hundredths of a percent. */
export interface PumpCoin {
  mint: string;
  decimals: number;
  newer: boolean;
  quote: PumpQuote;
  /** `moving`: the curve is sold out and the pool not open yet. `away`: it left for another exchange, as all did until 2025. */
  at: "curve" | "pool" | "moving" | "away";
  curve: PumpCurve | null;
  pool: PumpPool | null;
  /** What is taken of a swap: for the pool, for pump.fun and for the coin's creator. */
  rates: { pool: number; house: number; creator: number };
  /** The part of pump.fun's own fee that a swap pays out at once, and the wallet it goes to. */
  slice: number;
  sliceTo: string;
  /** Set if the creator's fee goes back to whoever swaps. The older instructions, which these coins need, ask for the
   *  creator and for the wallet that gets the rest of pump.fun's fee. */
  cashback: { creator: string; houseTo: string } | null;
  /** An agent of pump.fun trades along. Such a curve stops when it is sold out and does not sell from the pool behind it. */
  mayhem: boolean;
  /** For a coin that is paired with another coin of pump.fun: that one, then what that one is paired with, and so on. */
  under?: PumpCoin[];
}

export interface Fill {
  /** What arrives. */
  out: bigint;
  /** What leaves the wallet. Less than was offered if the curve has no more to sell. */
  pays: bigint;
  /** How much the swap itself moves the price, 0.01 is one percent. */
  impact: number;
}

const WHOLE = 10_000n;
const up = (n: bigint, by: bigint) => (n + by - 1n) / by;
/** Every fee is rounded up, each one for itself. */
const part = (amount: bigint, rate: number) => up(amount * BigInt(rate), WHOLE);

/** What of an amount arrives when the token keeps its part. */
export function landing({ tax }: { tax: Tax | null }, amount: bigint): bigint {
  if (!tax) return amount;
  const kept = part(amount, tax.rate);
  return amount - (kept < BigInt(tax.most) ? kept : BigInt(tax.most));
}

/** What has to be sent for an amount to arrive. */
function sending({ tax }: PumpQuote, amount: bigint): bigint {
  if (!tax || amount === 0n) return amount;
  const most = amount + BigInt(tax.most);
  if (tax.rate >= 10_000) return most;
  const sent = up(amount * WHOLE, WHOLE - BigInt(tax.rate));
  return sent < most ? sent : most;
}

/** A part of what is paid: `net` is what buys coins, the fees come on top. */
interface Part {
  net: bigint;
  fees: bigint;
  /** What of the fees does not go to the account of the curve or the pool. */
  aside: bigint;
}

function partOf({ rates, slice, mayhem, cashback, pool }: PumpCoin, net: bigint): Part {
  const [ofPool, ofHouse, ofCreator] = [part(net, rates.pool), part(net, rates.house), part(net, rates.creator)];
  // The older instructions of the pools pay every fee out at once.
  const aside = pool && cashback ? ofHouse + ofCreator : mayhem ? 0n : (ofHouse * BigInt(slice)) / WHOLE;
  return { net, fees: ofPool + ofHouse + ofCreator, aside };
}

/** Takes the fees off a budget. They are counted once: if the rest has to shrink by a unit or two, they stay as they are. */
function split(coin: PumpCoin, budget: bigint): Part {
  const { pool, house, creator } = coin.rates;
  const one = partOf(coin, (budget * WHOLE) / (WHOLE + BigInt(pool + house + creator)));
  const over = one.net + one.fees - budget;
  return over > 0n ? { ...one, net: one.net - over } : one;
}

/** What leaves the wallet. The account of the curve or the pool wants its part in full, the rest is sent as it is. */
function cost({ quote }: PumpCoin, ...parts: Part[]): bigint {
  const sum = (of: (one: Part) => bigint) => parts.reduce((all, one) => all + of(one), 0n);
  const aside = sum((one) => one.aside);
  return aside + sending(quote, sum((one) => one.net + one.fees) - aside);
}

/** What an amount buys. The programs count one unit less than was paid, so that no rounding is ever in favour of the buyer. */
const bought = ({ net }: Part, coins: bigint, quote: bigint) => (net > 1n ? ((net - 1n) * coins) / (quote + net - 1n) : 0n);

/** How far below the price of before it was. */
export const drop = (got: bigint, fair: number) => (fair > 0 ? Math.max(1 - Number(got) / fair, 0) : 0);

function buyOnCurve(coin: PumpCoin, curve: PumpCurve, spend: bigint): Fill | null {
  const [coins, quote, left] = [BigInt(curve.coins), BigInt(curve.quote), BigInt(curve.left)];
  if (coins === 0n || left === 0n) return null;
  const fill = (out: bigint, ...parts: Part[]): Fill => ({ out, pays: cost(coin, ...parts), impact: drop(out, (parts.reduce((all, { net }) => all + Number(net), 0) * Number(coins)) / Number(quote)) });
  const budget = landing(coin.quote, spend);
  const all = split(coin, budget);
  if (bought(all, coins, quote) <= left) {
    const over = cost(coin, all) - spend;
    if (over > 0n) all.net -= over;
    const out = bought(all, coins, quote);
    return out > 0n ? fill(out, all) : null;
  }

  // More than the curve has. Its last coins cost this much:
  const rest = partOf(coin, (left * quote) / (coins - left) + 1n);
  const last = fill(left, rest);
  if (last.pays > spend) return null;
  if (coin.mayhem || coin.cashback) return last;
  // The same swap goes on in the pool that opens with what the curve has taken in and has not sold.
  const [behind, raised] = [BigInt(curve.holds) - left, BigInt(curve.raised) + rest.net - BigInt(curve.toll)];
  if (behind <= 0n || raised <= 0n) return null;
  const more = split(coin, budget - rest.net - rest.fees);
  for (let over = cost(coin, rest, more) - spend; over > 0n; over = cost(coin, rest, more) - spend) more.net -= over;
  const further = bought(more, behind, raised);
  return further > 0n ? fill(left + further, rest, more) : last;
}

function sellOnCurve({ quote: money, rates }: PumpCoin, curve: PumpCurve, amount: bigint): Fill | null {
  const [coins, quote] = [BigInt(curve.coins), BigInt(curve.quote)];
  if (coins === 0n) return null;
  const worth = (amount * quote) / (coins + amount);
  const out = landing(money, worth - part(worth, rates.house) - part(worth, rates.creator));
  if (out <= 0n || worth > BigInt(curve.raised)) return null;
  return { out, pays: amount, impact: drop(worth, (Number(amount) * Number(quote)) / Number(coins)) };
}

function buyInPool(coin: PumpCoin, pool: PumpPool, spend: bigint): Fill | null {
  const [coins, quote] = [BigInt(pool.coins), BigInt(pool.quote) + BigInt(pool.extra)];
  if (coins === 0n || quote <= 0n) return null;
  const all = split(coin, landing(coin.quote, spend));
  const over = cost(coin, all) - spend;
  if (over > 0n) all.net -= over;
  const out = bought(all, coins, quote);
  return out > 0n ? { out, pays: cost(coin, all), impact: drop(out, (Number(all.net) * Number(coins)) / Number(quote)) } : null;
}

function sellInPool({ quote: money, rates }: PumpCoin, pool: PumpPool, amount: bigint): Fill | null {
  const [coins, quote] = [BigInt(pool.coins), BigInt(pool.quote) + BigInt(pool.extra)];
  if (coins === 0n || quote <= 0n) return null;
  const worth = (amount * quote) / (coins + amount);
  const leaves = worth - part(worth, rates.pool);
  const out = landing(money, leaves - part(worth, rates.house) - part(worth, rates.creator));
  // It can only pay with what is really there.
  if (out <= 0n || leaves > BigInt(pool.quote) - BigInt(pool.owed)) return null;
  return { out, pays: amount, impact: drop(worth, (Number(amount) * Number(quote)) / Number(coins)) };
}

/** How many coins one gets for this much. Null if the amount is too small, or too large for what is there. */
export function buy(coin: PumpCoin, spend: bigint): Fill | null {
  if (spend <= 0n) return null;
  return coin.curve ? buyOnCurve(coin, coin.curve, spend) : coin.pool ? buyInPool(coin, coin.pool, spend) : null;
}

/** What one gets for this many coins. Null if the amount is too small, or too large for what is there. */
export function sell(coin: PumpCoin, amount: bigint): Fill | null {
  if (amount <= 0n) return null;
  return coin.curve ? sellOnCurve(coin, coin.curve, amount) : coin.pool ? sellInPool(coin, coin.pool, amount) : null;
}

/** What one coin costs before any fee, in whole tokens of what it trades against. Null while it cannot be traded. */
export function priceOf({ curve, pool, decimals, quote }: PumpCoin): number | null {
  const [coins, money] = curve ? [Number(curve.coins), Number(curve.quote)] : pool ? [Number(pool.coins), Number(pool.quote) + Number(pool.extra)] : [0, 0];
  return coins > 0 && money > 0 ? (money / coins) * 10 ** (decimals - quote.decimals) : null;
}

/** All fees of a swap together, 0.01 is one percent. */
export const feeOf = ({ rates }: PumpCoin) => (rates.pool + rates.house + rates.creator) / 10_000;
