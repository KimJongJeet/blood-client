"use client";

import { useFeed } from "@/lib/feed";
import { count } from "@/lib/format";
import { ROSTER_MAX } from "@/lib/docs/facts";

/** The biggest table, as full as it is right now. */
export function Bounds() {
  const { live } = useFeed();
  const full = live ? live.nodes / ROSTER_MAX : 0;
  return (
    <figure aria-label={`The roster holds at most ${ROSTER_MAX} nodes`} className="card overflow-hidden p-4 sm:p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
        <span className="figures text-[42px]">{live ? count(live.nodes) : "…"}</span>
        <span className="text-[17px] text-white/70">nodes in the roster now, {count(ROSTER_MAX)} at most</span>
      </div>
      <div className="mt-4 h-7 overflow-hidden rounded-full bg-white/[0.08]">
        <div className="h-full rounded-full bg-blood transition-[width] duration-700 motion-reduce:transition-none" style={{ width: `${(full * 100).toFixed(2)}%` }} />
      </div>
    </figure>
  );
}
