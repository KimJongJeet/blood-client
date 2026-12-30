"use client";

import { useMemo } from "react";
import type { Market } from "../market";
import type { Pools } from "../more-read";
import { polled } from "../polled";
import type { Token } from "../token";
import { mayHave, type Unread, withUnread } from "./merge";

/** Prices are asked for as often as those of the engine, and whether a coin has such pools now and then. */
const [EVERY, AGAIN, LONGEST] = [4_000, 120_000, 20_000];

type State = { unread: Unread | null | undefined; at: number };
const found = polled<State>(EVERY, { unread: undefined, at: 0 }, async (mint, had) => {
  if (!mint || (had.unread === null && Date.now() - had.at < AGAIN)) return (now) => now;
  const answer = await fetch(`/api/unread/${mint}`, { signal: AbortSignal.timeout(8_000) }).catch(() => null);
  if (answer?.ok) {
    const unread: Unread | null = await answer.json();
    return () => ({ unread, at: Date.now() });
  }
  // If nobody can tell, the engine's own numbers have to do.
  if (had.unread === undefined) return () => ({ unread: null, at: 0 });
  throw new Error(`/api/unread/${mint} says ${answer?.status ?? "nothing"}`);
}, LONGEST);

/** The market of a coin and its pools, with those that the engine does not read. */
export function useWithUnread(mint: string, market: Market | null, pools: Pools | null, token: Token | null | undefined) {
  const asked = mayHave(market, pools);
  const { unread } = found.use(asked ? mint : "");
  return useMemo(() => withUnread(market, pools, token, asked ? unread : null), [market, pools, token, asked, unread]);
}
