"use client";

import NumberFlow from "@number-flow/react";
import { useState } from "react";
import { medal, type Side } from "@/lib/regatta";
import { usePixels } from "@/lib/use-pixels";

export type Lane = { side: Side; name: string; address: string; asks: string[]; heard: number };

function Ship({ side }: { side: Side }) {
  const [pictures] = useState(() => [medal(side, 0), medal(side, 1)]);
  const canvas = usePixels(2, 4, (field, seconds) => field.lay(pictures[Math.floor(seconds * 3) % 2], 0, 0));
  return <div aria-hidden className="relative h-[126px] w-[148px] shrink-0"><canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" /></div>;
}

/** Who races: the address that each of the two is reached at, what it is asked for, and how much came. */
export function Lanes({ lanes }: { lanes: Lane[] }) {
  return (
    <section className="card mt-5 grid gap-px overflow-hidden bg-white/10 lg:grid-cols-2">
      {lanes.map(({ side, name, address, asks, heard }) => (
        <div key={side} className="flex min-w-0 items-center gap-7 bg-panel p-5 max-sm:flex-col max-sm:items-start max-sm:gap-5 sm:p-8">
          <Ship side={side} />
          <div className="min-w-0">
            <h2 className="font-display text-[26px] leading-[1.13]">{name}</h2>
            <p className="mt-2 font-mono text-[16px] leading-snug [overflow-wrap:anywhere]">{address}</p>
            <p className="mt-2 flex flex-wrap gap-x-4 font-mono text-[15px] leading-relaxed text-white/60">{asks.map((ask) => <span key={ask}>{ask}</span>)}</p>
            <p className="mt-3 flex items-baseline gap-2 text-[17px] text-white/75"><span className="figures text-[24px] text-white"><NumberFlow value={heard} locales="en-US" /></span> transactions heard</p>
          </div>
        </div>
      ))}
    </section>
  );
}
