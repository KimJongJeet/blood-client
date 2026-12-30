"use client";

import { isAddress } from "./market-read";
import { ourTraders } from "./ours";
import { polled } from "./polled";

/** What a wallet did with the coin. `bought`, `sold` and `gained` are dollars, `gain` is percent, `holds` is coins. Both
 *  gains are null while nobody knows what it holds is worth. */
export type Trader = {
  address: string;
  gained: number | null;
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
  return (had) => ours ?? had;
});

/** The hundred wallets that made the most with a coin. Null until they are here, and as long as nobody knows them. */
export const useTraders = (mint: string): Trader[] | null => reader.use(mint);
