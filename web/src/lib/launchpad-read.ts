import { short } from "./format.ts";
import type { Fees } from "./launchpad-form.ts";
import type { Ours } from "./ours-read.ts";
import { SOL_MINT } from "./token.ts";

// What the launchpad knows of its coins, and the order they stand in. Nothing here needs a browser, so the tests can run it.

/** A coin as it left the launchpad: what it trades against, who gets its fees, and which coin they burn if they burn one. */
export type Launched = { mint: string; pair: string; fees: Fees; burn: string | null };

/** Our own coin came out before there was a launchpad. */
export const OWN = { pair: SOL_MINT, fees: "creator", burn: null } as const;

/** A coin as its card shows it: dollars, percent and milliseconds, null where nothing is known. */
export type PadCoin = Omit<Launched, "burn"> & {
  name: string;
  symbol: string;
  cap: number | null;
  /** How its price moved in a day, and the dollars that were traded in it. */
  change: number | null;
  volume: number | null;
  /** How full its curve is, in percent. */
  curve: number;
  /** Whether it left the curve for a pool of its own. */
  bonded: boolean;
  made: number | null;
};
/** Our own coin stands by itself: it is always the first. */
export type PadPage = { ours: PadCoin | null; coins: PadCoin[] };

export function cardOf({ market, full }: Ours, { pair, fees }: Omit<Launched, "mint" | "burn">): PadCoin {
  const { mint, name, symbol, cap, made, curve, pool, stats } = market;
  const bonded = Boolean(market.bonded || pool);
  const day = stats["24h"];
  return { mint, pair, fees, name, symbol, cap, change: full.includes("24h") ? day.change : null, volume: day.bought + day.sold, curve: bonded ? 100 : Math.min(curve ?? 0, 100), bonded, made };
}

/** What the chain itself says of a coin on pump.fun: how many coins its curve has left to sell, whether it is sold out, and when
 *  it was made. */
export type Told = { left: number; sold: boolean; made: number | null };
/** A curve sells so many coins, and then it is full. */
const SELLS = 793_100_000_000_000;

/** The card of a coin that our engine does not know, or knows no more. What only the engine can say stays open. */
export function quietCard({ mint, pair, fees }: Launched, named: { name: string; symbol: string } | undefined, told: Told | null): PadCoin {
  const { name, symbol } = named ?? { name: short(mint, 4), symbol: short(mint, 4) };
  const { left, sold, made } = told ?? { left: SELLS, sold: false, made: null };
  return { mint, pair, fees, name, symbol, cap: null, change: null, volume: null, curve: sold ? 100 : Math.min(Math.max((1 - left / SELLS) * 100, 0), 100), bonded: sold, made };
}

export const SORTS = [["new", "New"], ["cap", "Market cap"], ["volume", "Volume"]] as const;
export type Sort = (typeof SORTS)[number][0];
const BY: Record<Sort, (coin: PadCoin) => number> = { new: ({ made }) => made ?? 0, cap: ({ cap }) => cap ?? 0, volume: ({ volume }) => volume ?? 0 };

/** The cards in the order asked for, ours before all others. With words, only what has them in its name or is the address. */
export function shown({ ours, coins }: PadPage, sort: Sort, words = ""): PadCoin[] {
  const asked = words.trim().replace(/^\$/, "").toLowerCase();
  const all = [...(ours ? [ours] : []), ...[...coins].sort((a, b) => BY[sort](b) - BY[sort](a))];
  return asked ? all.filter(({ mint, name, symbol }) => name.toLowerCase().includes(asked) || symbol.toLowerCase().includes(asked) || mint.toLowerCase() === asked) : all;
}

/** How many cards stand in a row on a phone, on a tablet and on a desktop. */
export const ROWS = [2, 3, 5] as const;
/** From here on the coins fill the page by themselves. */
const MANY = 10;
/** The empty vessels that fill up the last row, for each of these widths. */
export const gaps = (cards: number): number[] => ROWS.map((row) => (cards >= MANY ? 0 : cards ? (row - (cards % row)) % row : row));
