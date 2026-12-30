"use client";

import { joinLaunches, type LaunchPage, type Launches } from "./launch";
import { polled } from "./polled";

// New coins: those of pump.fun as our node read them out of the blocks (`node/coins.blood`), and those of the other launchpads
// as our price engine follows them (`svm/launchpads.blood`). `/api/coins` puts them together and thins the page out.

/** Every second the newest coins, and every other time all of them. Everybody gets the same answers, out of the CDN. */
const [EVERY, ALL_EVERY] = [1_000, 1_500];
/** So long the page waits at most while nobody answers. */
const LONGEST = 10_000;
let askedAll = -Infinity;

/** The next answer, and what it makes of the coins that are there. */
export async function nextLaunches(had: Launches | null): Promise<(now: Launches | null) => Launches> {
  const start = performance.now();
  const all = !had || start - askedAll > ALL_EVERY;
  const answer = await fetch(all ? "/api/coins" : "/api/coins?newest", { signal: AbortSignal.timeout(8_000) });
  if (!answer.ok) throw new Error(`/api/coins says ${answer.status}`);
  const page = (await answer.json()) as LaunchPage;
  if (all) askedAll = start;
  return (now) => joinLaunches(now, page, all, performance.now());
}

const reader = polled<Launches | null>(EVERY, null, (_, had) => nextLaunches(had), LONGEST);

/** The coins, for as long as somebody looks at them. */
export const useLaunches = (): Launches | null => reader.use("coins");
