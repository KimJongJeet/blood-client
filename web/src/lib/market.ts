"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { type Answer, coins } from "./jupiter";
import { due, LANES, type Lane, MOST, rank, wait, type Want } from "./market-plan";
import { isAddress, merge, readAll, SOL, writtenAt } from "./market-read";
import { polled } from "./polled";

// What Jupiter knows about a coin: price, volume, holders. Our node cannot tell any of that before it replays blocks.
// The visitor's browser asks for it, with one store for the whole page: ten readers of a coin are one question.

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

  // What Jupiter does not tell about every coin, or not at every address.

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
  /** On Jupiter's list of coins that were looked at. */
  verified?: boolean;
  /** Percent of the supply with those who bought in the first moment, with friends of the creator, and with bots. */
  snipers?: number | null;
  insiders?: number | null;
  bots?: number | null;
  /** When its page on DexScreener was paid for, and the wide picture from there. */
  paid?: number | null;
  banner?: string | null;
  /** Made in pump.fun's mayhem mode. */
  mayhem?: boolean;
  /** The coin it pretends to be. */
  copies?: string | null;
};

/** One coin out of an answer of Jupiter's. */
export { read } from "./market-read";

const NOTHING: ReadonlyMap<string, Market> = new Map();
/** Coins that nobody asks for any more are forgotten above this number. */
const REMEMBERED = 3_000;
/** How often the page looks whether something is due. It costs nothing. */
const LOOK = 500;

let known = NOTHING;
const written = new Map<string, number>();
const asked = new Map<string, number>();
const wants = new Set<Want>();
const watchers = new Set<() => void>();
const flying = new Set<Lane>();
let timer: ReturnType<typeof setTimeout> | undefined;

/** Takes an answer in. One that was written before what is here changes nothing. */
function learn({ coins: answer, full }: Answer) {
  const next = new Map(known);
  let changed = false;
  for (const raw of answer) {
    const [market] = readAll([raw], full);
    if (!market) continue;
    const at = writtenAt(raw) ?? Date.now();
    if (at < (written.get(market.mint) ?? 0)) continue;
    written.set(market.mint, at);
    const had = next.get(market.mint);
    const now = merge(had, market);
    if (now === had) continue;
    next.set(market.mint, now);
    changed = true;
  }
  if (!changed) return;
  if (next.size > REMEMBERED) {
    const { fast, slow } = rank(wants);
    const wanted = new Set([...fast, ...slow]);
    for (const mint of next.keys()) {
      if (next.size <= REMEMBERED * 0.8) break;
      if (!wanted.has(mint)) for (const map of [next, written, asked]) map.delete(mint);
    }
  }
  known = next;
  for (const watcher of watchers) watcher();
}

async function call(lane: Lane, mints: string[]) {
  flying.add(lane);
  const now = Date.now();
  for (const mint of mints) asked.set(mint, now);
  try {
    learn(await coins("search", mints.join(",")));
  } catch {
    // What nobody has heard of yet stays the first to be asked for.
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

/** The market of these coins, the ones that matter most first. Asked for again as long as the page is looked at: the first
 *  hundred every four seconds, up to four hundred more in turn. */
export function useMarket(mints: string[]): ReadonlyMap<string, Market> {
  const wanted = [...new Set(mints)].filter(isAddress).slice(0, MOST).join(",");
  const { watch, get } = useMemo(() => view(wanted ? wanted.split(",") : []), [wanted]);
  return useSyncExternalStore(watch, get, () => NOTHING);
}

const trends = polled<Market[] | null>(30_000, null, async (frame) => {
  const answer = await coins("toptrending", frame);
  learn(answer);
  const list = readAll(answer.coins, answer.full).map((market) => known.get(market.mint) ?? market);
  return (had) => (list.length ? list : had);
});

/** Solana's coins that are traded most right now, whoever launched them. Null until they are here. */
export const useTrending = (frame: Frame): Market[] | null => trends.use(frame);

const watchSol = (watcher: () => void) => watch({ mints: [SOL], slow: true }, watcher);
const priceOfSol = () => known.get(SOL)?.price ?? null;
/** What a SOL costs in dollars. */
export const useSol = (): number | null => useSyncExternalStore(watchSol, priceOfSol, () => null);

type Found = { found: Market[]; busy: boolean };
const NONE: Found = { found: [], busy: false };
/** Answers of the last minutes, so that a word that is typed again is not asked for again. */
const heard = new Map<string, { at: number; found: Market[] }>();
const TRIES = 4;

async function search(wanted: string): Promise<Market[]> {
  const old = heard.get(wanted);
  if (old && Date.now() - old.at < 60_000) return old.found;
  // A comma would make it a list of addresses.
  const answer = await coins("search", wanted.replace(/,/g, " "));
  learn(answer);
  const found = readAll(answer.coins, answer.full).filter(({ mint }) => !isAddress(wanted) || mint === wanted);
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
  return useMemo(() => {
    if (wanted.length < 2) return NONE;
    if (answer.wanted === wanted) return { found: answer.found, busy: false };
    // While it looks, only what still fits stands there: nobody should open the coin of an older question.
    const word = wanted.toLowerCase();
    return { found: answer.found.filter(({ mint, name, symbol }) => mint === wanted || `${symbol} ${name}`.toLowerCase().includes(word)), busy: true };
  }, [wanted, answer]);
}
