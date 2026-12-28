"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useFeed } from "./feed";
import type { Block } from "./feed-types";

// One block out of the stream, slow enough to follow. The node is done with it when it gets here, so its check is played
// again: the shreds come in, the leader's signature and the entries hold, the signatures are checked, the next block names it.

/** Which shreds of a set are in after each of the first steps. */
const CAME = [0, 0x11111111, 0x55555555, 0x77777777, 0xffffffff];
/** Milliseconds after which each step is shown: the shreds in four parts, the leader's signature and the entries, the
 *  signatures, the next block. Then how long a block stays. */
const STEPS = [80, 380, 680, 980, 2500, 2800, 4700];
const STAY = 6200;

/** The block as it stood after so many of the steps. */
const upTo = (block: Block, step: number): Block => ({
  ...block,
  have: block.have.map((set) => (set & CAME[Math.min(step, 4)]) >>> 0),
  sealed: step > 4 ? block.sealed : 0,
  loads: step > 4 ? block.loads : [],
  checked: step > 5 ? block.checked : 0,
  heir: step > 6 ? block.heir : undefined,
  flaw: step > 5 ? block.flaw : undefined,
});

export function useTable(): Block | null {
  const { live } = useFeed();
  const next = useRef<Block | null>(null);
  const [shown, show] = useState<{ block: Block; step: number } | null>(null);
  next.current = live?.block ?? next.current;

  // Who built on it is known a moment after the block itself.
  useEffect(() => {
    const block = live?.block;
    if (block?.heir) show((now) => (now?.block.slot === block.slot && !now.block.heir ? { ...now, block } : now));
  }, [live]);

  useEffect(() => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const later = (act: () => void, wait: number) => {
      const timer = setTimeout(() => (timers.delete(timer), act()), wait);
      timers.add(timer);
    };
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let last = 0;
    const turn = () => {
      const block = next.current;
      if (!block || block.slot === last) return later(turn, 250);
      last = block.slot;
      show({ block, step: calm ? STEPS.length : 0 });
      if (!calm) STEPS.forEach((wait, i) => later(() => show((now) => now && { ...now, step: i + 1 }), wait));
      later(turn, STAY);
    };
    turn();
    return () => timers.forEach(clearTimeout);
  }, []);

  return useMemo(() => shown && upTo(shown.block, shown.step), [shown]);
}
