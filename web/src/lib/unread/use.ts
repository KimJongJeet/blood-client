"use client";

import { useMemo } from "react";
import type { Market } from "../market";
import type { Pools } from "../more-read";
import { polled } from "../polled";
import type { Token } from "../token";
import { mayHave, type Unread, withUnread } from "./merge";

/** Prices are asked for as often as those of the engine, and whether a coin has such pools now and then. */
const [EVERY, AGAIN, LONGEST] = [4_000, 120_000, 20_000];
/** So long the page waits for the first answer, and so old an answer may be. If nobody can tell for longer, the engine's own numbers have to do. */
const [PATIENCE, OLD] = [8_000, 60_000];

/** `at` is when somebody has said it, or when it was asked for first. */
type State = { unread: Unread | null | undefined; at: number };
const found = polled<State>(EVERY, { unread: undefined, at: 0 }, async (mint, had) => {
  if (!mint || (had.unread === null && Date.now() - had.at < AGAIN)) return (now) => now;
  const at = had.at || Date.now();
  const answer = await fetch(`/api/unread/${mint}`, { signal: AbortSignal.timeout(PATIENCE) }).catch(() => null);
  if (answer?.ok) {
    const unread: Unread | null = await answer.json();
    return () => ({ unread, at: Date.now() });
  }
  if (had.unread !== null && Date.now() - at >= (had.unread ? OLD : PATIENCE)) return () => ({ unread: null, at: 0 });
  if (had.unread === undefined) return () => ({ unread: undefined, at });
  throw new Error(`/api/unread/${mint} says ${answer?.status ?? "nothing"}`);
}, LONGEST);

/** The market of a coin and its pools, with those that the engine does not read. */
export function useWithUnread(mint: string, market: Market | null, pools: Pools | null, token: Token | null | undefined) {
  const asked = mayHave(market, pools);
  const { unread } = found.use(asked ? mint : "");
  return useMemo(() => withUnread(market, pools, token, asked === false ? null : unread), [market, pools, token, asked, unread]);
}
