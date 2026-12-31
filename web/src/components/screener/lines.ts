import { plain, short } from "@/lib/format";
import { type Launch, PADS } from "@/lib/launch";
import type { Frame, Market } from "@/lib/market";
import { traded } from "@/lib/market-read";
import { type Bounds, orderOf, type Range, RANGES, type Sort, type Tab, type View } from "./view";

/** A coin as its row shows it, in plain values that are rounded like the row writes them. Null is not known. */
export type Line = {
  mint: string;
  name: string;
  symbol: string;
  /** What it trades against, if that is not SOL. */
  against: string | null;
  site: string | null;
  x: string | null;
  telegram: string | null;
  /** Made in pump.fun's mayhem mode, and a name like the one of a bigger coin. */
  mayhem: boolean;
  copies: boolean;
  /** Out of the blocks: the last two of these only for the coins of the launchpads that our servers follow. */
  made: number | null;
  named: number | null;
  /** The transactions of the last two minutes, three seconds each, as a text. */
  beats: string | null;
  /** Market figures from our Blood node or fallback feed. */
  price: number | null;
  /** Not every trade of the stretch was seen, so what is counted is at least this. */
  part: boolean;
  buys: number | null;
  sells: number | null;
  volume: number | null;
  net: number | null;
  traders: number | null;
  "5m": number | null;
  "1h": number | null;
  "6h": number | null;
  "24h": number | null;
  liquidity: number | null;
  cap: number | null;
  holders: number | null;
  top: number | null;
  dev: number | null;
  snipers: number | null;
  insiders: number | null;
  fees: number | null;
  mintable: boolean | null;
  freezable: boolean | null;
  decimals: number | null;
  newer: boolean | null;
  launchpad: string | null;
  curve: number | null;
  bonded: number | null;
  /** How many coins its creator has made, and how many of them got to the end of their curve. */
  coins: number | null;
  bonds: number | null;
};

/** What new coins are paired with besides SOL and each other. */
const PAIRS: Record<string, string> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC",
  pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn: "PUMP",
};

const round = (n: number | null | undefined, digits = 3) => (n == null || !Number.isFinite(n) ? null : Number(n.toPrecision(digits)));
/** A stranger's link, if it is one that a browser opens as a page. */
export const web = (url: string | null | undefined) => (url && /^https?:\/\/[^\s"'<>]+$/i.test(url) ? url : null);

function figures(market: Market | undefined, frame: Frame) {
  // Nobody counts the trades of a coin that is traded elsewhere.
  const stats = market?.elsewhere === undefined ? traded(market?.stats[frame]) : null;
  return {
    site: web(market?.links.site),
    x: web(market?.links.x),
    telegram: web(market?.links.telegram),
    mayhem: market?.mayhem ?? false,
    copies: !!market?.copies && market.copies !== market.mint,
    price: round(market?.price, 4),
    part: stats?.part ?? false,
    buys: stats?.buys ?? null,
    sells: stats?.sells ?? null,
    volume: stats ? round(stats.bought + stats.sold) : null,
    net: stats && !stats.part ? round(stats.bought - stats.sold) : null,
    traders: round(stats?.traders),
    "5m": round(market?.stats["5m"].change),
    "1h": round(market?.stats["1h"].change),
    "6h": round(market?.stats["6h"].change),
    "24h": round(market?.stats["24h"].change),
    liquidity: round(market?.liquidity),
    cap: round(market?.cap),
    holders: round(market?.holders),
    top: round(market?.top),
    dev: round(market?.dev),
    snipers: round(market?.snipers),
    insiders: round(market?.insiders),
    fees: round(market?.fees),
    mintable: market?.mintable ?? null,
    freezable: market?.freezable ?? null,
    decimals: market?.decimals ?? null,
    newer: market?.newer ?? null,
    launchpad: market?.launchpad ?? null,
    curve: round(market?.curve),
    bonded: market?.bonded ?? null,
    coins: market?.makerCoins ?? null,
    bonds: market?.makerBonded ?? null,
  };
}

/** Bars from the first one that has something in it. A coin that nobody touches any more stays the same text. */
const beatsOf = (bars: number[]) => {
  const first = bars.findIndex((n) => n > 0);
  return first < 0 ? "" : bars.slice(first).join();
};

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** What a coin trades against. Our node tells its address, and the price engine its symbol, or the beginning of an address. */
function pairOf(pair: string | null, known: ReadonlyMap<string, Launch>): string | null {
  if (!pair || pair === "SOL") return null;
  // Whoever made that coin chose its symbol, so it may be of any length.
  if (!ADDRESS.test(pair)) return pair.length > 12 ? `${pair.slice(0, 12)}…` : pair.replace(/\.{3}$/, "…");
  return PAIRS[pair] ?? known.get(pair)?.[7] ?? `${pair.slice(0, 4)}…`;
}

/** A coin of a launchpad that our servers follow. */
export function ourLine([, made, , mint, , pair, name, symbol, named, bars, , pad = 0]: Launch, market: Market | undefined, frame: Frame, known: ReadonlyMap<string, Launch>): Line {
  return { mint, name, symbol, against: pairOf(pair, known), made: made || null, named, beats: beatsOf(bars), ...figures(market, frame), launchpad: market?.launchpad ?? PADS[pad] ?? null };
}

/** Any other coin of Solana. */
export function anyLine(market: Market, frame: Frame): Line {
  const symbol = plain(market.symbol, 24) || "?";
  return { mint: market.mint, name: plain(market.name, 60) || symbol, symbol, against: null, made: market.made, named: null, beats: null, ...figures(market, frame) };
}

/** A coin of the watchlist, whoever made it. Until somebody has told its name it goes by its address. */
export function starLine(mint: string, market: Market | undefined, frame: Frame, known: ReadonlyMap<string, Launch>): Line {
  const launch = known.get(mint);
  if (launch) return ourLine(launch, market, frame, known);
  return market ? anyLine(market, frame) : { mint, name: "", symbol: short(mint, 4), against: null, made: null, named: null, beats: null, ...figures(market, frame) };
}

/** Hands out the line of last time if nothing in it changed, so that its row is left alone. */
export function steady(had: Map<string, Line>, line: Line): Line {
  const before = had.get(line.mint);
  if (before && (Object.keys(line) as (keyof Line)[]).every((key) => before[key] === line[key])) return before;
  had.set(line.mint, line);
  return line;
}

const recent = (beats: string | null) => (beats === null ? null : beats.split(",").reduce((sum, n) => sum + Number(n), 0));

/** What a column sorts by, as large as the figure in it. */
export function valueOf(line: Line, sort: Sort): number | null {
  if (sort === "age") return line.made === null ? null : -line.made;
  if (sort === "beats") return recent(line.beats);
  if (sort === "txs") return line.buys === null ? null : line.buys + (line.sells ?? 0);
  // Past the end of the curve the ones that got there last come first.
  if (sort === "curve") return line.bonded === null ? line.curve : 100 + line.bonded / 1e13;
  return line[sort];
}

const BELONGS: Record<Tab, (line: Line, frame: Frame) => boolean> = {
  // One that nobody saw being made is older than our node.
  new: (line) => line.made !== null,
  active: () => true,
  gainers: (line, frame) => (line[frame] ?? 0) > 0,
  volume: (line) => (line.volume ?? 0) > 0,
  bonding: (line) => line.bonded === null && (line.curve ?? 0) > 0,
  bonded: (line) => line.bonded !== null,
  trending: () => true,
  watchlist: () => true,
};

const inside = (n: number | null, [least, most]: Bounds) => n !== null && (least === null || n >= least) && (most === null || n <= most);

/** What a range asks of a coin. Whatever is not known fits into none. */
function figureOf(line: Line, range: Range, frame: Frame, now: number): number | null {
  if (range === "age") return line.made === null ? null : (now - line.made) / 60_000;
  if (range === "change") return line[frame];
  if (range === "txs") return valueOf(line, range);
  if (range === "curve") return line.bonded === null ? line.curve : 100;
  // Where the holders are known and none of them is the creator, the creator holds nothing.
  if (range === "dev") return line.dev ?? (line.top === null ? null : 0);
  return line[range];
}

const words = (text: string) => text.toLowerCase().split(",").map((one) => one.trim()).filter(Boolean);
const isCalled = ({ name, symbol }: Line, some: string[]) => some.some((one) => `${name}\n${symbol}`.toLowerCase().includes(one));

const ticker = ({ symbol }: Line) => symbol.replace(/^\$/, "").toLowerCase();

/** The lines a view shows, in its order. `now` is the node's time. */
export function pick(lines: Line[], view: View, now: number): Line[] {
  const [has, lacks] = [words(view.has), words(view.lacks)];
  let left = lines.filter((line) => BELONGS[view.tab](line, view.frame));
  if (view.pads.length) left = left.filter((line) => view.pads.some((pad) => pad === line.launchpad));
  if (view.pairs.length) left = left.filter(({ against }) => view.pairs.includes(against === null ? "SOL" : against === "USDC" ? "USDC" : "Other"));
  if (has.length) left = left.filter((line) => isCalled(line, has));
  if (lacks.length) left = left.filter((line) => !isCalled(line, lacks));
  for (const range of RANGES) {
    const bounds = view.bounds[range];
    if (bounds) left = left.filter((line) => inside(figureOf(line, range, view.frame, now), bounds));
  }
  if (view.links) left = left.filter((line) => line.site ?? line.x ?? line.telegram);
  for (const link of ["site", "x", "telegram"] as const) if (view[link]) left = left.filter((line) => line[link]);
  if (view.calm) left = left.filter((line) => !line.mayhem);
  if (view.unique) {
    const largest = new Map<string, Line>();
    for (const line of lines) {
      const other = largest.get(ticker(line));
      if (!other || (line.cap ?? -1) > (other.cap ?? -1) || (line.cap === other.cap && (line.made ?? Infinity) < (other.made ?? Infinity))) largest.set(ticker(line), line);
    }
    left = left.filter((line) => largest.get(ticker(line)) === line);
  }
  const order = orderOf(view);
  if (!order) return left;
  const values = new Map(left.map((line) => [line, valueOf(line, order.sort)]));
  return [...left].sort((a, b) => {
    const [x, y] = [values.get(a)!, values.get(b)!];
    if (x === null || y === null) return x === y ? (b.made ?? 0) - (a.made ?? 0) : x === null ? 1 : -1;
    return (order.up ? x - y : y - x) || (b.named ?? 0) - (a.named ?? 0) || (b.made ?? 0) - (a.made ?? 0);
  });
}
