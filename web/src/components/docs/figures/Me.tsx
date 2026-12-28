"use client";

import { useFeed } from "@/lib/feed";

/** The name of the node that is online right now. */
export function Me() {
  const { live } = useFeed();
  return (
    <figure aria-label="The name of the node online right now" className="card p-5 sm:p-6">
      <p className="text-[17px] text-white/65">The node behind this site is called, until it starts again,</p>
      <p className="mt-2 min-h-[1.4em] font-mono text-[clamp(1.15rem,2.6vw,1.45rem)] leading-[1.4] text-accent [overflow-wrap:anywhere]">{live?.me ?? "…"}</p>
    </figure>
  );
}
