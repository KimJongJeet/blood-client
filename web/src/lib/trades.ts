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
type OriginFields = Pick<Trade, "origin" | "masked" | "maskKind">;
const NOTHING: State = { trades: null, next: null, busy: false };
const PAGES = 4;
const OUR_CURSOR = /^\d{1,12}$/;

const hasOrigin = (trade: OriginFields): boolean => Boolean(trade.origin || trade.masked || trade.maskKind);

/** Indexes verified terminal attribution (`origin`/`masked`/`maskKind`) by tx signature, preferring earlier lists. */
function indexOrigins(...lists: (readonly Trade[] | null | undefined)[]): Map<string, OriginFields> {
  const byTx = new Map<string, OriginFields>();
  for (const list of lists) {
    if (!list?.length) continue;
    for (const trade of list) {
      if (!hasOrigin(trade) || byTx.has(trade.tx)) continue;
      byTx.set(trade.tx, {
        ...(trade.origin ? { origin: trade.origin } : {}),
        ...(trade.masked ? { masked: trade.masked } : {}),
        ...(trade.maskKind ? { maskKind: trade.maskKind } : {}),
      });
    }
  }
  return byTx;
}

/** Attaches known attribution onto `trades` by `tx`, returning the exact same array reference when nothing changes. */
function applyOrigins(trades: Trade[], byTx: ReadonlyMap<string, OriginFields>): Trade[] {
  if (!byTx.size || !trades.length) return trades;
  let changed = false;
  const next = trades.map((trade) => {
    const hit = byTx.get(trade.tx);
    if (!hit) return trade;
    if (hit.origin === trade.origin && hit.masked === trade.masked && hit.maskKind === trade.maskKind) return trade;
    changed = true;
    const { origin: _o, masked: _m, maskKind: _k, ...base } = trade;
    return {
      ...base,
      ...(hit.origin ? { origin: hit.origin } : {}),
      ...(hit.masked ? { masked: hit.masked } : {}),
      ...(hit.maskKind ? { maskKind: hit.maskKind } : {}),
    };
  });
  return changed ? next : trades;
}

const sameTradeList = (had: Trade[] | null, next: Trade[]): boolean =>
  had !== null &&
  had.length === next.length &&
  had.every(
    (trade, i) =>
      trade.id === next[i].id &&
      trade.tx === next[i].tx &&
      trade.origin === next[i].origin &&
      trade.masked === next[i].masked &&
      trade.maskKind === next[i].maskKind,
  );

async function read(mint: string, next?: string | null): Promise<Pages> {
  let ours: Awaited<ReturnType<typeof ourTrades>> = null;
  if (!next || OUR_CURSOR.test(next)) {
    ours = await ourTrades(mint, next);
    if (ours && (ours.whole || ours.trades.length >= 60 || (next && OUR_CURSOR.test(next)))) {
      return { trades: ours.trades, next: ours.next };
    }
    if (next && OUR_CURSOR.test(next)) return { trades: [], next: null };
  }
  let fallback: { trades: Trade[]; next: string | null };
  try {
    fallback = readTrades(await page(`txs/${mint}${next ? `?${next}` : ""}`));
  } catch (err) {
    if (ours?.trades.length) return { trades: ours.trades, next: ours.next };
    throw err;
  }
  if (!ours?.trades.length) return fallback;
  const trades = applyOrigins(fallback.trades, indexOrigins(ours.trades));
  return trades === fallback.trades ? fallback : { ...fallback, trades };
}

const reader = polled<State>(2_500, NOTHING, async (mint, had) => {
  let came = isAddress(mint) ? await read(mint) : { trades: [], next: null };
  for (let pages = 1; pages < PAGES && !meet(had, came) && came.next; pages++) came = extend(came, await read(mint, came.next));
  return (now) => {
    const joined = join(now, came);
    if (!joined.trades?.length) return joined === now ? now : { ...joined, busy: now.busy };
    // Preserve terminal attribution across both directions:
    // - Newly arrived Blood attribution (`came`) hydrates earlier unattributed rows (`now`) that share an `id`/`tx`.
    // - Prior Blood attribution (`now`) survives transient Jupiter fallback polls (`came`) even when ID spaces diverge.
    const trades = applyOrigins(joined.trades, indexOrigins(came.trades, now.trades));
    if (joined === now && trades === now.trades) return now;
    return { ...joined, trades, busy: now.busy };
  };
});

/** Pages that are asked for when somebody looks at one wallet only. */
const OWN_PAGES = 3;
const own = polled<Trade[] | null>(10_000, null, async (key) => {
  const [mint, trader] = key.split(" ");
  if (!isAddress(mint) || !isAddress(trader)) return () => null;
  const ours = await ourTrader(mint, trader);
  if (ours && (ours.whole || ours.trades.length > 0)) {
    return (had) => {
      const trades = applyOrigins(ours.trades, indexOrigins(ours.trades, had, reader.get(mint).trades));
      return sameTradeList(had, trades) ? had : trades;
    };
  }
  try {
    const came = readTrades(await page(`txs/${mint}?traderAddress=${trader}`));
    return (had) => {
      const trades = applyOrigins(came.trades, indexOrigins(had, reader.get(mint).trades));
      return sameTradeList(had, trades) ? had : trades;
    };
  } catch {
    return (had) => had ?? [];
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
  reader.set(mint, (had) => {
    if (!came || had.next !== next) return { ...had, busy: false };
    const extended = extend(had, came);
    const trades = extended.trades ? applyOrigins(extended.trades, indexOrigins(came.trades, had.trades)) : extended.trades;
    return { ...extended, trades, busy: false };
  });
}

/** The coin's trades, asked for every few seconds while somebody looks. A thousand are kept. */
export function useTrades(mint: string): Trades {
  const { trades, next, busy } = reader.use(mint);
  const more = useCallback(() => void older(mint), [mint]);
  return { trades, more: next ? more : null, busy };
}
