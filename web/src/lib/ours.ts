"use client";

import type { Holder } from "./holders";
import type { Market } from "./market";
import { record } from "./market-read";
import type { Pools } from "./more-read";
import { type OurCoins, type OurTrades, readAboutCoin, readCoins, readOurHolders, readOurPools, readOurTraders, readOurTrades } from "./ours-read";
import type { Trader } from "./traders";
import { wire } from "./wire";

// Client-side access to our own Blood node's `/api/market/*` endpoints. Null is what a page says that knows nothing of a coin.
// If nobody answers it throws: whoever has asked keeps what he had, because that nobody can tell is not that there is nothing.

/** A node that cannot answer is left alone for a moment. */
let quietUntil = 0;

/** Whoever asks for rows again can wait so long for others to go along with. */
const AGAIN_MS = 1_500;

async function askOurs(path: string, patience?: number): Promise<unknown | null> {
  if (Date.now() < quietUntil) throw new Error("Our node does not answer right now");
  const response = await wire(`/api/market/${path}`, patience);
  if (response.status === 404) return null;
  if (response.status === 503) quietUntil = Date.now() + 10_000;
  if (!response.ok) throw new Error(`/api/market/${path} says ${response.status}`);
  return response.json();
}

/** An address that a stranger wrote down, if a browser opens it as a page. */
function page(v: unknown): string | null {
  if (typeof v !== "string" || v.length > 600) return null;
  try {
    const url = new URL(v.trim());
    return /^https?:$/.test(url.protocol) && url.hostname.includes(".") && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** Where the maker of a coin can be found, or null if nothing is said about it. */
export function readLinks(v: unknown): Market["links"] | null {
  const { site, x, telegram, discord } = record(v);
  const links = { site: page(site), x: page(x), telegram: page(telegram), discord: page(discord) };
  return Object.values(links).some(Boolean) ? links : null;
}

/** Rows of coins, with the links that our server puts beside them. */
export function readPage(answer: unknown): OurCoins | null {
  const said = readCoins(answer);
  const links = record(record(answer).links);
  return said && { ...said, coins: said.coins.map((one) => ({ ...one, market: { ...one.market, links: readLinks(links[one.market.mint]) ?? one.market.links } })) };
}

/** Rows of coins. A coin that our node does not know is not among them, so there is nothing to tell apart: null if nobody answers. */
const askCoins = (path: string, patience?: number): Promise<OurCoins | null> => askOurs(path, patience).then(readPage, () => null);

/** Maximum mints per `/api/market/of/` request so URLs stay well under the Blood node's 4 KB HTTP request buffer. */
export const OF_CHUNK = 32;

export async function ourCoins(path: string, again = false): Promise<OurCoins | null> {
  const patience = again ? AGAIN_MS : undefined;
  if (path.startsWith("of/")) {
    const mints = path.slice(3).split(",").filter(Boolean);
    if (mints.length > OF_CHUNK) {
      const batches: string[][] = [];
      for (let i = 0; i < mints.length; i += OF_CHUNK) batches.push(mints.slice(i, i + OF_CHUNK));
      const parts = await Promise.all(batches.map((chunk) => askCoins(`of/${chunk.join(",")}`, patience)));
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
  return askCoins(path, patience);
}

/** The newest hundred, those before one of them, or only those after one. */
export async function ourTrades(mint: string, which?: string | null, again = false): Promise<OurTrades | null> {
  const path = which && /^(after\/)?\d{1,12}$/.test(which) ? `trades/${mint}/${which}` : `trades/${mint}`;
  const raw = await askOurs(path, again ? 0 : undefined);
  return raw ? readOurTrades(raw) : null;
}

export async function ourTrader(mint: string, wallet: string, again = false): Promise<OurTrades | null> {
  const raw = await askOurs(`trader/${mint}/${wallet}`, again ? AGAIN_MS : undefined);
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
