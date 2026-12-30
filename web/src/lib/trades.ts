"use client";

import { useCallback } from "react";
import { extend, join, meet, type Pages } from "./market-plan";
import { isAddress } from "./market-read";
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
/** Trades go on while our node restarts, so nobody waits longer than this for the next look. */
const LONGEST = 10_000;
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

async function read(mint: string, next?: string | null, again = false): Promise<Pages> {
  if (next && !OUR_CURSOR.test(next)) return { trades: [], next: null };
  const ours = await ourTrades(mint, next, again);
  if (!ours) return { trades: [], next: null };
  return { trades: ours.trades, next: ours.next };
}

/** The newest page. Whoever has one gets those that came after its last trade, down to that one. */
export async function newest(mint: string, had: Pages): Promise<Pages> {
  if (!had.trades?.length) return read(mint, null, had.trades !== null);
  const trades = (await ourTrades(mint, `after/${had.trades[0].id}`, true))?.trades ?? [];
  return { trades, next: trades.at(-1)?.id ?? null };
}

/** So often a coin is asked for that somebody has traded in the last minute, and so often any other. Everybody who looks at it asks for what
 *  came after the same trade, so that the CDN has one answer for all of them. */
const [BUSY_MS, QUIET_MS] = [1_500, 3_000];
const paceOf = ({ trades }: State) => (!trades || Date.now() - (trades[0]?.at ?? 0) < 60_000 ? BUSY_MS : QUIET_MS);

const reader = polled<State>(paceOf, NOTHING, async (mint, had) => {
  let came = isAddress(mint) ? await newest(mint, had) : { trades: [], next: null };
  for (let pages = 1; pages < PAGES && !meet(had, came) && came.next; pages++) came = extend(came, await read(mint, came.next));
  return (now) => {
    const joined = join(now, came);
    if (!joined.trades?.length) return joined === now ? now : { ...joined, busy: now.busy };
    // Preserve terminal attribution across both directions between freshly polled and cached rows.
    const trades = applyOrigins(joined.trades, indexOrigins(came.trades, now.trades));
    if (joined === now && trades === now.trades) return now;
    return { ...joined, trades, busy: now.busy };
  };
}, LONGEST);

const own = polled<Trade[] | null>(10_000, null, async (key, had) => {
  const [mint, trader] = key.split(" ");
  if (!isAddress(mint) || !isAddress(trader)) return () => null;
  const ours = await ourTrader(mint, trader, had !== null);
  if (!ours) return (now) => now ?? [];
  return (now) => {
    const trades = applyOrigins(ours.trades, indexOrigins(ours.trades, now, reader.get(mint).trades));
    return sameTradeList(now, trades) ? now : trades;
  };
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

/** The coin's trades, for as long as somebody looks. A thousand are kept. */
export function useTrades(mint: string): Trades {
  const { trades, next, busy } = reader.use(mint);
  const more = useCallback(() => void older(mint), [mint]);
  return { trades, more: next ? more : null, busy };
}
