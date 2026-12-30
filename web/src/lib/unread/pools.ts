import { type Book, book } from "../book.ts";
import { METEORA_DLMM_PROGRAM, ORCA_WHIRLPOOL_PROGRAM, parseTokenAccount, RAYDIUM_CLMM_PROGRAM } from "../safety-read.ts";
import { SOL_MINT, USDC_MINT } from "../token.ts";
import type { UnreadPool } from "./merge.ts";

// Three programs that the engine does not run yet. Their pools have the money in steps along the price, and most of an old and large
// coin lies in them. So what it costs, and what is behind that, is read out of the pools themselves. Once the engine runs these
// programs, this folder and /api/unread can go.

/** Where a pool names its two coins and the accounts that they lie in, how long it is, and what one of the first coin costs in the
 *  second one, both in their smallest parts. */
type Layout = { dex: string; size: number; mints: [number, number]; vaults: [number, number]; price: (pool: Book) => number };

/** The root of the price stands in the pool, in parts of 2^64. */
const root = (at: number) => (pool: Book) => (Number(pool.u128(at)) / 2 ** 64) ** 2;

const LAYOUTS: Readonly<Record<string, Layout>> = {
  // Here the step stands there that has the price now, and how wide a step is.
  [METEORA_DLMM_PROGRAM]: { dex: "Meteora DLMM", size: 904, mints: [88, 120], vaults: [152, 184], price: (pool) => (1 + pool.u16(80) / 10_000) ** pool.i32(76) },
  [ORCA_WHIRLPOOL_PROGRAM]: { dex: "Orca", size: 653, mints: [101, 181], vaults: [133, 213], price: root(65) },
  [RAYDIUM_CLMM_PROGRAM]: { dex: "Raydium CLMM", size: 1544, mints: [73, 105], vaults: [137, 169], price: root(253) },
};
export const PROGRAMS = Object.keys(LAYOUTS);

/** What makes a price in dollars, and how it is divided. */
const MONEY: Readonly<Record<string, { symbol: string; decimals: number }>> = {
  [SOL_MINT]: { symbol: "SOL", decimals: 9 },
  [USDC_MINT]: { symbol: "USDC", decimals: 6 },
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: { symbol: "USDT", decimals: 6 },
};

/** A pool of a coin with money on its other side. `accounts` are the pool itself, the one with the coins and the one with the money. */
export type Spot = { program: string; money: string; first: boolean; accounts: [pool: string, coins: string, money: string] };

/** The pool in this account, if it is one of these and sells `coin` for money. */
export function spotOf(coin: string, address: string, program: string, data: Uint8Array): Spot | null {
  const layout = LAYOUTS[program];
  if (!layout || data.length !== layout.size) return null;
  const pool = book({ data });
  const [mints, vaults] = [layout.mints, layout.vaults].map((places) => places.map((at) => pool.key(at).toBase58()));
  const at = mints.indexOf(coin);
  const money = mints[1 - at];
  return at < 0 || !MONEY[money] ? null : { program, money, first: at === 0, accounts: [address, vaults[at], vaults[1 - at]] };
}

/** What such a pool says and what lies in it, out of its three accounts as they were at one moment. `sol` is what a SOL costs. */
export function stockOf({ program, money, first, accounts: [address] }: Spot, accounts: readonly { owner: string; data: Uint8Array }[], decimals: number, sol: number): UnreadPool | null {
  const [pool, ...vaults] = accounts;
  const layout = LAYOUTS[program];
  const [coins, paid] = vaults.map(({ data, owner }) => parseTokenAccount(data, owner)?.amount ?? null);
  if (pool?.data.length !== layout.size || coins == null || paid == null) return null;
  const { symbol, decimals: parts } = MONEY[money];
  const [dollars, price] = [money === SOL_MINT ? sol : 1, layout.price(book(pool))];
  const cost = (first ? price : 1 / price) * 10 ** (decimals - parts) * dollars;
  if (!Number.isFinite(cost) || cost <= 0) return null;
  return { address, dex: layout.dex, against: symbol, price: cost, money: (Number(paid) / 10 ** parts) * dollars, coins: Number(coins) / 10 ** decimals };
}
