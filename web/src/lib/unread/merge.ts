import { type Candle, type Cut, lasts } from "../candles.ts";
import type { Frame, Market, Stats } from "../market.ts";
import { byDepth, type Pool, type Pools } from "../more-read.ts";
import type { Token } from "../token.ts";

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

/** A coin that is worth this much may have most of its money in such pools, although the engine reads another one. */
const LARGE = 1_000_000;
/** Whether a coin may have any, undefined as long as nothing is known of it. What the engine has seen from its first trade on is traded where it looks. */
export const mayHave = (market: Market | null, pools: Pools | null): boolean | undefined =>
  market ? market.made === null && (market.cap === null || market.cap >= LARGE) : pools?.pools.length === 0 || undefined;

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

/** A coin that the engine has never seen a trade of. */
const bare = ({ mint, name, symbol, decimals }: Token): Market => ({
  ...{ mint, name, symbol, decimals, price: null, cap: null, fdv: null, liquidity: null, holders: null, top: null, dev: null, curve: null },
  ...{ launchpad: null, bonded: null, pool: null, made: null, supply: null, maker: null, makerCoins: null, makerBonded: null },
  ...{ mintable: null, freezable: null, links: { site: null, x: null, telegram: null }, stats: NO_STATS },
});

/** The coins in a pool count at the price that the deepest one makes. */
const rowOf = (price: number) => ({ address, dex, against, money, coins }: UnreadPool): Pool =>
  ({ address, dex, against, liquidity: money + coins * price, volume: null, trades: null, change: null, made: null });

/** `main` is the pool that makes the price, if it is one that the engine does not read. */
type Whole = { market: Market | null; pools: Pools | null; main: UnreadPool | null };
/**
 * The market of a coin and its pools, with those that the engine does not read. The engine's own numbers stand wherever there is enough
 * behind its price, and otherwise the deepest of the other pools makes the price. `unread` is undefined until somebody has said whether
 * there are any.
 */
export function withUnread(market: Market | null, pools: Pools | null, token: Token | null | undefined, unread: Unread | null | undefined): Whole {
  // What may turn into another number in a moment is not there yet.
  if (unread === undefined) {
    const empty = market?.cap === null ? { price: null, stats: NO_STATS, minute: undefined, elsewhere: null } : {};
    return { market: market && { ...market, liquidity: null, ...empty }, pools: pools && { ...pools, liquidity: null }, main: null };
  }
  // Once the engine reads such a pool itself, it stands in its own list.
  const known = new Set(pools?.pools.map(({ address }) => address));
  const others = (unread?.pools ?? []).filter(({ address }) => !known.has(address));
  if (!unread || !others.length) return { market, pools, main: null };
  const [main] = others;
  const all = [...others.map(rowOf(main.price)), ...(pools?.pools ?? [])].sort(byDepth);
  const liquidity = all.reduce((sum, { liquidity }) => sum + liquidity, 0);
  const its = market ?? (token ? bare(token) : null);
  const supply = its?.supply ?? unread.supply;
  const cap = its && its.cap === null ? worthOf(others, supply) : null;
  if (!its || cap === null) return { market, pools: { people: {}, ...pools, pools: all, liquidity }, main: null };
  const along = goesAlong(its, main.price);
  return {
    market: {
      ...{ ...its, price: main.price, cap, fdv: cap, liquidity, supply, circulating: supply, pool: main.address, minute: undefined },
      ...{ stats: along ? upTo(its.stats, main.price / its.price!) : NO_STATS, elsewhere: along ? "along" : "nothing" },
    },
    pools: { pools: all, liquidity, people: {} },
    main,
  };
}

/** What the coin costs now, and what turns that into what a chart shows. */
export type Now = { price: number; supply: number | null; sol: number | null };
/** SOL moves all the time, and the price of a coin in dollars with it. Less than this is not worth a candle. */
const MOVED = 0.001;
/** Candles that end at what the coin costs now. If nobody has traded since the last one and it costs something else, there is one more. */
export function untilNow(candles: Candle[], { step, what, unit }: Cut, now: Now | null, at = Date.now()): Candle[] {
  const last = candles.at(-1);
  const close = now ? (now.price * (what === "cap" ? (now.supply ?? 0) : 1)) / (unit === "sol" ? (now.sol ?? 0) : 1) : 0;
  if (!last || !Number.isFinite(close) || close <= 0) return candles;
  const time = Math.floor(at / 1000 / lasts(step)) * lasts(step);
  if (last.time < time ? Math.abs(close / last.close - 1) < MOVED : last.close === close) return candles;
  const { open, high, low, volume } = last.time < time ? { open: last.close, high: last.close, low: last.close, volume: 0 } : last;
  const end = { time: Math.max(last.time, time), open, high: Math.max(high, close), low: Math.min(low, close), close, volume };
  return [...(last.time < time ? candles : candles.slice(0, -1)), end];
}
