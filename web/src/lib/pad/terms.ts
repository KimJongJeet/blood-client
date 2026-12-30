import type { PumpCoin } from "../pump.ts";
import { buyThrough, wayTo } from "../pump-way.ts";

// What a coin of the launchpad starts with, and what a first buy of it brings. Every one of them comes out on pump.fun, paired
// with whatever its creator has chosen. No Solana library in here: the form that shows these numbers does not have to load one.

/** The wallet that gets our part of every fee. */
export const HOUSE = "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE";
/** How much of what a trade pays to its coin's creator is ours, in hundredths of a percent. */
export const OUR_SHARE = 2_000;
export const WHOLE = 10_000;
/** What we ask for wherever pump.fun lets one choose, which is the most it allows. For SOL and USDC it has rates of its own. */
export const FEE = 100;

/** What pump.fun starts every curve with, in the smallest units: the coins it counts with, how many of them it sells, and all
 *  there are. */
export const CURVE = { counts: 1_073_000_000_000_000n, sells: 793_100_000_000_000n, all: 1_000_000_000_000_000n };
const KEPT = CURVE.counts - CURVE.sells;

const swapped = (paid: bigint, coins: bigint, quote: bigint) => (quote + paid > 0n ? (paid * coins) / (quote + paid) : 0n);

/** What an amount would buy of a coin if there were no fees: in its pool, or on its curve and what is left in the pool behind it. */
function brings({ curve, pool }: PumpCoin, paid: bigint): bigint {
  if (pool) return swapped(paid, BigInt(pool.coins), BigInt(pool.quote) + BigInt(pool.extra));
  if (!curve) return 0n;
  const [coins, quote, left] = [BigInt(curve.coins), BigInt(curve.quote), BigInt(curve.left)];
  const out = swapped(paid, coins, quote);
  if (out <= left) return out;
  const last = (left * quote) / (coins - left) + 1n;
  const more = paid - last;
  return more < 2n ? left : left + swapped(more - 1n, CURVE.all - CURVE.sells, BigInt(curve.raised) + last - BigInt(curve.toll));
}

/**
 * What a new curve counts as paid already, in its pair. `own` is what pump.fun starts a curve with that is paired with SOL or a
 * token of its list. For a pair that is a coin of pump.fun itself, `rungs` are that one and all those below it: it is as much as
 * the money that a curve at the bottom raises would buy, all the way up, right then.
 */
export function startOf(own: bigint, rungs: readonly PumpCoin[]): bigint {
  const raise = rungs.reduceRight((paid, coin) => brings(coin, paid), (own * CURVE.sells) / KEPT);
  return (raise * KEPT) / CURVE.sells;
}

/** What a curve has taken in when it is sold out, in its pair and without fees. */
export const raiseOf = (start: bigint): bigint => (start * CURVE.sells) / KEPT;

/** What all coins together are worth in the pair, in its smallest units: when the curve opens, and when it is sold out. */
export function capsOf(start: bigint): { start: number; bond: number } {
  const [counts, kept, all] = [Number(CURVE.counts), Number(KEPT), Number(CURVE.all)];
  const first = (Number(start) * all) / counts;
  return { start: first, bond: first * (counts / kept) ** 2 };
}

/** How far a first buy goes: `s` SOL bring `most * s / (s + half)` of all coins. */
export interface Reach {
  most: number;
  half: number;
}

/** What whoever launches has to know of a pair. */
export interface PairTerms extends Reach {
  mint: string;
  symbol: string;
  name: string;
  /** What every trade pays to the coin's creator, 0.01 is one percent. Against SOL and USDC it is this until the coin bonds. */
  fee: number;
  /** What all coins together are worth in dollars, when the curve opens and when it is sold out. Null if nobody knows. */
  start: number | null;
  bond: number | null;
}

/** The two sides of a curve or a pool, as the price sees them. */
export const sidesOf = ({ curve, pool }: PumpCoin): [coins: number, quote: number] =>
  pool ? [Number(pool.coins), Number(pool.quote) + Number(pool.extra)] : [Number(curve?.coins), Number(curve?.quote)];

/**
 * How far a first buy goes that is paid at the end of a way. `sides` are those of every rung, the new coin's first, `fee` is all
 * that is taken, and `perSol` is how much of the token at the end a SOL is worth. Swaps one after the other are like a single
 * one, as long as no curve on the way is sold out.
 */
export function reachOf(sides: readonly (readonly [coins: number, quote: number])[], fee: number, perSol: number): Reach {
  const [first, ...above] = [...sides].reverse();
  const [most, half] = above.reduce(([most, half], [coins, quote]) => [(coins * most) / (quote + most), (quote * half) / (quote + most)], [first[0], first[1]]);
  return { most: most / Number(CURVE.all), half: half / (1 - fee) / perSol };
}

/** The part of all coins that a first buy of so much SOL brings. A curve sells no more than it has. */
export const partOf = ({ most, half }: Reach, sol: number): number => (sol > 0 ? Math.min((most * sol) / (sol + half), Number(CURVE.sells) / Number(CURVE.all)) : 0);

/** The coins that a first buy brings, paid in the token at the end of the coin's way. */
export function firstCoins(coin: PumpCoin, money: string, spend: bigint): bigint {
  const way = wayTo(coin, money);
  return (way && spend > 0n && buyThrough(way, spend)?.out) || 0n;
}

/** Pump.fun takes 32 bytes for a name, 13 for a ticker and 200 for the link to the text. */
export const TEXTS = { name: 32, symbol: 13, uri: 200 };
/** A coin whose three texts have exactly so many bytes together cannot be made: its account would be as long as one of another kind. */
const NEVER = 37;

const bytesOf = (text: string) => new TextEncoder().encode(text).length;

/** Whether pump.fun makes a coin with these three texts. */
export function textsFit(name: string, symbol: string, uri: string): boolean {
  const [a, b, c] = [name, symbol, uri].map(bytesOf);
  return a <= TEXTS.name && b <= TEXTS.symbol && c <= TEXTS.uri && a + b + c !== NEVER;
}
