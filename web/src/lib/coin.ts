"use client";

import type { BankCoin } from "./bank-types";
import { polled } from "./polled";
import { wire } from "./wire";

// One reader for the whole page: every three seconds until the coin is launched, every ten after.

/** The coin as the site shows it. `progress` is null until somebody answers who can see the curve; `cap` and `price` are 0
 *  until the first trade is counted. `change` is how its price moved in 24 hours, in percent, and null unless our node has
 *  seen all of them. */
export type Coin = Omit<BankCoin, "quote" | "progress"> & { progress: number | null; change: number | null };

/** Our coin before anybody has answered. Its address and its name stay as they are, what it is worth is asked for. */
export const KNOWN: Coin = { mint: "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump", name: "Blood Client", symbol: "BLOOD", image: null, price: 0, cap: 0, stage: "pool", progress: 1, change: null };

/** A coin that was launched stays, and so does what an earlier answer knew better. */
const merge = (before: Coin | null, next: Coin): Coin => ({
  ...next,
  image: next.image ?? before?.image ?? null,
  price: next.price || before?.price || 0,
  cap: next.cap || before?.cap || 0,
  progress: next.progress ?? before?.progress ?? null,
  change: next.change ?? null,
});

const reader = polled<Coin | null>((coin) => (coin ? 10_000 : 3_000), null, async (_, had) => {
  const answer = await wire("/api/coin", had ? 4_000 : undefined);
  if (!answer.ok) throw new Error(`/api/coin says ${answer.status}`);
  const { coin } = (await answer.json()) as { coin: Coin | null };
  return (now) => (coin ? merge(now, coin) : now);
}, 10_000);

/** The coin, or null until it is launched. */
export const useCoin = () => reader.use("ours");

export const buyAt = (mint: string) => `https://pump.fun/coin/${mint}`;
