"use client";

import { OPEN } from "./launchpad";
import { polled } from "./polled";
import type { Rounds } from "./rounds-read";

const [EVERY_MS, LONGEST_MS] = [6_000, 300_000];

const coins = polled<Rounds | null>(
  EVERY_MS,
  null,
  async (mint) => {
    if (!mint) return (had) => had;
    const answer = await fetch(`/api/launchpad/rounds/${mint}`, { signal: AbortSignal.timeout(8_000) });
    const rounds = answer.ok ? ((await answer.json()) as Rounds | null) : null;
    // Most coins have none and never will: one of those is asked about less and less often.
    if (!rounds) throw new Error("nothing");
    return () => rounds;
  },
  LONGEST_MS,
);

/** The burns or the payments of a coin, null for one whose fees go to its creator or that is not ours. Ours come out on pump.fun, and none does
 *  before the launchpad is open: nobody asks for the others. */
export const useRounds = (mint: string, launchpad: string | null | undefined): Rounds | null => coins.use(OPEN && launchpad === "pump.fun" ? mint : "");
