"use client";

import { useCallback } from "react";
import { page } from "./jupiter";
import { extend, join, meet, type Pages } from "./market-plan";
import { isAddress, readTrades } from "./market-read";
import { polled } from "./polled";

/** One trade. `usd` and `sol` are what it was worth, `amount` how many coins changed hands, `at` milliseconds. `marks` is what
 *  Jupiter says about the trader: `sniper`, `insider`, `influencer`, `topPnl`. */
export type Trade = { id: string; tx: string; at: number; buy: boolean; usd: number; sol: number | null; amount: number; price: number; trader: string; marks?: string[] };
/** Newest first. `more` asks for older ones, and is null when there are none. `busy` is true while they are on their way. */
export type Trades = { trades: Trade[] | null; more: (() => void) | null; busy: boolean };

type State = Pages & { busy: boolean };
const NOTHING: State = { trades: null, next: null, busy: false };
/** Jupiter hands out thirty at a time. So many pages are asked for in a row to meet what was there. */
const PAGES = 4;

const read = async (mint: string, next?: string | null): Promise<Pages> => readTrades(await page(`txs/${mint}${next ? `?${next}` : ""}`));

const reader = polled<State>(2_500, NOTHING, async (mint, had) => {
  let came = isAddress(mint) ? await read(mint) : { trades: [], next: null };
  for (let pages = 1; pages < PAGES && !meet(had, came) && came.next; pages++) came = extend(came, await read(mint, came.next));
  return (now) => {
    const pages = join(now, came);
    return pages === now ? now : { ...pages, busy: now.busy };
  };
});

/** Pages that are asked for when somebody looks at one wallet only. */
const OWN_PAGES = 3;
const own = polled<Trade[] | null>(10_000, null, async (key) => {
  const [mint, trader] = key.split(" ");
  if (!isAddress(mint) || !isAddress(trader)) return () => null;
  const ask = async (next = "") => readTrades(await page(`txs/${mint}?traderAddress=${trader}${next && `&${next}`}`));
  let came: Pages = await ask();
  for (let pages = 1; pages < OWN_PAGES && came.next; pages++) came = extend(came, await ask(came.next));
  return () => came.trades;
});
/** What one wallet did with the coin, newest first. Null until it is here, and without a wallet. */
export const useTradesOf = (mint: string, trader: string | null): Trade[] | null => own.use(trader ? `${mint} ${trader}` : "");

async function older(mint: string) {
  const { next, busy } = reader.get(mint);
  if (!next || busy) return;
  reader.set(mint, (had) => ({ ...had, busy: true }));
  const came = await read(mint, next).catch(() => null);
  // If the list has begun anew in the meantime, these are not the ones below it.
  reader.set(mint, (had) => ({ ...(came && had.next === next ? extend(had, came) : had), busy: false }));
}

/** The coin's trades, asked for every few seconds while somebody looks. A thousand are kept. */
export function useTrades(mint: string): Trades {
  const { trades, next, busy } = reader.use(mint);
  const more = useCallback(() => void older(mint), [mint]);
  return { trades, more: next ? more : null, busy };
}
