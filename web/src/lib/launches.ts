"use client";

import { useEffect, useState } from "react";
import { idle, type Launch, type LaunchPage } from "./launch";

// New coins on pump.fun, as our node read them out of the blocks (`node/coins.blood`). `/api/coins` thins its page out.

/** `coins` are all that the page has heard of, newest first, and `came` the ones that are here since it was opened. */
export type Launches = Pick<LaunchPage, "at" | "minute" | "late"> & { got: number; coins: Launch[]; came: Set<string> };

const EVERY = 2_000;
const KEPT = 600;

function join(had: Launches | null, page: LaunchPage): Launches {
  // What is as new as the page's own list and not on it was in a block that the network went on without.
  const from = page.newest.at(-1)?.[0] ?? Infinity;
  const told = new Set([...page.newest, ...page.busiest].map(([, , , mint]) => mint));
  // What fell off the page is not among the busy ones any more.
  const quiet = had?.coins.filter(([slot, , , mint]) => slot < from && !told.has(mint)).map((coin) => idle(coin, had.at, page.at)) ?? [];
  const older = [...page.busiest, ...quiet].sort((a, b) => b[0] - a[0]);
  const known = new Set(had?.coins.map(([, , , mint]) => mint));
  const came = new Set(had ? [...had.came, ...page.newest.map(([, , , mint]) => mint).filter((mint) => !known.has(mint))] : []);
  return { at: page.at, minute: page.minute, late: page.late, got: performance.now(), coins: [...page.newest, ...older].slice(0, KEPT), came };
}

/** Asks for the coins as long as the page is looked at. */
export function useLaunches(): Launches | null {
  const [launches, setLaunches] = useState<Launches | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let gone = false;
    const round = async () => {
      if (!document.hidden) {
        try {
          const answer = await fetch("/api/coins", { signal: AbortSignal.timeout(8_000) });
          const page = answer.ok ? ((await answer.json()) as LaunchPage) : null;
          if (page && !gone) setLaunches((had) => join(had, page));
        } catch {
          // The next round asks again.
        }
      }
      if (!gone) timer = setTimeout(round, EVERY);
    };
    void round();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, []);
  return launches;
}
