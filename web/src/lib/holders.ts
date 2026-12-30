"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { type About, countNow, FIRST_VIEW, type Head, type One, type Page, type Row, type View } from "./holders-read";
import type { Market } from "./market";
import { polled } from "./polled";

/** A wallet that holds the coin. `share` is percent of the supply, `name` what is known about it: a pool, an exchange. */
export type Holder = {
  address: string;
  amount: number;
  share: number | null;
  name: string | null;
  /** What it is: a wallet, a pool, the launchpad's curve, an exchange, a lock, or a market maker. */
  kind?: "wallet" | "pool" | "curve" | "exchange" | "lock" | "maker";
  /** The name its owner goes by on X or pump.fun, when known. */
  who?: string | null;
  /** How many SOL are in it. */
  sol?: number | null;
  /** Tags for the holder: `sniper`, `insider`, `influencer`, `topPnl`. */
  marks?: string[];
  /** Dollars and percent that the wallet has made with the coin. */
  gained?: number | null;
  gain?: number | null;
};

// ---- All of them, a page at a time

/** The pages that somebody has scrolled to. The first one is asked for each time, and the others take turns. `lost`: nobody has
 *  answered yet, and it was asked for twice. */
type Loaded = { pages: Page[]; turn: number; busy: boolean; lost?: true };
const NOTHING: Loaded = { pages: [], turn: 0, busy: false };

async function ask<T>(address: string): Promise<T> {
  const response = await fetch(address, { signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${response.status}`);
  return response.json();
}
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const again = <T>(address: string): Promise<T> => ask<T>(address).catch(() => later(1_200).then(() => ask<T>(address)));
/** The first page. Where there is nothing yet, one failure is not the end. */
async function firstOf(key: string, had: Loaded): Promise<Page> {
  if (had.pages.length) return ask(key);
  try {
    return await again<Page>(key);
  } catch (error) {
    leave(key);
    throw error;
  }
}
function leave(key: string): void {
  lists.set(key, (now) => (now.pages.length ? now : { ...now, lost: true }));
}
const startsAt = (pages: readonly Page[], i: number) => pages.slice(0, i).reduce((sum, { rows }) => sum + rows.length, 0);
const at = (key: string, from: number) => `${key}${from ? `${key.includes("?") ? "&" : "?"}from=${from}` : ""}`;

const lists = polled<Loaded>(10_000, NOTHING, async (key, had) => {
  const others = had.pages.length - 1;
  const turn = others > 0 ? 1 + (had.turn % others) : 0;
  const [first, other] = await Promise.all([firstOf(key, had), turn ? ask<Page>(at(key, startsAt(had.pages, turn))) : null]);
  counts.set(key.split(/[/?]/)[3], first);
  tell();
  return ({ pages, busy }) => ({ pages: pages.length ? pages.map((page, i) => (i === 0 ? first : i === turn && other ? other : page)) : [first], turn, busy });
});

async function loadMore(key: string) {
  const had = lists.get(key);
  const from = had.pages.at(-1)?.next;
  if (had.busy || !from) return;
  lists.set(key, (now) => ({ ...now, busy: true }));
  // Whoever still looks at the end asks again as soon as this is over, so a failure takes its time.
  const page = await again<Page>(at(key, from)).catch(() => later(5_000).then(() => null));
  lists.set(key, (now) => ({ ...now, busy: false, pages: page && now.pages.length === had.pages.length ? [...now.pages, page] : now.pages }));
}

/** A list that nobody can see right now is asked for this often. */
const UNSEEN_MS = 60_000;

/** Who holds a coin, in the order and of the kind that somebody has chosen. `more` reads on, and is null at the end. `lost`: it
 *  could not be read. */
export function useHolderList(mint: string, { who, sort, up, only, find }: View, seen = true): { pages: Page[] | null; more: (() => void) | null; busy: boolean; lost: boolean } {
  const query = new URLSearchParams({ ...(who === "holders" ? {} : { who }), ...(sort === FIRST_VIEW[who].sort ? {} : { sort }), ...(up ? { up: "1" } : {}), ...(only ? { only } : {}), ...(find ? { find } : {}) }).toString();
  const key = `/api/holders/${mint}${query && `?${query}`}`;
  const loaded = lists.use(key, seen ? undefined : UNSEEN_MS);
  const read = useSyncExternalStore(onRead, () => reads, () => 0);
  const more = useCallback(() => void loadMore(key), [key]);
  const pages = useMemo(() => {
    if (!loaded.pages.length) return null;
    // Between two pages somebody may have moved from one to the other.
    const seen = new Set<string>();
    return loaded.pages.map((page) => ({ ...page, rows: page.rows.filter(({ address }: Row) => !seen.has(address) && seen.add(address)).map((row) => (read ? newest(mint, row, page.slot) : row)) }));
  }, [loaded, mint, read]);
  return { pages, more: loaded.pages.at(-1)?.next ? more : null, busy: loaded.busy, lost: loaded.lost === true };
}

/** What the last list of a coin has counted, in whichever order. */
const counts = new Map<string, Pick<Head, "count" | "books">>();
/** The market of a coin with as many holders as the list says, so that there is one number on the page. Until somebody has counted them,
 *  and where nobody can, it is that of the engine. */
export function useCounted(mint: string, market: Market | null): Market | null {
  const counted = useSyncExternalStore(onRead, () => counts.get(mint) ?? null, () => null);
  return useMemo(() => (market && counted ? { ...market, holders: countNow(counted, market.holders) } : market), [market, counted]);
}

// ---- One of them alone

/** Whoever only passes over a wallet does not want to know anything about it. */
const STAYS_MS = 140;
const aloneAt = (mint: string, wallet: string) => `/api/holders/${mint}?one=${wallet}`;
/** Undefined while it is looked up, null if it cannot be read. */
const alone = polled<One | null | undefined>(10_000, undefined, async (key, had) => {
  if (!key) return (now) => now;
  const one = await again<One>(key).catch(() => had ?? null);
  tell();
  return () => one;
});
/** How often something was read that others show as well. */
let reads = 0;
const readers = new Set<() => void>();
function onRead(reader: () => void) {
  readers.add(reader);
  return () => void readers.delete(reader);
}
/** It is theirs as soon as it is where they look for it. */
function tell() {
  queueMicrotask(() => {
    reads++;
    for (const reader of readers) reader();
  });
}
/** The row of a list with what was read of that wallet alone, as long as that is newer: the list and the card beside it never say two
 *  different things. */
function newest(mint: string, row: Row, slot: number): Row {
  const one = alone.get(aloneAt(mint, row.address));
  return one?.row && one.slot > slot ? { ...row, coins: one.row.coins, sol: one.row.sol, did: row.kind === "vault" ? row.did : one.row.did } : row;
}
/** What one wallet has and did with the coin, wherever somebody meets it. What the list knows of it stands until it is read alone. */
export function useHolder(mint: string, wallet: string): One | null | undefined {
  const [stays, setStays] = useState(false);
  useEffect(() => {
    const timer = setTimeout(setStays, STAYS_MS, true);
    return () => clearTimeout(timer);
  }, []);
  const one = alone.use(stays ? aloneAt(mint, wallet) : "");
  if (one) return one;
  for (const page of lists.get(`/api/holders/${mint}`).pages) {
    const row = page.rows.find(({ address }) => address === wallet);
    if (row) return { row, slot: page.slot, supply: page.supply, whole: page.whole, since: page.since };
  }
  return one;
}

const reports = polled<About | null>(60_000, null, async (key) => {
  const about = await ask<About>(key);
  return () => about;
});
/** What the open row of a holder tells. Null while it is looked up. */
export const useAbout = (mint: string, wallet: string) => reports.use(`/api/holders/${mint}?wallet=${wallet}`);
