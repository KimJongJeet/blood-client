"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { type Answer, coins } from "./jupiter";
import { due, LANES, type Lane, MOST, rank, wait, type Want } from "./market-plan";
import { isAddress, merge, picture, readAll, record, SOL, writtenAt } from "./market-read";
import { ourCoins } from "./ours";
import { both, type OurCoins, type Ours } from "./ours-read";
import { polled } from "./polled";

// Live prices, volumes, holders and stats come from our own Blood node first (`/api/market/*`),
// and icons/links for node-tracked coins come from `/api/about/*`. External fallbacks only fill in
// older coins that predate the node's start or non-pump tokens, with one store for the whole page.

export const FRAMES = ["5m", "1h", "6h", "24h"] as const;
export type Frame = (typeof FRAMES)[number];

/** What happened in a stretch of time. Volumes are dollars, changes percent, null where nothing is known. */
export type Stats = { change: number | null; buys: number; sells: number; bought: number; sold: number; traders: number; holders: number | null; liquidity: number | null };

export type Market = {
  mint: string;
  name: string;
  symbol: string;
  icon: string | null;
  decimals: number;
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
  banner?: string | null;
  /** Made in pump.fun's mayhem mode. */
  mayhem?: boolean;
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

type AboutMeta = { icon: string | null; links: Market["links"] };
/** Maximum concurrent `/api/about/[mint]` hydration requests and queue cap per wave. */
const ABOUT_CONCURRENCY = 3;
const ABOUT_QUEUE_MAX = 24;

let known = NOTHING;
let ourSol: number | null = null;
const oursByMint = new Map<string, Ours>();
const theirsByMint = new Map<string, Market>();
const aboutByMint = new Map<string, AboutMeta>();
const aboutAsked = new Set<string>();
const aboutQueue: string[] = [];
let aboutFlying = 0;
let aboutQuietUntil = 0;
const written = new Map<string, number>();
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
      for (const map of [next, oursByMint, theirsByMint, aboutByMint, written, asked]) map.delete(mint);
      aboutAsked.delete(mint);
    }
  }
}

function href(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 600) return null;
  try {
    const url = new URL(v.trim());
    return /^https?:$/.test(url.protocol) && url.hostname.includes(".") && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function applyAbout(market: Market, meta: AboutMeta | undefined): Market {
  if (!meta) return market;
  return {
    ...market,
    icon: meta.icon ?? market.icon,
    links: {
      site: meta.links.site ?? market.links.site,
      x: meta.links.x ?? market.links.x,
      telegram: meta.links.telegram ?? market.links.telegram,
      discord: meta.links.discord ?? market.links.discord ?? null,
    },
  };
}

function commit(touched: Iterable<string>) {
  const next = new Map(known);
  let changed = false;
  for (const mint of touched) {
    const base = both(oursByMint.get(mint), theirsByMint.get(mint));
    if (!base) continue;
    const combined = applyAbout(base, aboutByMint.get(mint));
    const had = next.get(mint);
    const now = merge(had, combined);
    if (now === had) continue;
    next.set(mint, now);
    changed = true;
  }
  if (!changed) return;
  prune(next);
  known = next;
  notify();
}

async function fetchAbout(mint: string) {
  if (Date.now() < aboutQuietUntil) return;
  try {
    const answer = await fetch(`/api/about/${mint}`, { signal: AbortSignal.timeout(8_000) });
    if (answer.status === 429 || answer.status === 503) {
      aboutQuietUntil = Date.now() + 30_000;
      aboutQueue.length = 0;
      return;
    }
    if (!answer.ok) return;
    const raw = record(await answer.json());
    const rawLinks = record(raw.links);
    aboutByMint.set(mint, {
      icon: picture(raw.image),
      links: {
        site: href(rawLinks.site),
        x: href(rawLinks.x),
        telegram: href(rawLinks.telegram),
        discord: href(rawLinks.discord),
      },
    });
    commit([mint]);
  } catch {
    // Do not tight-loop retry aborted or timed-out metadata lookups.
  }
}

function drainAbout() {
  if (Date.now() < aboutQuietUntil) {
    aboutQueue.length = 0;
    return;
  }
  while (aboutFlying < ABOUT_CONCURRENCY && aboutQueue.length) {
    const mint = aboutQueue.shift()!;
    const ours = oursByMint.get(mint);
    if (!ours || (!ours.whole && known.get(mint)?.icon)) {
      aboutAsked.delete(mint);
      continue;
    }
    aboutFlying++;
    void fetchAbout(mint).finally(() => {
      aboutFlying--;
      drainAbout();
    });
  }
}

function hydrateAbout(mints: Iterable<string>, includeAdopted = false) {
  if (Date.now() < aboutQuietUntil) return;
  let added = false;
  for (const mint of mints) {
    if (aboutQueue.length >= ABOUT_QUEUE_MAX) break;
    if (mint === SOL || aboutAsked.has(mint) || aboutByMint.has(mint)) continue;
    const ours = oursByMint.get(mint);
    if (!ours) continue;
    if (!includeAdopted && !ours.whole) continue;
    if (!ours.whole && known.get(mint)?.icon) continue;
    aboutAsked.add(mint);
    aboutQueue.push(mint);
    added = true;
  }
  if (added) drainAbout();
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
    oursByMint.set(one.market.mint, one);
    touched.push(one.market.mint);
  }
  if (touched.length) commit(touched);
  else if (solChanged) notify();
}

/** Takes an external fallback answer in. One that was written before what is here changes nothing. */
function learn({ coins: answer, full }: Answer) {
  const touched: string[] = [];
  for (const raw of answer) {
    const [market] = readAll([raw], full);
    if (!market) continue;
    const at = writtenAt(raw) ?? Date.now();
    if (at < (written.get(market.mint) ?? 0)) continue;
    written.set(market.mint, at);
    const had = theirsByMint.get(market.mint);
    const now = merge(had, market);
    if (now === had) continue;
    theirsByMint.set(market.mint, now);
    touched.push(market.mint);
  }
  if (touched.length) commit(touched);
}

async function fetchOurs(lane: Lane, mints: string[]): Promise<string[]> {
  const seen = new Set<string>();
  if (lane === "fast") {
    const fresh = await ourCoins("new");
    if (fresh) {
      learnOurs(fresh);
      for (const one of fresh.coins) seen.add(one.market.mint);
    }
  }
  const rest = mints.filter((mint) => !seen.has(mint) && mint !== SOL).sort();
  if (rest.length) learnOurs(await ourCoins(`of/${rest.join(",")}`));
  return [...seen];
}

async function call(lane: Lane, mints: string[]) {
  flying.add(lane);
  const now = Date.now();
  for (const mint of mints) asked.set(mint, now);
  try {
    const learnedNew = await fetchOurs(lane, mints);
    // Hydrate icon and links from our own `/api/about/[mint]` for coins our node knows completely.
    const { fast, slow } = rank(wants);
    const wanted = new Set([...fast, ...slow]);
    hydrateAbout([...mints, ...learnedNew.filter((mint) => wanted.has(mint))]);

    // Only ask the external fallback for coins our node does not know completely yet.
    const needFallback = mints.filter((mint) => {
      if (mint === SOL) return ourSol === null;
      const ours = oursByMint.get(mint);
      return !ours?.whole;
    });
    if (needFallback.length) {
      try {
        learn(await coins("search", needFallback.join(",")));
      } catch {
        for (const mint of needFallback) if (!known.has(mint)) asked.delete(mint);
      }
    }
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

/** What one reader sees: all that is known, and a new map only when one of its own coins has changed. */
function view(mints: string[]) {
  let [all, shown] = [known, known];
  // One want for each reader, so that the first to leave takes only its own along.
  return {
    watch: (watcher: () => void) => watch({ mints }, watcher),
    get: () => {
      if (all !== known) {
        all = known;
        if (mints.some((mint) => shown.get(mint) !== known.get(mint))) shown = known;
      }
      return shown;
    },
  };
}

/** Passive reader of `known` that reacts to icon and price updates without scheduling polling lanes. */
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
 *  hundred every four seconds, up to four hundred more in turn. */
export function useMarket(mints: string[]): ReadonlyMap<string, Market> {
  const wanted = [...new Set(mints)].filter(isAddress).slice(0, MOST).join(",");
  const { watch, get } = useMemo(() => view(wanted ? wanted.split(",") : []), [wanted]);
  return useSyncExternalStore(watch, get, () => NOTHING);
}

const trends = polled<Market[] | null>(30_000, null, async (frame) => {
  const span = frame as Frame;
  const ours = await ourCoins(`top/${span}`);
  if (ours) learnOurs(ours);
  if (ours !== null && ours.coins.length >= 10) {
    hydrateAbout(ours.coins.map((one) => one.market.mint), true);
    const list = ours.coins.map(({ market }) => known.get(market.mint) ?? market);
    return (had) => (list.length ? list : had);
  }
  const fallback = await coins("toptrending", span).catch(() => null);
  if (fallback) {
    learn(fallback);
    const list = readAll(fallback.coins, fallback.full).map((market) => known.get(market.mint) ?? market);
    return (had) => (list.length ? list : had);
  }
  if (ours?.coins.length) {
    hydrateAbout(ours.coins.map((one) => one.market.mint), true);
    const list = ours.coins.map(({ market }) => known.get(market.mint) ?? market);
    return (had) => (list.length ? list : had);
  }
  throw new Error("Trending coins unavailable");
});

/** Solana's coins that are traded most right now, whoever launched them. Null until they are here. */
export function useTrending(frame: Frame): Market[] | null {
  const list = trends.use(frame);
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

type Found = { found: Market[]; busy: boolean };
const NONE: Found = { found: [], busy: false };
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

  // Query Blood SVM `/api/market/find/<q>` FIRST so Screener searches cost zero Jupiter calls.
  const ours = canQueryNode ? await ourCoins(`find/${encodeURIComponent(safe)}`).catch(() => null) : null;
  if (ours && ours.coins.length > 0) {
    const matchedOurs = addressQuery
      ? ours.coins.filter((one) => one.market.mint === wanted)
      : ours.coins;
    if (matchedOurs.length > 0) {
      learnOurs(ours);
      hydrateAbout(matchedOurs.map((one) => one.market.mint), true);
      const byMint = new Map<string, Market>();
      for (const one of matchedOurs) {
        const mint = one.market.mint;
        byMint.set(mint, known.get(mint) ?? one.market);
      }
      const found = [...byMint.values()];
      heard.set(wanted, { at: Date.now(), found });
      for (const word of [...heard.keys()].slice(0, Math.max(heard.size - 50, 0))) heard.delete(word);
      return found;
    }
  }

  // Fallback to Jupiter strictly when Blood SVM returned 0 matching coins or was unavailable.
  const jupQuery = wanted.replace(/,/g, " ");
  const theirs = await coins("search", jupQuery).catch(() => null);
  if (!ours && !theirs) throw new Error("Search unavailable");
  if (ours) learnOurs(ours);
  if (theirs) learn(theirs);

  const byMint = new Map<string, Market>();
  for (const one of theirs ? readAll(theirs.coins, theirs.full) : []) {
    if (!addressQuery || one.mint === wanted) byMint.set(one.mint, known.get(one.mint) ?? one);
  }
  const found = [...byMint.values()];
  heard.set(wanted, { at: Date.now(), found });
  for (const word of [...heard.keys()].slice(0, Math.max(heard.size - 50, 0))) heard.delete(word);
  return found;
}

/** Coins of all of Solana that go by this name, ticker or address, the best match first. */
export function useFound(text: string): Found {
  const wanted = text.trim().slice(0, 80);
  const [answer, setAnswer] = useState<{ wanted: string; found: Market[] }>({ wanted: "", found: [] });
  useEffect(() => {
    if (wanted.length < 2) return;
    let gone = false;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async (failed: number) => {
      const found = await search(wanted).catch(() => null);
      if (gone) return;
      if (found || failed === TRIES) setAnswer({ wanted, found: found ?? [] });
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
    if (answer.wanted === wanted) return { found: hydrated, busy: false };
    // While it looks, only what still fits stands there: nobody should open the coin of an older question.
    const word = wanted.toLowerCase();
    return { found: hydrated.filter(({ mint, name, symbol }) => mint === wanted || `${symbol} ${name}`.toLowerCase().includes(word)), busy: true };
  }, [wanted, answer, live]);
}
