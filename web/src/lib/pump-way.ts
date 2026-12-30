import { buy, drop, type Fill, type PumpCoin, type PumpPool, sell } from "./pump.ts";

// Swaps through several coins of pump.fun at once. A coin may be paired with another one, that one with a third, and so on:
// PumpSwap has one instruction that goes all the way, from SOL up to the coin or from the coin down to SOL. Pump.fun takes its
// own fee only where the money is, and the creator's and the pool's only at the coin that is meant. Here is only the
// arithmetic, with every rounding as the programs do it. No Solana library in here.

/** The coin, what it is paired with, and so on, down to one that is paired with SOL or another token. */
export const rungsOf = (coin: PumpCoin): PumpCoin[] => [coin, ...(coin.under ?? [])];

/** The rungs between a coin and what it is paid with, the coin itself first. Null if there is no such way. */
export function wayTo(coin: PumpCoin, money: string): PumpCoin[] | null {
  const rungs = rungsOf(coin);
  const last = rungs.findIndex(({ quote }) => quote.mint === money);
  return last < 0 ? null : rungs.slice(0, last + 1);
}

/** The program goes through six coins at the most, and it has memory for four parts: each pool is one, and curves that follow
 *  each other are one together. */
const [LONGEST, PARTS] = [6, 4];
/** So many of them fit into a transaction that every wallet signs. */
const SHORT = 3;
const partsOf = (way: readonly PumpCoin[]) => way.filter(({ pool }, i) => pool || i === 0 || way[i - 1].pool).length;

/** Whether the program can go all the way at once. It knows no coins where an agent trades along, and none that gives its
 *  creator's fee back, if that is where the fee is due. `long` says that the wallet signs transactions of any length. */
export const canGo = (way: readonly PumpCoin[], long = true) =>
  way.length > 0 &&
  way.length <= (long ? LONGEST : SHORT) &&
  partsOf(way) <= PARTS &&
  !(way[0].cashback && way[0].pool) &&
  way.every(({ mayhem, quote, curve, pool }) => !mayhem && !quote.tax && (curve ?? pool));

const WHOLE = 10_000n;
const up = (n: bigint, by: bigint) => (n + by - 1n) / by;
const part = (amount: bigint, rate: number) => up(amount * BigInt(rate), WHOLE);

/** What is taken at one rung, in hundredths of a percent. The way has the coin first and the money last. */
const takenAt = (way: readonly PumpCoin[], i: number): number[] => {
  const { rates } = way[i];
  return [...(i === 0 ? [...(way[i].pool ? [rates.pool] : []), rates.creator] : []), ...(i === way.length - 1 ? [rates.house] : [])];
};

const depth = ({ coins, quote, extra }: PumpPool): [bigint, bigint] => [BigInt(coins), BigInt(quote) + BigInt(extra)];
/** What an amount buys. The programs count one unit less than was paid. */
const bought = (net: bigint, coins: bigint, quote: bigint) => (net > 1n ? ((net - 1n) * coins) / (quote + net - 1n) : 0n);

/** What one rung makes of an amount that comes in. All of it is spent. */
function stepUp(coin: PumpCoin, paid: bigint, rates: readonly number[]): bigint {
  const all = rates.reduce((sum, rate) => sum + rate, 0);
  const net = (paid * WHOLE) / (WHOLE + BigInt(all));
  const buys = paid - rates.reduce((sum, rate) => sum + part(net, rate), 0n);
  const { curve, pool } = coin;
  if (pool) return bought(buys, ...depth(pool));
  if (!curve) return 0n;
  const [coins, quote, left] = [BigInt(curve.coins), BigInt(curve.quote), BigInt(curve.left)];
  const out = bought(buys, coins, quote);
  if (out <= left) return left > 0n ? out : 0n;
  // More than the curve has: it is sold out, and what is left of the money buys in the pool behind it.
  const rest = (left * quote) / (coins - left) + 1n;
  const [behind, raised] = [BigInt(curve.holds) - left, BigInt(curve.raised) + rest - BigInt(curve.toll)];
  return left + (behind > 0n && raised > 0n ? bought(buys - rest, behind, raised) : 0n);
}

/** What one rung pays for so many coins. Null if it does not have that much. */
function stepDown(coin: PumpCoin, amount: bigint, rates: readonly number[]): { out: bigint; worth: bigint } | null {
  const { curve, pool } = coin;
  if (!curve && !pool) return null;
  const [coins, quote] = pool ? depth(pool) : [BigInt(curve!.coins), BigInt(curve!.quote)];
  const has = pool ? BigInt(pool.quote) - BigInt(pool.owed) : BigInt(curve!.raised);
  if (coins <= 0n || quote <= 0n) return null;
  const worth = (amount * quote) / (coins + amount);
  const out = worth - rates.reduce((sum, rate) => sum + part(worth, rate), 0n);
  return out > 0n && worth <= has ? { out, worth } : null;
}

/** What one coin of a rung costs in the token behind it, both in their smallest units. */
export const priceAt = ({ curve, pool }: PumpCoin): number => {
  const [coins, quote] = pool ? depth(pool).map(Number) : curve ? [Number(curve.coins), Number(curve.quote)] : [0, 0];
  return coins > 0 && quote > 0 ? quote / coins : 0;
};
const priceOver = (way: readonly PumpCoin[]) => way.reduce((price, coin) => price * priceAt(coin), 1);

/** What comes out at each rung, that of the coin first, when so much goes in at the end. */
function climb(way: readonly PumpCoin[], spend: bigint): bigint[] {
  const outs: bigint[] = [];
  for (let i = way.length - 1; i >= 0; i--) outs.unshift(stepUp(way[i], outs[0] ?? spend, takenAt(way, i)));
  return outs;
}

/** How many curves on the way are sold out by such a buy. Pump.fun opens the pool of each of them on the way. */
export const emptiedBy = (way: readonly PumpCoin[], spend: bigint): number =>
  climb(way, spend).filter((out, i) => way[i].curve && !way[i].pool && out >= BigInt(way[i].curve!.left)).length;

/** How many coins one gets for this much of the money at the end of the way. Null if it cannot be done. */
export function buyThrough(way: readonly PumpCoin[], spend: bigint): Fill | null {
  if (way.length === 1) return buy(way[0], spend);
  if (spend <= 0n || !canGo(way)) return null;
  const [out] = climb(way, spend);
  const price = priceOver(way);
  return out > 0n && price > 0 ? { out, pays: spend, impact: drop(out, (Number(spend) * (1 - feeOver(way))) / price) } : null;
}

/** What one gets for this many coins, in the money at the end of the way. Null if it cannot be done. */
export function sellThrough(way: readonly PumpCoin[], amount: bigint): Fill | null {
  if (way.length === 1) return sell(way[0], amount);
  if (amount <= 0n || !canGo(way)) return null;
  let out = amount;
  for (let i = 0; i < way.length; i++) {
    const step = stepDown(way[i], out, takenAt(way, i));
    if (!step) return null;
    out = step.out;
  }
  return { out, pays: amount, impact: drop(out, Number(amount) * priceOver(way) * (1 - feeOver(way))) };
}

/** All that is taken on the way, 0.01 is one percent. */
export const feeOver = (way: readonly PumpCoin[]): number => 1 - way.reduce((left, _, i) => left * (1 - takenAt(way, i).reduce((sum, rate) => sum + rate, 0) / 10_000), 1);

/** The most that can be spent before the swap itself has moved the price by `share`, 0.01 is one percent. */
export function mostFor(way: readonly PumpCoin[], share: number, buys: boolean): bigint {
  const swap = buys ? buyThrough : sellThrough;
  const fits = (amount: bigint) => {
    const fill = swap(way, amount);
    return fill !== null && fill.impact <= share;
  };
  // Up in steps of two, and then down to the last one that fits.
  let most = 1n;
  while (most < 1n << 62n && !fits(most)) most *= 2n;
  while (most < 1n << 62n && fits(most * 2n)) most *= 2n;
  if (!fits(most)) return 0n;
  for (let step = most / 2n; step > most / 1_000n; step /= 2n) if (fits(most + step)) most += step;
  return most;
}
