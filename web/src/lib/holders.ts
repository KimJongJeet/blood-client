"use client";

import { useMemo } from "react";
import { page } from "./jupiter";
import { isAddress, readHolders } from "./market-read";
import { ourHolders } from "./ours";
import { polled } from "./polled";

/** A wallet that holds the coin. `share` is percent of the supply, `name` what is known about it: a pool, an exchange. */
export type Holder = {
  address: string;
  amount: number;
  share: number | null;
  name: string | null;
  /** What it is: a wallet, a pool, the launchpad's curve, an exchange, a lock, or a market maker. */
  kind?: "wallet" | "pool" | "curve" | "exchange" | "lock" | "maker";
  /** The name its owner goes by on X or pump.fun, when known. */
  who?: string | null;
  /** How many SOL are in it. */
  sol?: number | null;
  /** Tags for the holder: `sniper`, `insider`, `influencer`, `topPnl`. */
  marks?: string[];
  /** Dollars and percent that the wallet has made with the coin. */
  gained?: number | null;
  gain?: number | null;
};

const reader = polled<Holder[] | null>(15_000, null, async (mint) => {
  if (!isAddress(mint)) return () => [];
  const ours = await ourHolders(mint);
  if (ours) return () => ours;
  const holders = readHolders(await page(`holders/${mint}?includePnl=true`));
  return () => holders;
});

/** The largest ones first, a hundred at most. */
export function useHolders(mint: string, supply: number | null): Holder[] | null {
  const holders = reader.use(mint);
  return useMemo(() => holders?.map((one) => ({ ...one, share: supply ? Math.min((one.amount / supply) * 100, 100) : null })) ?? null, [holders, supply]);
}
