"use client";

import { useEffect, useState } from "react";

// The transactions that name a coin, as our node read them out of the blocks (`node/coins.blood`). It cannot tell yet
// which of them went through.

/** A transaction that names the coin, as our own node read it out of a block. Milliseconds. `kind` is what it asks pump.fun
 *  for, and `other` when it does not ask pump.fun itself. */
export type Entry = { signature: string; slot: number; at: number; signer: string; kind: "buy" | "sell" | "create" | "other" };
/** What the node knows about a coin besides its list. `late` is how many milliseconds after its block was made it had read it.
 *  `entries` are the last sixty, newest first. `clock` is what has to be added to `performance.now()` to get the node's time. */
export type Tape = { slot: number; made: number; late: number; maker: string; named: number; signers: number; entries: Entry[]; clock: number };
/** What `/api/coins/<mint>` hands out: `at` is the node's time when it wrote the page. */
export type TapePage = Omit<Tape, "clock"> & { at: number };

const EVERY = 2_000;
/** A coin that the node does not know may be a second old. After that many tries it is asked for less often. */
const TRIES = 5;
const SELDOM = 10_000;

/** Undefined until the node has answered, and null when it does not follow the coin. */
export function useNodeTape(mint: string): Tape | null | undefined {
  const [tape, setTape] = useState<Tape | null>();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let gone = false;
    let unknown = 0;
    const round = async () => {
      if (!document.hidden) {
        try {
          const answer = await fetch(`/api/coins/${mint}`, { signal: AbortSignal.timeout(8_000) });
          if (answer.ok) {
            const page = (await answer.json()) as TapePage | null;
            if (gone) return;
            unknown = page ? 0 : unknown + 1;
            // A page may have waited on its way, and none comes from the future: the highest clock is the best.
            setTape((had) => page && { ...page, clock: Math.max(page.at - performance.now(), had?.clock ?? -Infinity) });
          }
        } catch {
          // The next round asks again.
        }
      }
      if (!gone) timer = setTimeout(round, unknown > TRIES ? SELDOM : EVERY);
    };
    setTape(undefined);
    void round();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [mint]);
  return tape;
}

/** Null while nothing is here, or when the node does not follow the coin. */
export const useTape = (mint: string): Tape | null => useNodeTape(mint) ?? null;
