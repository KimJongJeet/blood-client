import type { Candle, Cut } from "./candles.ts";
import type { Holder } from "./holders.ts";
import { PADS } from "./launch.ts";
import type { Frame, Market, Stats } from "./market.ts";
import { isAddress, list, number, record, share, SOL, text, whole } from "./market-read.ts";
import { byDepth, type Pool, type Pools } from "./more-read.ts";
import { short } from "./format.ts";
import type { Trader } from "./traders.ts";
import { MASK_KIND, ORIGIN, toMaskKindCode, toOriginCode } from "./trade-origin.ts";
import type { Trade } from "./trades.ts";
import { rowsBeside, type Unread, withUnread } from "./unread/merge.ts";

// What our own node says about coins. It runs the transactions of every block itself and writes these pages (`svm/pages.blood`), so a price in here
// was reckoned from the chain and asked of nobody. Nothing here needs a browser, so the tests can run it.

/** Coins can have a supply of many quadrillions. */
const MANY = 1e24;
const MONEY = 1e15;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
/** Seconds of the node's, as milliseconds. 0 stands for never. */
const time = (v: unknown): number | null => {
  const at = number(v, 1);
  return at === null ? null : at * 1000;
};

/** The stretches of time that end a row, and how many seconds they last. */
const STRETCHES: readonly [name: Frame, lasts: number][] = [["5m", 300], ["1h", 3_600], ["6h", 21_600], ["24h", 86_400]];

/** What a coin costs in the coin that it is paired with, and the block that this is of. */
export type Latest = { price: number; slot: number };
/** A coin as our node reckons it. `whole`: the node has seen every trade since the first one. `full` are the stretches of time that it has seen from their
 *  beginning; in the others there was more than it knows. */
export type Ours = { market: Market; whole: boolean; full: readonly Frame[]; latest: Latest | null };
/** `at` is when the last block was made, `since` when the node began to count, `sol` what a SOL costs in dollars. */
export type OurCoins = { at: number; since: number; sol: number | null; coins: Ours[] };

function stretch(v: unknown, part: boolean): Stats {
  const [change, buys, sells, bought, sold, traders, holders, liquidity] = list(v);
  const [ins, outs] = [whole(buys) ?? 0, whole(sells) ?? 0];
  const quiet = !ins && !outs;
  return {
    // Nothing loses more than all of it.
    change: quiet ? null : number(change, -100, 1e12),
    buys: ins,
    sells: outs,
    bought: number(bought) ?? 0,
    sold: number(sold) ?? 0,
    traders: whole(traders) ?? 0,
    holders: quiet ? null : number(holders, -100, 1e12),
    liquidity: quiet ? null : number(liquidity, -100, 1e12),
    ...(part ? { part: true as const } : {}),
  };
}

function latestOf(price: unknown, at: unknown): Latest | null {
  const [cost, slot] = [number(price), whole(at)];
  return cost && slot ? { price: cost, slot } : null;
}

/** Answers do not come in the order of the blocks that they are of. A coin costs what the latest of them says, and all else comes out of its row. */
export function priced(ours: Ours, latest: Latest | null | undefined): Ours {
  const { market, latest: its } = ours;
  if (!latest || !its || latest.slot <= its.slot) return ours;
  const now = (worth: number | null) => worth && (worth * latest.price) / its.price;
  return { ...ours, latest, market: { ...market, price: now(market.price), cap: now(market.cap), fdv: now(market.fdv) } };
}

function readRow(row: unknown[], at: number, since: number): Ours | null {
  const [mint, called, ticker, made, price, own, coins, inside, holders, top, dev, early, curve, bonded, pool, , maker, makerCoins, makerBonded, mayhem] = row;
  if (!isAddress(mint)) return null;
  const [name, symbol] = [text(called, 60), text(ticker, 20)];
  const [cost, supply, money, born] = [number(price) || null, number(coins, 0, MANY) || null, number(inside), time(made)];
  // Our node says so if next to no money lies behind the price: what all of the coin would be worth at it says nothing then.
  const worth = cost && supply && row[29] !== 1 ? cost * supply : null;
  const seen = born !== null;
  const curveShare = share(curve);
  const creator = isAddress(maker) && maker !== "11111111111111111111111111111111" ? maker : null;
  const launchpad = seen || curveShare !== null || creator !== null ? (PADS[whole(row[30]) ?? 0] ?? null) : null;
  const isPump = launchpad === "pump.fun";
  // The engine says who has a coin only if it has all of its trades, but for those of the times when it was away. The last of these ended at `back`.
  const [owners, back] = [whole(holders), time(row[28]) ?? 0];
  const told = (v: unknown, lasts: number) => stretch(v, owners === null || back > at - lasts * 1000);
  return {
    whole: seen,
    full: STRETCHES.filter(([, lasts]) => seen || since + lasts * 1000 <= at).map(([frame]) => frame),
    latest: latestOf(own, row[27]),
    market: {
      mint,
      name: name || symbol || short(mint, 4),
      symbol: symbol || name.slice(0, 20) || short(mint, 4),
      // Everywhere else the maker of a coin chooses how many digits it has, and only its mint says so.
      decimals: isPump ? 6 : null,
      price: cost,
      cap: worth,
      fdv: worth,
      // The engine counts the money on one side of the pools, and as much of the coin lies on the other. The last figure is that of all its pools,
      // and the engine before did not have it.
      liquidity: money && Math.max(money, number(row[32]) ?? 0) * 2,
      holders: owners,
      top: share(top),
      dev: share(dev),
      curve: curveShare,
      launchpad,
      bonded: time(bonded),
      pool: isAddress(pool) ? pool : null,
      made: born,
      supply,
      maker: creator,
      makerCoins: creator ? whole(makerCoins) : null,
      makerBonded: creator ? whole(makerBonded) : null,
      // pump.fun gives both rights away when it makes a coin. For all the others the safety check reads the mint.
      mintable: isPump ? false : null,
      freezable: isPump ? false : null,
      links: { site: null, x: null, telegram: null },
      stats: Object.fromEntries(STRETCHES.map(([frame, lasts], i) => [frame, told(row[22 + i], lasts)])) as Market["stats"],
      minute: told(row[21], 60),
      circulating: supply,
      snipers: share(early),
      mayhem: mayhem === 1,
    },
  };
}

/** What lies in the pools that the engine does not read, by coin, as our server puts it beside a page. */
type Beside = Record<string, Unread | null | undefined>;

/** A page with rows, or null if it is none. */
export function readCoins(answer: unknown): OurCoins | null {
  const page = record(answer);
  const [at, since] = [time(page.at), time(page.since)];
  if (at === null || since === null || !Array.isArray(page.rows)) return null;
  const beside = record(page.unread) as Beside;
  const coins = page.rows.flatMap((row): Ours[] => {
    const one = readRow(list(row), at, since);
    const unread = one && beside[one.market.mint];
    if (!one || unread === undefined) return one ? [one] : [];
    const market = withUnread(one.market, unread);
    // Its candles say what it costs in another pool.
    return [market === one.market ? one : { ...one, market, latest: null }];
  });
  return { at, since, sol: number(page.sol) || null, coins };
}

/** What stands in both, ours first. What only somebody else knows, or what began before our node did, comes from there. */
export function both(ours: Ours | undefined, theirs: Market | undefined): Market | undefined {
  if (!ours || !theirs) return ours?.market ?? theirs;
  const { market, full } = ours;
  const all: Record<string, unknown> = { ...theirs };
  for (const [key, value] of Object.entries(market)) {
    if (value !== null && value !== undefined && key !== "links" && key !== "stats" && (ours.whole || key !== "decimals")) all[key] = value;
  }
  // How many coins somebody made before our node began, it cannot know.
  for (const key of ["makerCoins", "makerBonded"] as const) all[key] = Math.max(market[key] ?? 0, theirs[key] ?? 0) || (market[key] ?? theirs[key]);
  // Names as whoever looks at all coins writes them; merge links from both sides.
  [all.name, all.symbol] = [theirs.name, theirs.symbol];
  all.links = {
    site: market.links.site ?? theirs.links.site,
    x: market.links.x ?? theirs.links.x,
    telegram: market.links.telegram ?? theirs.links.telegram,
    discord: market.links.discord ?? theirs.links.discord ?? null,
  };
  all.stats = Object.fromEntries(STRETCHES.map(([frame]) => [frame, full.includes(frame) ? market.stats[frame] : theirs.stats[frame]]));
  return all as Market;
}

/** The pages of one coin say whether the node has seen it from the first trade on. */
const isWhole = (page: Record<string, unknown>) => page.whole === 1;

export type OurTrades = { whole: boolean; trades: Trade[]; next: string | null };
/** How many trades the node puts on a page. */
const PAGE = 100;
/** Trades, newest first. `next` leads to the page with older ones. */
export function readOurTrades(answer: unknown): OurTrades | null {
  const page = record(answer);
  if (!Array.isArray(page.trades)) return null;
  const trades = page.trades.flatMap((row): Trade[] => {
    const [n, tx, at, buy, usd, , amount, price, trader, rawOrigin, rawMasked, rawMaskKind] = list(row);
    const [id, when, coins] = [whole(n), time(at), number(amount, 0, MANY)];
    if (id === null || when === null || !coins || !isAddress(trader) || typeof tx !== "string" || !SIGNATURE.test(tx)) return [];
    const dollars = number(usd) ?? 0;
    const sol = number(page.sol);
    const origin = toOriginCode(rawOrigin);
    const masked = toOriginCode(rawMasked);
    const maskKind = toMaskKindCode(rawMaskKind);
    return [{
      id: String(id),
      tx,
      at: when,
      buy: buy === 1,
      usd: dollars,
      sol: sol ? dollars / sol : null,
      amount: coins,
      price: number(price) || dollars / coins,
      trader,
      ...(origin !== ORIGIN.NONE ? { origin } : {}),
      ...(masked !== ORIGIN.NONE ? { masked } : {}),
      ...(maskKind !== MASK_KIND.NONE ? { maskKind } : {}),
    }];
  });
  const last = whole(list(page.trades.at(-1))[0]);
  return { whole: isWhole(page), trades, next: page.trades.length >= PAGE && last ? String(last) : null };
}

type Wallet = { address: string; kind: Holder["kind"]; name: string | null; sol: number | null; holds: number; bought: number; sold: number; boughtCoins: number; soldCoins: number; buys: number; sells: number; gained: number | null; gain: number | null; marks: string[] };
/** What a holder is, as the pages count it. */
export const KINDS = ["wallet", "curve", "pool", "lock"] as const;
const NAMES = { wallet: null, curve: "pump.fun curve", pool: "PumpSwap", lock: "Locked" };

function wallets(answer: unknown): Wallet[] | null {
  const page = record(answer);
  if (!Array.isArray(page.wallets)) return null;
  const price = number(page.price);
  return page.wallets.flatMap((row): Wallet[] => {
    const [address, code, coins, ...rest] = list(row);
    if (!isAddress(address)) return [];
    const kind = KINDS[whole(code) ?? 0] ?? "wallet";
    const [bought, sold] = rest.slice(0, 2).map((v) => number(v, 0, MONEY) ?? 0);
    const [boughtCoins, soldCoins] = rest.slice(2, 4).map((v) => number(v, 0, MANY) ?? 0);
    const holds = number(coins, 0, MANY) ?? 0;
    // What it still has is worth something, and without a price nobody knows how much.
    const gained = holds > 0 && price === null ? null : sold + holds * (price ?? 0) - bought;
    return [{
      address,
      kind,
      name: text(rest[8], 40) || NAMES[kind],
      sol: number(rest[7], 0, MANY),
      holds,
      bought,
      sold,
      boughtCoins,
      soldCoins,
      buys: whole(rest[4]) ?? 0,
      sells: whole(rest[5]) ?? 0,
      gained,
      gain: bought > 0 && gained !== null ? (gained / bought) * 100 : null,
      marks: rest[6] === 2 ? ["sniper"] : [],
    }];
  });
}

/** The largest wallets, or null if nobody knows them all: a node that has not seen the coin from its first trade on does not know
 *  who else has some. A page out of the accounts themselves is `held`: it does, but not what the wallets have made. */
export function readOurHolders(answer: unknown): Holder[] | null {
  const page = record(answer);
  if (!isWhole(page) && page.held !== 1) return null;
  const supply = number(page.supply, 0, MANY);
  const holders = wallets(answer)?.filter(({ holds }) => holds > 0);
  return holders?.map(({ address, kind, name, sol, holds, bought, gained, gain, marks }) => {
    const share = supply ? Math.min((holds / supply) * 100, 100) : null;
    const made = kind === "wallet" && bought > 0;
    return { address, amount: holds, share, name, kind, who: null, sol, marks, gained: made ? gained : null, gain: made ? gain : null };
  }) ?? null;
}

/** Those who made the most with it, the best one first, or null if the node has not seen everything that they did. */
export function readOurTraders(answer: unknown): Trader[] | null {
  if (!isWhole(record(answer))) return null;
  const traders = wallets(answer)?.filter(({ kind, buys, sells }) => kind === "wallet" && buys + sells > 0);
  return traders
    ?.map(({ kind: _, sol: __, ...one }) => ({ ...one, name: null, who: null }))
    .sort((a, b) => (b.gained ?? -Infinity) - (a.gained ?? -Infinity) || b.sold - a.sold) ?? null;
}

/** Candles of the market cap or the price, in dollars or SOL. The node keeps them in what the coin trades against, together with what that cost. */
export function readOurCandles(answer: unknown, { what, unit }: Pick<Cut, "what" | "unit">): { whole: boolean; candles: Candle[]; latest: Latest | null } | null {
  const page = record(answer);
  if (!Array.isArray(page.candles)) return null;
  const [supply, sol] = [number(page.supply, 0, MANY) ?? 0, number(page.sol) ?? 0];
  const candles = page.candles.flatMap((row): Candle[] => {
    const [at, open, high, low, close, volume, rate] = list(row).map((v) => number(v, 0, MANY) ?? 0);
    const money = unit === "usd" ? rate : sol && rate ? rate / sol : 0;
    const times = money * (what === "cap" ? supply : 1);
    if (!at || !open || !close || !times) return [];
    return [{ time: at, open: open * times, high: Math.max(high, open, close) * times, low: Math.min(low || open, open, close) * times, close: close * times, volume: volume * money }];
  });
  return { whole: isWhole(page), candles, latest: latestOf(list(page.candles.at(-1))[4], page.knownSlot) };
}

/** What the coin itself says: its names, and the address of the page where its maker has put the rest. */
export function readAboutCoin(answer: unknown): { name: string; symbol: string; uri: string } | null {
  const page = record(answer);
  return typeof page.uri === "string" ? { name: text(page.name, 60), symbol: text(page.symbol, 20), uri: page.uri.slice(0, 300) } : null;
}

/** Pools where a coin trades as indexed by our node, deepest liquidity first. Returns null when none are known. */
export function readOurPools(answer: unknown): Pools | null {
  const page = record(answer);
  if (!Array.isArray(page.pools)) return null;
  const unread = page.unread as Unread | null | undefined;
  const own = page.pools
    .flatMap((row): Pool[] => {
      const [address, dex, against, liquidity, volume, trades, change, made] = list(row);
      if (!isAddress(address)) return [];
      return [{
        address,
        dex: text(dex, 30) || "Pool",
        against: text(against, 14) || "-",
        liquidity: number(liquidity, 0) ?? 0,
        volume: number(volume, 0) ?? 0,
        trades: whole(trades) ?? 0,
        change: number(change, -100, 1e12),
        made: time(made),
      }];
    });
  const pools = [...own, ...rowsBeside(own, unread)].sort(byDepth);
  if (!pools.length) return null;
  // A curve that the coin has left is empty.
  const open = pools.filter(({ liquidity }) => liquidity >= 1);
  return {
    pools: open.length ? open : pools,
    // As long as nobody can tell about the others there is no sum.
    liquidity: open.length && unread !== null ? open.reduce((sum, { liquidity }) => sum + liquidity, 0) : null,
    people: {},
  };
}

/** Whether a coin still trades on the curve that it was launched on, as far as our node knows. Once that is full, or left, it has a pool. */
export function stillOnCurve(ours: Ours | null, pools: Pools | null): boolean {
  const { launchpad = null, bonded = null, curve = null } = ours?.market ?? {};
  if (curve !== null) return launchpad !== null && bonded === null && curve < 100;
  return pools?.pools.length === 1 && /curve/i.test(pools.pools[0].dex) && (pools.liquidity ?? 0) > 0;
}

export { SOL };
