"use client";

import { page } from "./jupiter";
import { isAddress, readTraders } from "./market-read";
import { ourTraders } from "./ours";
import { polled } from "./polled";

/** What a wallet did with the coin. `bought`, `sold` and `gained` are dollars, `gain` is percent, `holds` is coins. */
export type Trader = {
  address: string;
  gained: number;
  gain: number | null;
  bought: number;
  sold: number;
  boughtCoins: number;
  soldCoins: number;
  buys: number;
  sells: number;
  holds: number;
  name: string | null;
  who: string | null;
  marks: string[];
};

const reader = polled<Trader[] | null>(30_000, null, async (mint) => {
  if (!isAddress(mint)) return () => [];
  const ours = await ourTraders(mint);
  if (ours) return () => ours;
  const traders = readTraders(await page(`top-pnl-per-asset?assetId=${mint}`));
  return () => traders;
});

/** The hundred wallets that made the most with a coin. Null until they are here. */
export const useTraders = (mint: string): Trader[] | null => reader.use(mint);
