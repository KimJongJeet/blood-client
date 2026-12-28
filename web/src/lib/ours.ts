"use client";

import type { Candle, Cut } from "./candles";
import { lasts } from "./candles";
import type { Holder } from "./holders";
import type { Pools } from "./more-read";
import { type OurCoins, type OurTrades, readAboutCoin, readCoins, readOurCandles, readOurHolders, readOurPools, readOurTraders, readOurTrades } from "./ours-read";
import type { Trader } from "./traders";

// Client-side access to our own Blood node's `/api/market/*` endpoints.
// Backs off briefly if the price engine is restarting (503) so the UI falls back cleanly.

let quietUntil = 0;

async function askOurs(path: string, signal?: AbortSignal): Promise<unknown | null> {
  if (Date.now() < quietUntil) return null;
  try {
    const limit = AbortSignal.timeout(6_000);
    const merged = signal ? (AbortSignal.any?.([signal, limit]) ?? signal) : limit;
    const response = await fetch(`/api/market/${path}`, { signal: merged });
    if (response.status === 503) {
      quietUntil = Date.now() + 10_000;
      return null;
    }
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

/** Maximum mints per `/api/market/of/` request so URLs stay well under the Blood node's 4 KB HTTP request buffer. */
const OF_CHUNK = 32;

export async function ourCoins(path: string): Promise<OurCoins | null> {
  if (path.startsWith("of/")) {
    const mints = path.slice(3).split(",").filter(Boolean);
    if (mints.length > OF_CHUNK) {
      const batches: string[][] = [];
      for (let i = 0; i < mints.length; i += OF_CHUNK) batches.push(mints.slice(i, i + OF_CHUNK));
      const parts = await Promise.all(
        batches.map(async (chunk) => {
          const raw = await askOurs(`of/${chunk.join(",")}`);
          return raw ? readCoins(raw) : null;
        }),
      );
      const ok = parts.filter((part): part is OurCoins => part !== null);
      if (!ok.length) return null;
      return {
        at: Math.max(...ok.map((p) => p.at)),
        since: Math.min(...ok.map((p) => p.since)),
        sol: ok.find((p) => p.sol !== null)?.sol ?? null,
        coins: ok.flatMap((p) => p.coins),
      };
    }
  }
  const raw = await askOurs(path);
  return raw ? readCoins(raw) : null;
}

export async function ourTrades(mint: string, before?: string | null): Promise<OurTrades | null> {
  const path = before && /^\d{1,12}$/.test(before) ? `trades/${mint}/${before}` : `trades/${mint}`;
  const raw = await askOurs(path);
  return raw ? readOurTrades(raw) : null;
}

export async function ourTrader(mint: string, wallet: string): Promise<OurTrades | null> {
  const raw = await askOurs(`trader/${mint}/${wallet}`);
  return raw ? readOurTrades(raw) : null;
}

export async function ourHolders(mint: string): Promise<Holder[] | null> {
  const raw = await askOurs(`holders/${mint}`);
  return raw ? readOurHolders(raw) : null;
}

export async function ourTraders(mint: string): Promise<Trader[] | null> {
  const raw = await askOurs(`traders/${mint}`);
  return raw ? readOurTraders(raw) : null;
}

export async function ourCandles(cut: Cut, count: number, before: number | null, signal: AbortSignal): Promise<{ whole: boolean; candles: Candle[] } | null> {
  const wide = lasts(cut.step);
  const clamped = Math.min(Math.max(Math.round(count), 1), 1000);
  const path = before === null ? `candles/${cut.mint}/${wide}/${clamped}` : `candles/${cut.mint}/${wide}/${clamped}/${Math.floor(before)}`;
  const raw = await askOurs(path, signal);
  return raw ? readOurCandles(raw, cut) : null;
}

export async function ourAbout(mint: string): Promise<{ name: string; symbol: string; uri: string } | null> {
  const raw = await askOurs(`about/${mint}`);
  return raw ? readAboutCoin(raw) : null;
}

export async function ourPools(mint: string): Promise<Pools | null> {
  const raw = await askOurs(`pools/${mint}`);
  return raw ? readOurPools(raw) : null;
}
