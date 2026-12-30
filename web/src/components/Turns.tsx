"use client";

import { useMemo } from "react";
import { elsewhere, type Turn, turns } from "@/lib/block";
import { useFeed } from "@/lib/feed";
import { count } from "@/lib/format";
import { Badge } from "./Badge";
import { Belt } from "./Belt";

/** Shreds that fill a cell. */
const FULL = 1100;
const COLUMNS = "grid grid-cols-[1fr_auto] items-center gap-x-6 gap-y-3 px-5 sm:px-7 lg:grid-cols-[0.95fr_0.95fr_2.1fr_1fr]";

/** The last verified blocks, newest first, four to a row: a leader has four slots in a row. Each block leads to an
 *  explorer, where the same figures can be looked up. */
export function Turns({ shown }: { shown: number }) {
  const { past } = useFeed();
  const rows = useMemo(() => turns(past).slice(-shown - 1).reverse(), [past, shown]);
  return (
    <div>
      <div className={`${COLUMNS} h-[50px] border-b border-white/10 bg-white/[0.045] text-[16px] text-white/60`}>
        <span className="font-semibold text-white">Last verified</span>
        <span className="max-lg:hidden">Leader</span>
        <span className="max-lg:hidden">Shreds in each block</span>
        <span className="max-lg:hidden">In all four</span>
      </div>
      <Belt top={rows[0]?.first} className="h-[1085px] lg:h-[658px]">
        {rows.map(({ first, leader, slots, transactions, signatures }) => (
          <li key={first} className={`${COLUMNS} h-[155px] content-center border-b border-white/10 tabular-nums lg:h-[94px]`}>
            <span>
              <span className="block text-[19px] font-bold">{count(first)}</span>
              <span className="mt-1 block text-[16px] text-white/60">to {count(first + slots.length - 1)}</span>
            </span>
            <span className="text-[17px] max-lg:justify-self-end">{leader ? <Badge node={leader} /> : <span className="text-white/60">No block</span>}</span>
            <span className="grid grid-cols-4 gap-2 max-lg:col-span-2">{slots.map((slot, i) => <Cell key={i} at={first + i} slot={slot} />)}</span>
            <span className="max-lg:hidden">
              <span className="block text-[17px] font-semibold">{count(transactions)} transactions</span>
              <span className="mt-1 block text-[16px] text-white/60">{count(signatures)} signatures</span>
            </span>
          </li>
        ))}
      </Belt>
    </div>
  );
}

function Cell({ at, slot }: { at: number; slot: Turn["slots"][number] }) {
  if (typeof slot === "string") return <span className="grid h-[54px] place-items-center rounded-[11px] border border-dashed border-white/20 text-[16px] text-white/50">{slot === "empty" ? "None" : "Not read"}</span>;
  const [, , , shreds, transactions, signatures] = slot;
  return (
    <a href={elsewhere("block", at)} target="_blank" rel="noreferrer" title={`Block ${count(at)}: ${count(transactions)} transactions, ${count(signatures)} signatures`} className="group/cell relative isolate grid h-[54px] place-items-center overflow-hidden rounded-[11px] bg-white/[0.07] text-[17px] font-semibold">
      <span className="absolute inset-x-0 bottom-0 -z-10 bg-[#a31521] transition-colors group-hover/cell:bg-blood" style={{ height: `${Math.min(shreds / FULL, 1) * 100}%` }} aria-hidden />
      {count(shreds)}
    </a>
  );
}
