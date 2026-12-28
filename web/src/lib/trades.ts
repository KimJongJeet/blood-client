"use client";

import { useCallback } from "react";
import { page } from "./jupiter";
import { extend, join, meet, type Pages } from "./market-plan";
import { isAddress, readTrades } from "./market-read";
import { ourTrader, ourTrades } from "./ours";
import { polled } from "./polled";

/** One trade. `usd` and `sol` are what it was worth, `amount` how many coins changed hands, `at` milliseconds. `marks` labels
 *  the trader when known: `sniper`, `insider`, `influencer`, `topPnl`. `origin`, `masked`, and `maskKind` carry zero-RPC
 *  terminal attribution and anti-masking proof computed by Blood SVM (`svm/origin.blood`). */
export type Trade = {
  id: string;
  tx: string;
  at: number;
  buy: boolean;
  usd: number;
  sol: number | null;
  amount: number;
  price: number;
  trader: string;
  marks?: string[];
  origin?: number;
  masked?: number;
  maskKind?: number;
};
/** Newest first. `more` asks for older ones, and is null when there are none. `busy` is true while they are on their way. */
export type Trades = { trades: Trade[] | null; more: (() => void) | null; busy: boolean };

type State = Pages & { busy: boolean };
const NOTHING: State = { trades: null, next: null, busy: false };
const PAGES = 4;
const OUR_CURSOR = /^\d{1,12}$/;

async function read(mint: string, next?: string | null): Promise<Pages> {
  let ours: Awaited<ReturnType<typeof ourTrades>> = null;
  if (!next || OUR_CURSOR.test(next)) {
    ours = await ourTrades(mint, next);
    if (ours && (ours.whole || ours.trades.length >= 60 || (next && OUR_CURSOR.test(next)))) {
      return { trades: ours.trades, next: ours.next };
    }
    if (next && OUR_CURSOR.test(next)) return { trades: [], next: null };
  }
  const fallback = readTrades(await page(`txs/${mint}${next ? `?${next}` : ""}`));
  if (!ours?.trades.length) return fallback;
  const byTx = new Map(ours.trades.map((trade) => [trade.tx, trade]));
  return {
    ...fallback,
    trades: fallback.trades.map((trade) => {
      const hit = byTx.get(trade.tx);
      if (!hit || (!hit.origin && !hit.masked)) return trade;
      return { ...trade, origin: hit.origin, masked: hit.masked, maskKind: hit.maskKind };
    }),
  };
}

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
  const ours = await ourTrader(mint, trader);
  if (ours && (ours.whole || ours.trades.length > 0)) return () => ours.trades;
  try {
    const came = readTrades(await page(`txs/${mint}?traderAddress=${trader}`));
    return () => came.trades;
  } catch {
    return () => [];
  }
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
