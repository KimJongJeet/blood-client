import type { Frame, Market, Stats } from "../market.ts";
import type { Pool } from "../more-read.ts";

// Some coins, most of them old ones, trade in pools whose programs our engine does not read. Our server reads the accounts of these pools and
// puts them beside the engine's page (`market-page.ts`), and here they are joined with what it says. Once the engine reads them itself, this
// whole folder can go.

/** Dollars: what the coin costs in this pool, and what lies on the other side. `coins` are those that lie in it. */
export type UnreadPool = { address: string; dex: string; against: string; price: number; money: number; coins: number };
/** The pools of a coin that the engine does not read, the deepest first, and how many coins there are. */
export type Unread = { supply: number; pools: UnreadPool[] };

/** The price of a pool stands still once one of its sides is used up, so the smaller side says how deep it is. */
export const depth = ({ price, money, coins }: UnreadPool) => Math.min(money, coins * price);

/** With less than this part of it behind the price nothing says what all of a coin is worth, for the engine either (`svm/pages.blood`). */
const HOLLOW_TIMES = 10_000;
/** What all of a coin is worth by the pool that makes its price, or null if next to nothing lies there. */
export function worthOf([deepest]: readonly UnreadPool[], supply: number | null): number | null {
  const worth = deepest && supply ? deepest.price * supply : 0;
  return worth && worth <= depth(deepest) * HOLLOW_TIMES ? worth : null;
}

/** Whether the engine cannot say what an old coin is worth. What it has seen from the first trade on is traded where it looks. */
export const isUnpriced = ({ made, cap }: Market) => made === null && cap === null;
/** A coin that is worth this much may have most of its money in such pools, although the engine reads another one. */
const LARGE = 1_000_000;
/** Whether a coin may have such pools. */
export const mayHave = (market: Market) => isUnpriced(market) || (market.made === null && market.cap! >= LARGE);

/** Traders keep the price of a small pool this close to that of the deepest one, as long as somebody looks after it. */
const CLOSE = 0.03;
/** Whether the candles of the small pool that the engine reads are those of the coin as well. */
const goesAlong = ({ price, stats: { "6h": lately } }: Market, deepest: number) => price !== null && Math.abs(price / deepest - 1) <= CLOSE && lately.buys + lately.sells > 0;
/** Whether there is a chart of the coin, and a list of its trades. */
export const hasChart = (market: Market | null) => market?.elsewhere === undefined || market.elsewhere === "along";

const UNTOLD: Stats = { change: null, buys: 0, sells: 0, bought: 0, sold: 0, traders: 0, holders: null, liquidity: null };
const NO_STATS: Market["stats"] = { "5m": UNTOLD, "1h": UNTOLD, "6h": UNTOLD, "24h": UNTOLD };
/** How the price has changed until it was `times` what the small pool said last. What was traded there says nothing about the coin. */
const upTo = (stats: Market["stats"], times: number): Market["stats"] => {
  const now = (frame: Frame): Stats => ({ ...UNTOLD, change: stats[frame].change === null ? null : (100 + stats[frame].change) * times - 100 });
  return { "5m": now("5m"), "1h": now("1h"), "6h": now("6h"), "24h": now("24h") };
};

/** Both sides of a pool, its coins at the price that the deepest one makes. */
const inside = ({ money, coins }: UnreadPool, price: number) => money + coins * price;

/**
 * A coin as the engine knows it, with the price of the deepest of these pools if next to nothing lies where the engine looks. Null stands for
 * nobody can tell right now: then the coin has no price, because it would turn into another one in a moment.
 */
export function withUnread(market: Market, unread: Unread | null): Market {
  if (!unread) return isUnpriced(market) ? { ...market, price: null, liquidity: null, stats: NO_STATS, minute: undefined, elsewhere: null } : market;
  const [main] = unread.pools;
  const supply = market.supply ?? unread.supply;
  const cap = isUnpriced(market) ? worthOf(unread.pools, supply) : null;
  if (cap === null) return market;
  const along = goesAlong(market, main.price);
  return {
    ...{ ...market, price: main.price, cap, fdv: cap, supply, circulating: supply, pool: main.address, minute: undefined },
    liquidity: unread.pools.reduce((sum, pool) => sum + inside(pool, main.price), market.liquidity ?? 0),
    stats: along ? upTo(market.stats, main.price / market.price!) : NO_STATS,
    elsewhere: along ? "along" : "nothing",
  };
}

/** These pools as rows of a list that has some already. */
export function rowsBeside(had: readonly Pool[], unread: Unread | null | undefined): Pool[] {
  const others = unread?.pools.filter(({ address }) => !had.some((one) => one.address === address)) ?? [];
  return others.map((pool) => {
    const { address, dex, against } = pool;
    return { address, dex, against, liquidity: inside(pool, others[0].price), volume: null, trades: null, change: null, made: null };
  });
}
