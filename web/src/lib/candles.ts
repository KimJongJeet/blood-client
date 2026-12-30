import { type OurTrades, readOurTrades } from "./ours-read.ts";

// A coin's candles: served strictly by our own Blood SVM engine (`/api/candles/[mint]` -> `/api/market/candles`).

/** How long a candle can last in seconds. */
const CUTS = {
  "1s": { seconds: 1 },
  "15s": { seconds: 15 },
  "1m": { seconds: 60 },
  "5m": { seconds: 300 },
  "15m": { seconds: 900 },
  "1h": { seconds: 3600 },
  "4h": { seconds: 14400 },
  "1d": { seconds: 86400 },
};

export type Step = keyof typeof CUTS;
export const STEPS = Object.keys(CUTS) as Step[];
export const lasts = (step: Step) => CUTS[step].seconds;

/** What a chart shows: candles of this length, of the market cap or the price, in dollars or SOL. */
export type Cut = { mint: string; step: Step; what: "cap" | "price"; unit: "usd" | "sol" };
/** `time` is the second it begins in. A stretch without a trade has no candle. */
export type Candle = { time: number; open: number; high: number; low: number; close: number; volume: number };
/** Supplemental coin context kept for chart callers. */
export type Spare = { pool: string | null; supply: number | null; sol: number | null };

const OURS_TIMEOUT_MS = 6_000;

/** Older iPhones cannot join two signals. They do without the time limit. */
const within = (signal: AbortSignal, ms = 9_000) => ({ signal: AbortSignal.any?.([signal, AbortSignal.timeout(ms)]) ?? signal });
const good = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

/** Lazy import for `"use client"` Blood helpers so pure candle utilities stay safe in server routes and Node tests. */
async function loadOurs(): Promise<typeof import("./ours") | null> {
  try {
    return await import("./ours");
  } catch {
    return null;
  }
}

function normalizeCandle(raw: unknown): Candle | null {
  const { time, open, high, low, close, volume } = Array.isArray(raw)
    ? { time: raw[0], open: raw[1], high: raw[2], low: raw[3], close: raw[4], volume: raw[5] }
    : ((raw as Record<string, unknown> | null) ?? {});
  if (!good(time) || !good(open) || !good(close)) return null;
  const reached = [open, close, high, low].filter(good);
  return {
    time,
    open,
    high: Math.max(...reached),
    low: Math.min(...reached),
    close,
    volume: good(volume) ? volume : 0,
  };
}

/** Candles a chart can draw: in order, none twice, and never a high below the open, as some of them come. */
export function clean(raw: unknown): Candle[] {
  const known = new Map<number, Candle>();
  for (const one of Array.isArray(raw) ? raw : []) {
    const normalized = normalizeCandle(one);
    if (normalized) known.set(normalized.time, normalized);
  }
  return [...known.values()].sort((a, b) => a.time - b.time);
}

/**
 * Pure merge of `older` historical Blood candles with `newer` Blood SVM live candles.
 * Sorts strictly ascending by `time`, deduplicates by `time` with `newer` winning on overlap,
 * and enforces valid OHLC invariants without mutating either input array.
 */
export function mergeCandleSeries(older: readonly Candle[], newer: readonly Candle[]): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const one of older) {
    const normalized = normalizeCandle(one);
    if (normalized) byTime.set(normalized.time, normalized);
  }
  for (const one of newer) {
    const normalized = normalizeCandle(one);
    if (normalized) byTime.set(normalized.time, normalized);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

/** Candles computed directly by our Blood SVM engine via `/api/candles/[mint]`, with seamless fallback to `/api/market/candles`. */
export async function fromOurs(cut: Cut, count: number, before: number | null, signal: AbortSignal): Promise<{ whole: boolean; candles: Candle[] } | null> {
  if (signal.aborted) return null;
  const clamped = Math.min(Math.max(Math.round(count), 1), 1000);
  const params = new URLSearchParams({
    step: cut.step,
    count: String(clamped),
    what: cut.what,
    unit: cut.unit,
  });
  let beforeSec: number | null = null;
  if (before !== null) {
    beforeSec = Math.floor(before);
    if (!Number.isFinite(beforeSec) || beforeSec <= 0) return null;
    params.set("before", String(beforeSec));
  }

  try {
    const response = await fetch(`/api/candles/${encodeURIComponent(cut.mint)}?${params.toString()}`, within(signal, OURS_TIMEOUT_MS));
    if (response.ok) {
      const body = (await response.json()) as { whole?: unknown; candles?: unknown } | null;
      if (body && Array.isArray(body.candles)) {
        return { whole: body.whole === true, candles: clean(body.candles) };
      }
    } else if (response.status === 404 || response.status === 400) {
      return null;
    }
  } catch {
    if (signal.aborted) return null;
  }

  if (signal.aborted) return null;
  const oursModule = await loadOurs();
  if (!oursModule) return null;
  const res = await oursModule.ourCandles(cut, clamped, beforeSec, signal);
  return res ? { whole: res.whole, candles: clean(res.candles) } : null;
}

/** Where the last candle stands that began at `time` or before, or -1. */
export function indexAt(candles: Candle[], time: number): number {
  let [low, high] = [0, candles.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (candles[middle].time <= time) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/** How many neighbours on each side a candle is measured against. */
const NEAR = 10;

/** The lowest and highest value that a chart of the candles `from` to `to` makes room for. A wick that is `wild` times higher
 *  than all bodies around it gets none, or it would press them flat: it leaves through the top. */
export function bounds(candles: Candle[], from: number, to: number, wild: number): { low: number; high: number } | null {
  const seen = candles.slice(Math.max(Math.floor(from), 0), Math.max(Math.ceil(to) + 1, 0));
  if (!seen.length) return null;
  const [tops, feet] = [seen.map((c) => Math.max(c.open, c.close)), seen.map((c) => Math.min(c.open, c.close))];
  let [low, high] = [Infinity, 0];
  seen.forEach((candle, i) => {
    let [top, foot] = [tops[i], feet[i]];
    if (seen.length > 4) {
      // The three highest bodies around it: a wrong price at the end of a candle is the start of the next one, too.
      let [first, second, third] = [0, 0, 0];
      let deepest = Infinity;
      for (let j = Math.max(i - NEAR, 0); j <= Math.min(i + NEAR, seen.length - 1); j++) {
        if (j === i) continue;
        if (tops[j] > first) [first, second, third] = [tops[j], first, second];
        else if (tops[j] > second) [second, third] = [tops[j], second];
        else if (tops[j] > third) third = tops[j];
        deepest = Math.min(deepest, feet[j]);
      }
      if (i > 2 && i < seen.length - 3 && top > third * wild * 12) return;
      if (candle.high <= Math.max(top, first) * wild) top = candle.high;
      if (candle.low >= Math.min(foot, deepest) / wild) foot = candle.low;
    } else [top, foot] = [candle.high, candle.low];
    [low, high] = [Math.min(low, foot), Math.max(high, top)];
  });
  if (!high) return null;
  // A single price has no height of its own.
  return high / low < 1 + 1e-6 ? { low: low * 0.96, high: high * 1.04 } : { low, high };
}

/** A trade of the coin's creator, in milliseconds and dollars. */
export type Own = { id: string; at: number; buy: boolean; usd: number };

async function readOwnTrader(mint: string, maker: string): Promise<OurTrades | null> {
  const oursModule = await loadOurs();
  if (oursModule) return oursModule.ourTrader(mint, maker);
  try {
    const response = await fetch(`/api/market/trader/${encodeURIComponent(mint)}/${encodeURIComponent(maker)}`, {
      signal: AbortSignal.timeout(OURS_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    return readOurTrades(await response.json());
  } catch {
    return null;
  }
}

/** What the creator bought and sold of it, strictly from our own Blood SVM node. */
export async function ownTrades(mint: string, maker: string, known: Own[]): Promise<Own[]> {
  const all = new Map(known.map((one) => [one.id, one]));
  const ours = await readOwnTrader(mint, maker);
  if (ours && ours.trades.length > 0) {
    for (const { id, at, buy, usd, trader } of ours.trades) {
      if (trader === maker) all.set(id, { id, at, buy, usd });
    }
  }
  return all.size === known.length ? known : [...all.values()];
}
