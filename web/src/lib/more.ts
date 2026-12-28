"use client";

import { page } from "./jupiter";
import { isAddress, picture, record } from "./market-read";
import { type Checked, type Maker, type Pools, readChecked, readMaker, readPools } from "./more-read";
import { polled } from "./polled";

// Everything about a coin that its market does not tell. The visitor's browser asks for it, as long as somebody looks.

const POOLS = "https://api.geckoterminal.com/api/v2/networks/solana/tokens";
const CHECKS = "https://api.rugcheck.xyz/v1/tokens";

async function ask(url: string): Promise<unknown> {
  const answer = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!answer.ok) throw new Error(`${url} says ${answer.status}`);
  return answer.json();
}

/** Something about one address that is asked for again now and then. Null until it is here. */
function about<T>(every: number, read: (address: string) => Promise<T>) {
  const reader = polled<T | null>(every, null, async (address) => {
    const came = isAddress(address) ? await read(address) : null;
    return () => came;
  });
  return (address: string | null): T | null => reader.use(address ?? "");
}

export const usePoolsOf = about<Pools>(45_000, async (mint) => readPools(mint, await ask(`${POOLS}/${mint}/pools?page=1&include=base_token,quote_token,dex`)));
export const useChecked = about<Checked>(120_000, async (mint) => readChecked(await ask(`${CHECKS}/${mint}/report/summary`)));
/** What else a wallet has launched. */
export const useMaker = about<Maker>(60_000, async (wallet) => readMaker(await page(`dev/stats/${wallet}`)));
/** The banner a coin was given at pump.fun, if it has one there. */
export const useBanner = about<string | null>(300_000, async (mint) => picture(await ask(`/api/banner/${mint}`)));
export const useAbout = about<string | null>(600_000, async (mint) => {
  const answer = await fetch(`/api/about/${mint}`, { signal: AbortSignal.timeout(10_000) });
  if (answer.status === 404) return null;
  if (!answer.ok) throw new Error(`/api/about/${mint} says ${answer.status}`);
  const raw = record(await answer.json());
  return typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : null;
});

/** The page with the whole check, for people. */
export const reportOn = (mint: string) => `https://rugcheck.xyz/tokens/${mint}`;
