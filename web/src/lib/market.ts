"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { due, LANES, type Lane, MOST, rank, wait, type Want } from "./market-plan";
import { isAddress, merge, SOL } from "./market-read";
import { ourCoins, readLinks, readPage } from "./ours";
import { both, type Latest, type OurCoins, type Ours, priced } from "./ours-read";
import { polled } from "./polled";

// Live prices, volumes, holders and stats come strictly from our own Blood node (`/api/market/*`), and beside them where the maker
// of each coin can be found. Zero external third-party market APIs are queried.

export const FRAMES = ["5m", "1h", "6h", "24h"] as const;
export type Frame = (typeof FRAMES)[number];

/** What happened in a stretch of time. Volumes are dollars, changes percent, null where nothing is known. `part`: not every trade of it was seen,
 *  so each sum is at least this, and what was bought less what was sold says nothing. */
export type Stats = { change: number | null; buys: number; sells: number; bought: number; sold: number; traders: number; holders: number | null; liquidity: number | null; part?: true };

export type Market = {
  mint: string;
  name: string;
  symbol: string;
  /** Null if only its mint can say it. */
  decimals: number | null;
  /** In dollars. */
  price: number | null;
  cap: number | null;
  fdv: number | null;
  liquidity: number | null;
  holders: number | null;
  /** Percent of the supply that the ten largest wallets hold, and the creator. */
  top: number | null;
  dev: number | null;
  /** How far it is on its launchpad's curve, in percent, and null for a coin without one. */
  curve: number | null;
  launchpad: string | null;
  /** When it left the curve, and the pool it trades in since. */
  bonded: number | null;
  pool: string | null;
  /** When it was made. Milliseconds, like every time here. */
  made: number | null;
  supply: number | null;
  maker: string | null;
  /** How many coins the creator has made, and how many of them left the curve. */
  makerCoins: number | null;
  makerBonded: number | null;
  /** Whether somebody can still make more of it, or freeze it. */
  mintable: boolean | null;
  freezable: boolean | null;
  links: { site: string | null; x: string | null; telegram: string | null; discord?: string | null };
  stats: Record<Frame, Stats>;

  /** The last minute, without traders, holders and liquidity. */
  minute?: Stats;
  /** Coins that can be traded. `cap` is counted with them, `fdv` with the whole supply. */
  circulating?: number | null;
  /** Whether it is a coin of the newer token program. */
  newer?: boolean;
  /** SOL that its traders have paid in fees. */
  fees?: number | null;
  /** 0 to 100: how much of its trading looks like people. */
  organic?: number | null;
  /** Verified badge from external lists. */
  verified?: boolean;
  /** Percent of the supply with those who bought in the first moment, with friends of the creator, and with bots. */
  snipers?: number | null;
  insiders?: number | null;
  bots?: number | null;
  /** Legacy fields kept optional for compatibility. */
  paid?: number | null;
  /** Made in pump.fun's mayhem mode. */
  mayhem?: boolean;
  /** Set if most of it lies in pools whose trades nobody has read, so its volume and its highs are not known. The small pool that the engine
   *  reads goes along with their price, or says nothing about it. Null while that is looked up. */
  elsewhere?: "along" | "nothing" | null;
  /** The coin it pretends to be. */
  copies?: string | null;
};

/** One coin out of an answer. */
export { read } from "./market-read";

const NOTHING: ReadonlyMap<string, Market> = new Map();
/** Coins that nobody asks for any more are forgotten above this number. */
const REMEMBERED = 3_000;
/** How often the page looks whether something is due. It costs nothing. */
const LOOK = 500;

let known = NOTHING;
let ourSol: number | null = null;
const oursByMint = new Map<string, Ours>();
/** What each coin cost in the latest block that anybody has told us about. */
const prices = new Map<string, Latest>();
const later = (mint: string, { slot }: Latest) => slot > (prices.get(mint)?.slot ?? 0);
/** Links of the coins that somebody has opened, from what their makers say about them. */
const linksByMint = new Map<string, Market["links"]>();
const asked = new Map<string, number>();
const wants = new Set<Want>();
const watchers = new Set<() => void>();
const flying = new Set<Lane>();
let timer: ReturnType<typeof setTimeout> | undefined;

function notify() {
  for (const watcher of watchers) watcher();
}

function prune(next: Map<string, Market>) {
  if (next.size <= REMEMBERED) return;
  const { fast, slow } = rank(wants);
  const wanted = new Set([...fast, ...slow]);
  for (const mint of next.keys()) {
    if (next.size <= REMEMBERED * 0.8) break;
    if (!wanted.has(mint)) {
      for (const map of [next, oursByMint, prices, linksByMint, asked]) map.delete(mint);
    }
  }
}

function commit(touched: Iterable<string>) {
  const next = new Map(known);
  let changed = false;
  for (const mint of touched) {
    const base = both(oursByMint.get(mint), undefined);
    if (!base) continue;
    const had = next.get(mint);
    const now = merge(had, { ...base, links: linksByMint.get(mint) ?? base.links });
    if (now === had) continue;
    next.set(mint, now);
    changed = true;
  }
  if (!changed) return;
  prune(next);
  known = next;
  notify();
}

/** Takes a page from our own Blood node in. */
function learnOurs(page: OurCoins | null) {
  if (!page) return;
  let solChanged = false;
  if (page.sol !== null && page.sol !== ourSol) {
    ourSol = page.sol;
    solChanged = true;
  }
  const touched: string[] = [];
  for (const one of page.coins) {
    const { market: { mint }, latest } = one;
    oursByMint.set(mint, priced(one, prices.get(mint)));
    if (latest && later(mint, latest)) prices.set(mint, latest);
    touched.push(mint);
  }
  if (touched.length) commit(touched);
  else if (solChanged) notify();
}

/** What the list of the screener says about its coins. */
export function learnList(page: Record<string, unknown> & { links?: Record<string, unknown> }) {
  for (const [mint, links] of Object.entries(page.links ?? {})) {
    const said = readLinks(links);
    if (said) linksByMint.set(mint, said);
  }
  learnOurs(readPage(page));
}

/** The candles of a coin come more often than its row. If they are of a later block, the whole page has the price from there. */
export function hear(mint: string, latest: Latest) {
  if (!later(mint, latest)) return;
  prices.set(mint, latest);
  const had = oursByMint.get(mint);
  if (!had) return;
  oursByMint.set(mint, priced(had, latest));
  commit([mint]);
}

/** Whoever has opened a coin hears of its links together with what its maker says about it. */
export function hearLinks(mint: string, links: Market["links"] | null) {
  if (!links) return;
  linksByMint.set(mint, links);
  commit([mint]);
}

/** What is known of a coin at this moment. */
export const marketNow = (mint: string): Market | null => known.get(mint) ?? null;

async function fetchOurs(lane: Lane, mints: string[]) {
  const all = mints.filter((mint) => mint !== SOL).sort();
  if (all.length) learnOurs(await ourCoins(`of/${all.join(",")}`, lane !== "new"));
}

async function call(lane: Lane, mints: string[]) {
  flying.add(lane);
  const now = Date.now();
  for (const mint of mints) asked.set(mint, now);
  try {
    await fetchOurs(lane, mints);
  } catch {
    for (const mint of mints) if (!known.has(mint)) asked.delete(mint);
  }
  flying.delete(lane);
}

function look() {
  timer = undefined;
  if (!wants.size || document.hidden) return;
  const wanted = rank(wants);
  for (const lane of LANES) {
    const mints = flying.has(lane) ? [] : due(lane, wanted, asked, Date.now());
    if (mints.length) void call(lane, mints).then(soon);
  }
  timer ??= setTimeout(look, LOOK);
}

/** Looks in a moment, so that components that appear together ask together. */
function soon() {
  clearTimeout(timer);
  timer = setTimeout(look, 25);
}

function watch(want: Want, watcher: () => void) {
  if (!wants.size) document.addEventListener("visibilitychange", soon);
  wants.add(want);
  watchers.add(watcher);
  soon();
  return () => {
    wants.delete(want);
    watchers.delete(watcher);
    if (wants.size) return;
    document.removeEventListener("visibilitychange", soon);
    clearTimeout(timer);
    timer = undefined;
  };
}

/** What one reader sees: all that is known, and a new map only when one of its own coins has changed. It may read more of them than it wants to have
 *  asked for. */
function view(mints: string[], wanted = mints) {
  let [all, shown] = [known, known];
  // One want for each reader, so that the first to leave takes only its own along.
  return {
    watch: (watcher: () => void) => watch({ mints: wanted }, watcher),
    get: () => {
      if (all !== known) {
        all = known;
        if (mints.some((mint) => shown.get(mint) !== known.get(mint))) shown = known;
      }
      return shown;
    },
  };
}

/** Passive reader of `known` that reacts to link and price updates without scheduling polling lanes. */
function passiveView(mints: string[]) {
  let [all, shown] = [known, known];
  return {
    watch: (watcher: () => void) => {
      watchers.add(watcher);
      return () => {
        watchers.delete(watcher);
      };
    },
    get: () => {
      if (all !== known) {
        all = known;
        if (mints.some((mint) => shown.get(mint) !== known.get(mint))) shown = known;
      }
      return shown;
    },
  };
}

function useKnown(mintsKey: string): ReadonlyMap<string, Market> {
  const { watch, get } = useMemo(() => passiveView(mintsKey ? mintsKey.split(",") : []), [mintsKey]);
  return useSyncExternalStore(watch, get, () => NOTHING);
}

/** The market of these coins, the ones that matter most first. Asked for again as long as the page is looked at: the first
 *  hundred every four seconds, up to four hundred more in turn. With `shown` only those are asked for, and the others are what somebody has said. */
export function useMarket(mints: string[], shown = mints): ReadonlyMap<string, Market> {
  const [read, wanted] = [mints, shown].map((all) => [...new Set(all)].filter(isAddress).slice(0, all === shown ? MOST : undefined).join(","));
  const { watch, get } = useMemo(() => view(read ? read.split(",") : [], wanted ? wanted.split(",") : []), [read, wanted]);
  return useSyncExternalStore(watch, get, () => NOTHING);
}

const trends = polled<Market[] | null>(30_000, null, async (which, had) => {
  const ours = await ourCoins(`top/${which}`, had !== null);
  if (ours) {
    learnOurs(ours);
    const list = ours.coins.map(({ market }) => known.get(market.mint) ?? market);
    // Somebody always trades something: a node that has no coin here has only just begun to look.
    return (had) => (list.length ? list : had);
  }
  throw new Error("Trending coins unavailable");
});

/** Solana's coins that are traded most right now, whoever launched them, or so many of them. Null until they are here. */
export function useTrending(frame: Frame, most?: number): Market[] | null {
  const list = trends.use(most ? `${frame}/${most}` : frame);
  const mintsKey = useMemo(() => (list ? list.map((coin) => coin.mint).join(",") : ""), [list]);
  const live = useKnown(mintsKey);
  return useMemo(() => {
    if (!list) return null;
    let changed = false;
    const next = list.map((coin) => {
      const current = live.get(coin.mint);
      if (current && current !== coin) {
        changed = true;
        return current;
      }
      return coin;
    });
    return changed ? next : list;
  }, [list, live]);
}

const watchSol = (watcher: () => void) => watch({ mints: [SOL], slow: true }, watcher);
const priceOfSol = () => ourSol ?? known.get(SOL)?.price ?? null;
/** What a SOL costs in dollars, read from Pyth updates in the blocks by our node. */
export const useSol = (): number | null => useSyncExternalStore(watchSol, priceOfSol, () => null);

/** `failed`: nobody could look, which is not the same as nothing found. */
type Found = { found: Market[]; busy: boolean; failed: boolean };
const NONE: Found = { found: [], busy: false, failed: false };
/** Answers of the last minutes, so that a word that is typed again is not asked for again. */
const heard = new Map<string, { at: number; found: Market[] }>();
const TRIES = 4;

async function search(wanted: string): Promise<Market[]> {
  const old = heard.get(wanted);
  if (old && Date.now() - old.at < 60_000) {
    return old.found.map((coin) => known.get(coin.mint) ?? coin);
  }
  const addressQuery = isAddress(wanted);
  const cleaned = wanted.replace(/[,/?#\\]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
  const safe = !addressQuery && cleaned.startsWith("$") && cleaned.length > 1 ? cleaned.slice(1).trim() : cleaned;
  const canQueryNode = safe.length > 0 && safe !== "." && safe !== "..";

  // Query strictly our own Blood SVM `/api/market/find/<q>` (and `/api/market/of/<mint>` for exact addresses).
  const ours = addressQuery
    ? (await ourCoins(`of/${wanted}`).catch(() => null)) ??
      (canQueryNode ? await ourCoins(`find/${encodeURIComponent(safe)}`).catch(() => null) : null)
    : canQueryNode
      ? await ourCoins(`find/${encodeURIComponent(safe)}`).catch(() => null)
      : null;

  if (!ours) throw new Error("Nobody can look right now");

  learnOurs(ours);
  const matchedOurs = addressQuery
    ? ours.coins.filter((one) => one.market.mint === wanted)
    : ours.coins;

  const byMint = new Map<string, Market>();
  for (const one of matchedOurs) {
    const mint = one.market.mint;
    byMint.set(mint, known.get(mint) ?? one.market);
  }
  const found = [...byMint.values()];
  // A price that nobody can tell for a moment is asked for again with the next look.
  if (found.every(({ elsewhere }) => elsewhere !== null)) heard.set(wanted, { at: Date.now(), found });
  for (const word of [...heard.keys()].slice(0, Math.max(heard.size - 50, 0))) heard.delete(word);
  return found;
}

/** Coins of all of Solana that go by this name, ticker or address, the best match first. */
export function useFound(text: string): Found {
  const wanted = text.trim().slice(0, 80);
  const [answer, setAnswer] = useState<{ wanted: string; found: Market[]; failed: boolean }>({ wanted: "", found: [], failed: false });
  useEffect(() => {
    if (wanted.length < 2) return;
    let gone = false;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async (failed: number) => {
      const found = await search(wanted).catch(() => null);
      if (gone) return;
      if (found || failed === TRIES) setAnswer({ wanted, found: found ?? [], failed: !found });
      else timer = setTimeout(ask, wait(failed, 500), failed + 1);
    };
    timer = setTimeout(ask, heard.has(wanted) ? 0 : 280, 1);
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [wanted]);
  const mintsKey = useMemo(() => answer.found.map((coin) => coin.mint).join(","), [answer.found]);
  const live = useKnown(mintsKey);
  return useMemo(() => {
    if (wanted.length < 2) return NONE;
    const hydrated = answer.found.map((coin) => live.get(coin.mint) ?? coin);
    if (answer.wanted === wanted) return { found: hydrated, busy: false, failed: answer.failed };
    // While it looks, only what still fits stands there: nobody should open the coin of an older question.
    const word = wanted.toLowerCase();
    return { found: hydrated.filter(({ mint, name, symbol }) => mint === wanted || `${symbol} ${name}`.toLowerCase().includes(word)), busy: true, failed: false };
  }, [wanted, answer, live]);
}
