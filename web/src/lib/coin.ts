"use client";

import { useSyncExternalStore } from "react";
import type { BankCoin } from "./bank-types";

// One reader for the whole page: every three seconds until the coin is launched, every ten after.

/** The coin as the site shows it. `progress` is null until somebody answers who can see the curve; `cap` and `price` are 0
 *  until the first trade is counted. `change` is how its price moved in 24 hours, in percent, and null unless our node has
 *  seen all of them. */
export type Coin = Omit<BankCoin, "quote" | "progress"> & { progress: number | null; change: number | null };

/** Our coin before anybody has answered. Its address and its name stay as they are, what it is worth is asked for. */
export const KNOWN: Coin = { mint: "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump", name: "Blood Client", symbol: "BLOOD", image: null, price: 0, cap: 0, stage: "pool", progress: 1, change: null };

let coin: Coin | null = null;
const watchers = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
/** Counts the readers started, so that one that was called off cannot go on beside a new one. */
let turn = 0;

/** A coin that was launched stays, and so does what an earlier answer knew better. */
const merge = (before: Coin | null, next: Coin): Coin => ({
  ...next,
  image: next.image ?? before?.image ?? null,
  price: next.price || before?.price || 0,
  cap: next.cap || before?.cap || 0,
  progress: next.progress ?? before?.progress ?? null,
  change: next.change ?? null,
});

async function round(mine: number) {
  if (!document.hidden) {
    try {
      const answer = await fetch("/api/coin", { signal: AbortSignal.timeout(10_000) });
      const next = answer.ok ? ((await answer.json()) as { coin: Coin | null }).coin : null;
      if (next) {
        coin = merge(coin, next);
        for (const watcher of watchers) watcher();
      }
    } catch {
      // The next round asks again.
    }
  }
  if (mine === turn) timer = setTimeout(round, coin ? 10_000 : 3_000, mine);
}

function watch(watcher: () => void) {
  watchers.add(watcher);
  if (watchers.size === 1) void round(++turn);
  return () => {
    watchers.delete(watcher);
    if (watchers.size > 0) return;
    turn++;
    clearTimeout(timer);
  };
}

/** The coin, or null until it is launched. */
export const useCoin = () => useSyncExternalStore(watch, () => coin, () => null);

export const buyAt = (mint: string) => `https://pump.fun/coin/${mint}`;
