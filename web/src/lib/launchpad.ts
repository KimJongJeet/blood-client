"use client";

import { useMemo, useSyncExternalStore } from "react";
import { useCoin } from "./coin";
import { type Pair, PAIRS } from "./launchpad-form";
import { OWN, type PadPage } from "./launchpad-read";
import { loadPairs } from "./pad/pairs";
import { polled } from "./polled";

/** The one switch of the launchpad: with `true` the Launch button opens the form. */
export const OPEN = false;

const never = () => () => {};
/** At home `/launchpad?open` shows how it looks when it is open. */
const looked = () => OPEN || (process.env.NODE_ENV === "development" && new URLSearchParams(location.search).has("open"));
export const useOpen = () => useSyncExternalStore(never, looked, () => OPEN);

const page = polled<PadPage | null>(4_000, null, async () => {
  const answer = await fetch("/api/launchpad", { signal: AbortSignal.timeout(10_000) });
  if (!answer.ok) throw new Error(`${answer.status}`);
  const next = (await answer.json()) as PadPage;
  return () => next;
}, 4_000);

const pairs = polled<Pair[]>(60_000, PAIRS, async () => {
  const list = await loadPairs();
  return () => (list.length ? list : PAIRS);
});
/** What a coin can be paired with without looking for it: ours, SOL, dollars, and all that stands on pump.fun's list. */
export const usePairs = (): Pair[] => pairs.use("");

/** Every coin of the launchpad, null until the first answer. Ours is known to the menu as well, whoever hears of it first. */
export function useLaunchpad(): PadPage | null {
  const said = page.use("");
  const coin = useCoin();
  return useMemo(() => {
    if (said?.ours || !coin) return said;
    const { mint, name, symbol, cap, stage, progress } = coin;
    return { ours: { mint, pair: OWN.pair, fees: OWN.fees, name, symbol, cap: cap || null, change: null, volume: 0, curve: (progress ?? 0) * 100, bonded: stage === "pool", made: null }, coins: said?.coins ?? [] };
  }, [said, coin]);
}
