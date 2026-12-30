"use client";

import NumberFlow from "@number-flow/react";
import { Check, X } from "@phosphor-icons/react";
import { motion } from "motion/react";
import { tally } from "@/lib/block";
import type { Block } from "@/lib/feed-types";
import { count } from "@/lib/format";

/** What the node checks in a block, line by line. */
export function Steps({ block }: { block: Block | null }) {
  const { sets, shreds, all, signatures, checked, sealed, entries } = tally(block);
  const broken = block?.phase === "refused" ? block.flaw : undefined;
  return (
    <ul>
      <Step label="Shreds in place" share={all ? shreds / all : 0}>{shreds ? <Of n={shreds} all={all} /> : "…"}</Step>
      <Step label="Leader signatures" share={sets ? sealed / sets : 0}>{sealed ? <Of n={sealed} all={sets} /> : "…"}</Step>
      <Step label="Entries in one chain" share={entries ? 1 : 0} broken={broken !== undefined && broken !== "bad signature"}>
        {entries ? <NumberFlow value={entries} locales="en-US" /> : "…"}
      </Step>
      <Step label="Transaction signatures" share={signatures ? checked / signatures : 0} broken={broken === "bad signature"}>
        {checked ? <Of n={checked} all={signatures} /> : "…"}
      </Step>
      <Step label="Next block built on it" share={block?.heir ? 1 : 0}>{block?.heir ? <NumberFlow value={block.heir} locales="en-US" /> : "…"}</Step>
    </ul>
  );
}

function Of({ n, all }: { n: number; all: number }) {
  return (
    <>
      <NumberFlow value={n} locales="en-US" /> of {count(all)}
    </>
  );
}

function Step({ label, share, broken = false, children }: { label: string; share: number; broken?: boolean; children: React.ReactNode }) {
  return (
    <li className="flex items-center gap-3.5 py-2 text-[17px] max-sm:gap-2.5 max-sm:text-[16px]">
      <span className={`relative grid size-7 shrink-0 place-items-center overflow-hidden rounded-full border ${broken ? "border-white bg-white text-black" : "border-white/30"}`} aria-hidden>
        {broken ? <X size={16} weight="bold" /> : <motion.span className="absolute inset-x-0 bottom-0 bg-blood" initial={false} animate={{ height: `${share * 100}%` }} transition={{ duration: 0.8, ease: "linear" }} />}
        {!broken && share >= 1 && <Check size={16} weight="bold" className="relative" />}
      </span>
      <span className="text-white/75">{label}</span>
      <span className="ml-auto whitespace-nowrap text-right tabular-nums text-white">{children}</span>
    </li>
  );
}
