"use client";

import type { Holder } from "./holders";
import type { Pools } from "./more-read";
import { type OurCoins, type OurTrades, readAboutCoin, readCoins, readOurHolders, readOurPools, readOurTraders, readOurTrades } from "./ours-read";
import type { Trader } from "./traders";

// Client-side access to our own Blood node's `/api/market/*` endpoints. Null is what a page says that knows nothing of a coin.
// If nobody answers it throws: whoever has asked keeps what he had, because that nobody can tell is not that there is nothing.

/** A node that cannot answer is left alone for a moment. */
let quietUntil = 0;

async function askOurs(path: string): Promise<unknown | null> {
  if (Date.now() < quietUntil) throw new Error("Our node does not answer right now");
  const response = await fetch(`/api/market/${path}`, { signal: AbortSignal.timeout(6_000) });
  if (response.status === 404) return null;
  if (response.status === 503) quietUntil = Date.now() + 10_000;
  if (!response.ok) throw new Error(`/api/market/${path} says ${response.status}`);
  return response.json();
}

/** Rows of coins. A coin that our node does not know is not among them, so there is nothing to tell apart: null if nobody answers. */
const askCoins = (path: string): Promise<OurCoins | null> => askOurs(path).then(readCoins, () => null);

/** Maximum mints per `/api/market/of/` request so URLs stay well under the Blood node's 4 KB HTTP request buffer. */
const OF_CHUNK = 32;

export async function ourCoins(path: string): Promise<OurCoins | null> {
  if (path.startsWith("of/")) {
    const mints = path.slice(3).split(",").filter(Boolean);
    if (mints.length > OF_CHUNK) {
      const batches: string[][] = [];
      for (let i = 0; i < mints.length; i += OF_CHUNK) batches.push(mints.slice(i, i + OF_CHUNK));
      const parts = await Promise.all(batches.map((chunk) => askCoins(`of/${chunk.join(",")}`)));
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
  return askCoins(path);
}

/** The newest hundred, those before one of them, or only the last few. */
export async function ourTrades(mint: string, which?: string | null): Promise<OurTrades | null> {
  const path = which && /^(\d{1,12}|last)$/.test(which) ? `trades/${mint}/${which}` : `trades/${mint}`;
  const raw = await askOurs(path);
  return raw ? readOurTrades(raw) : null;
}

export async function ourTrader(mint: string, wallet: string): Promise<OurTrades | null> {
  const raw = await askOurs(`trader/${mint}/${wallet}`);
  return raw ? readOurTrades(raw) : null;
}

/** Null as well if our node knows some of them only. */
export async function ourHolders(mint: string): Promise<Holder[] | null> {
  const raw = await askOurs(`holders/${mint}`);
  return raw ? readOurHolders(raw) : null;
}

/** Null as well if our node has not seen everything that they did. */
export async function ourTraders(mint: string): Promise<Trader[] | null> {
  const raw = await askOurs(`traders/${mint}`);
  return raw ? readOurTraders(raw) : null;
}

export async function ourAbout(mint: string): Promise<{ name: string; symbol: string; uri: string } | null> {
  const raw = await askOurs(`about/${mint}`);
  return raw ? readAboutCoin(raw) : null;
}

export async function ourPools(mint: string): Promise<Pools | null> {
  const raw = await askOurs(`pools/${mint}`);
  return raw ? readOurPools(raw) : null;
}
