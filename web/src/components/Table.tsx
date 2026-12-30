"use client";

import NumberFlow from "@number-flow/react";
import { took } from "@/lib/format";
import { useTable } from "@/lib/table";
import { Badge } from "./Badge";
import { Steps } from "./Steps";
import { VesselView } from "./VesselView";

/** One of the blocks at full size: the glass it collects in, and the check line by line. */
export function Table() {
  const block = useTable();
  return (
    <section className="card mt-6 grid gap-px overflow-hidden bg-white/10 lg:grid-cols-[1.5fr_1fr]">
      <div className="bg-panel p-5 sm:p-9">
        <VesselView block={block} className="mx-auto w-full max-w-[820px]" />
      </div>
      <div className="flex flex-col justify-between gap-6 bg-panel p-5 sm:p-9">
        <div>
          <p className="figures text-[clamp(2.6rem,4.2vw,3.6rem)]">{block ? <NumberFlow value={block.slot} locales="en-US" /> : "…"}</p>
          <p className="mt-3 flex min-h-8 flex-wrap items-center gap-x-2 text-[18px] tabular-nums text-white/75">
            {block ? `done ${took(block.late).join("")} after it was made` : "…"}
            {block?.leader && <span className="flex gap-2">by <span className="text-white"><Badge node={block.leader} /></span></span>}
          </p>
        </div>
        <Steps block={block} />
        <p className="min-h-[88px] text-[16px] text-white/65">
          Block id <span className="mt-1 block break-all font-mono text-[17px] text-white">{block?.id ?? "…"}</span>
        </p>
      </div>
    </section>
  );
}
