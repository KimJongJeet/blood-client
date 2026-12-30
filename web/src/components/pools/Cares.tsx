"use client";

import { AnimatePresence, motion } from "motion/react";
import { useEffect, useState } from "react";
import { pricesNow } from "@/lib/off-market";
import { polled } from "@/lib/polled";
import { caresOf, freezable, poolOff } from "@/lib/pool-cares";
import type { Token } from "@/lib/token";
import { Odd } from "../swap/Screen";

/** What the two tokens of a pool cost. The prices that a page began with may be minutes old. */
const costs = polled<(number | null)[]>(15_000, [], async (pair) => {
  const now = await pricesNow(pair.split(" "));
  return () => now;
});
const freezes = polled<string[]>(60_000, [], async (pair) => {
  const now = await freezable(pair.split(" "));
  return () => now;
});

/** Half of an amount is always far off, so nothing is said until somebody has typed all of it. */
const TYPING_MS = 700;

/** What somebody should know before he puts anything into a pool that has so much of its two tokens. Mostly there is nothing. */
export function Cares({ a, b, has: [hasA, hasB] }: { a: Token; b: Token; has: readonly [bigint, bigint] }) {
  const pair = `${a.mint} ${b.mint}`;
  const [cost, frozen] = [costs.use(pair), freezes.use(pair)];
  const [typed, setTyped] = useState({ pair, hasA, hasB });
  useEffect(() => {
    const timer = setTimeout(setTyped, TYPING_MS, { pair, hasA, hasB });
    return () => clearTimeout(timer);
  }, [pair, hasA, hasB]);
  const off = typed.pair === pair ? poolOff(a, b, [typed.hasA, typed.hasB], cost) : null;
  const cares = caresOf(off, [a, b].filter(({ mint }) => frozen.includes(mint)).map(({ symbol }) => symbol));
  return (
    <div aria-live="polite">
      <AnimatePresence initial={false}>
        {Object.entries(cares).map(([about, care]) => (
          <motion.div key={about} initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }} className="overflow-hidden">
            <div className="px-1 pt-2.5"><Odd>{care}</Odd></div>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  );
}
