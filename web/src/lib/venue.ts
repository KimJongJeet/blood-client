import { drop, type Fill, landing, type Tax } from "./pump.ts";
import { type Bins, type Ticks, type Walked, walkBins, walkTicks } from "./venue-walk.ts";

// What a swap brings in a pool of Raydium, Meteora or Orca, to the last unit. The figures come from /api/venues; here is only the
// arithmetic of their programs, with every rounding as they do it. No Solana library in here, as in pump.ts.

/** Raydium's older pools, its newer ones and those with ticks, then Meteora's and those of it with bins, and Orca's, with ticks. */
export type Kind = "raydium" | "cpmm" | "clmm" | "damm" | "dlmm" | "orca";

export const EXCHANGE: Record<Kind, string> = { raydium: "Raydium", cpmm: "Raydium", clmm: "Raydium", damm: "Meteora", dlmm: "Meteora", orca: "Orca" };

/** One of a pool's two tokens. */
export interface VenueSide {
  mint: string;
  /** Whether it belongs to Token-2022, the newer of the two token programs. */
  newer: boolean;
  tax: Tax | null;
  /** The account that holds what the pool has of it. */
  vault: string;
}

/** Two amounts whose product a swap leaves as it was. */
export interface Product {
  a: string;
  b: string;
}

/** The same, but only as long as the price stays between two others. The prices are roots, of how many b there are for an
 *  a, and like the liquidity they are counted in parts of 2^64. */
export interface Stretch {
  liquidity: string;
  price: string;
  low: string;
  high: string;
}

/** One pool, as /api/venues has it. Amounts are in the smallest units. */
export interface Venue {
  kind: Kind;
  address: string;
  a: VenueSide;
  b: VenueSide;
  /** What it takes, in billionths of what comes in and of what goes out: for a swap of a into b, then for the way back. Where
   *  the price goes in steps, this is what it takes at the first one. */
  takes: [[number, number], [number, number]];
  holds: Product | Stretch | Bins | Ticks;
  /** Further accounts that its program wants to see. */
  more: string[];
  /** And those with the steps: what a swap of a into b goes through, then the way back. */
  steps: [string[], string[]];
}

const WHOLE = 1_000_000_000n;
const up = (n: bigint, by: bigint) => (n + by - 1n) / by;
const taken = (amount: bigint, share: number) => up(amount * BigInt(share), WHOLE);

function byProduct({ a, b }: Product, net: bigint, forward: boolean): bigint {
  const [into, outOf] = forward ? [BigInt(a), BigInt(b)] : [BigInt(b), BigInt(a)];
  return (net * outOf) / (into + net);
}

function alongStretch({ liquidity, price, low, high }: Stretch, net: bigint, forward: boolean): bigint {
  const [depth, now] = [BigInt(liquidity), BigInt(price)];
  if (depth === 0n) return 0n;
  if (forward) {
    const next = up(depth * now, depth + net * now);
    return next < BigInt(low) ? 0n : (depth * (now - next)) >> 128n;
  }
  const next = now + (net << 128n) / depth;
  return next > BigInt(high) ? 0n : (depth * (next - now)) / (now * next);
}

/** How many units come out for one, as long as nobody swaps and nothing is taken. */
export function spotOf({ holds }: Venue, forward: boolean): number {
  const squared = (root: string) => (Number(root) / 2 ** 64) ** 2;
  const price = "inB" in holds ? (1 + holds.width / 10_000) ** holds.at : "root" in holds ? squared(holds.root) : "price" in holds ? squared(holds.price) : Number(holds.b) / Number(holds.a);
  return forward ? price : 1 / price;
}

function through({ holds, takes }: Venue, paid: bigint, forward: boolean): Walked | null {
  if ("inB" in holds) return walkBins(holds, paid, forward);
  if ("root" in holds) return walkTicks(holds, paid, forward);
  const [ofPaid, ofGot] = takes[forward ? 0 : 1];
  const net = paid - taken(paid, ofPaid);
  if (net <= 0n) return null;
  const gross = "price" in holds ? alongStretch(holds, net, forward) : byProduct(holds, net, forward);
  return { net, gross, out: gross - taken(gross, ofGot), turns: 1 };
}

/** What one gets for an amount, a into b if `forward`, and how many turns that takes. Null if the amount is too small, or
 *  too large for what is there. */
export function fillAt(venue: Venue, amount: bigint, forward: boolean): (Fill & Pick<Walked, "turns">) | null {
  const [into, outOf] = forward ? [venue.a, venue.b] : [venue.b, venue.a];
  const went = amount > 0n ? through(venue, landing(into, amount), forward) : null;
  if (!went) return null;
  const out = landing(outOf, went.out);
  return out > 0n ? { out, pays: amount, impact: drop(went.gross, Number(went.net) * spotOf(venue, forward)), turns: went.turns } : null;
}

/** All fees of a swap together, 0.01 is one percent. */
export const takeOf = ({ takes }: Venue, forward: boolean) => takes[forward ? 0 : 1].reduce((sum, one) => sum + one, 0) / Number(WHOLE);
