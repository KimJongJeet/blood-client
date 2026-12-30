"use client";

import NumberFlow from "@number-flow/react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { elsewhere, SET } from "@/lib/block";
import type { Block } from "@/lib/feed-types";
import { count, short } from "@/lib/format";
import { Lens } from "@/lib/lens";
import { useTable } from "@/lib/table";
import { Badge } from "../Badge";
import { Note } from "../Note";
import { Panorama } from "../Panorama";
import { Steps } from "../Steps";

/** One of the blocks under the glass, and its check line by line. */
export function Magnifier() {
  const block = useTable();
  const lens = useRef<Lens>(null);
  lens.current ??= new Lens();
  const [on, setOn] = useState<ReturnType<Lens["at"]>>(null);

  useEffect(() => {
    if (block) lens.current!.pour(block, performance.now() / 1000, matchMedia("(prefers-reduced-motion: reduce)").matches);
  }, [block]);
  // What the pointer is on belongs to a block that is gone.
  useEffect(() => setOn(null), [block?.slot]);

  const wide = lens.current.wide || 1;
  return (
    <>
      <div
        className="@container relative"
        onPointerMove={({ currentTarget, clientX, clientY }) => {
          const { left, top, width } = currentTarget.getBoundingClientRect();
          const size = width / lens.current!.wide;
          setOn(lens.current!.at((clientX - left) / size, (clientY - top) / size));
        }}
        onPointerLeave={() => setOn(lens.current!.leave())}
      >
        <Panorama title="Verify" lead="Every block of Solana, checked as it comes in." show={lens.current} high="lg:min-h-[680px]">
          <div className="max-lg:hidden lg:w-[25rem]"><Checked block={block} /></div>
        </Panorama>
        {on && block && (
          <div className="pointer-events-none absolute z-10" style={{ left: `${(on.x / wide) * 100}%`, top: `calc(${on.y - 6} * 100cqw / ${wide})`, transform: `translate(${on.x > wide * 0.6 ? "-86%" : "-50%"}, -100%)` }}>
            <Note title={`Shred ${count(on.shred)}`}>
              <p className="text-white/80">Set {count(Math.floor(on.shred / SET) + 1)} of {count(block.have.length)}</p>
              {block.leader && <p className="text-white/80">Signed by {short(block.leader[1], 4)}</p>}
            </Note>
          </div>
        )}
      </div>
      <section className="card mt-5 p-5 sm:p-8 lg:hidden"><Checked block={block} /></section>
    </>
  );
}

function Checked({ block }: { block: Block | null }) {
  return (
    <>
      <p className="figures text-[clamp(2.3rem,3.6vw,3rem)]">
        {block ? <Link href={elsewhere("block", block.slot)} prefetch={false} className="transition-colors hover:text-accent"><NumberFlow value={block.slot} locales="en-US" /></Link> : "…"}
      </p>
      <p className="mt-2 flex min-h-7 flex-wrap items-center gap-x-2 text-[17px] tabular-nums text-white/75">
        {block ? `done ${block.late < 1000 ? `${block.late} ms` : `${(block.late / 1000).toFixed(1)} s`} after it was made` : "…"}
        {block?.leader && <span className="flex gap-2">by <span className="text-white"><Badge node={block.leader} /></span></span>}
      </p>
      <div className="mt-3"><Steps block={block} /></div>
      <p className="mt-3 min-h-[76px] text-[16px] text-white/65">
        Block id <span className="mt-0.5 block break-all font-mono text-[17px] text-white lg:whitespace-nowrap lg:text-[15px]">{block?.id ?? "…"}</span>
      </p>
    </>
  );
}
