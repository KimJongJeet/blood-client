"use client";

import { ArrowUpRight } from "@phosphor-icons/react";
import { DROP } from "@/lib/art";
import { ASK, CARE, THERE } from "@/lib/art-swap";
import { elsewhere } from "@/lib/block";
import type { Stage } from "@/lib/carry";
import { inWords } from "@/lib/journey";
import { SKULL } from "@/lib/relics";
import { Pixels } from "../Pixels";
import { Unsure } from "../trade/Unsure";

const SIGNS = { done: THERE, sending: DROP };

const Row = ({ art, children }: { art: string; children: React.ReactNode }) => (
  <div className="flex items-center gap-3 text-[16px] leading-[21px] sm:gap-3.5">
    <Pixels art={art} className="h-[30px] w-[27px] shrink-0 sm:w-[33px]" />
    {children}
  </div>
);

/** One sentence about what is odd with this swap. */
export const Odd = ({ children }: { children: string }) => <Row art={CARE}><span className="text-pretty">{children}</span></Row>;

/** How far the last press is, and how it ended. As long as nobody knows that, it goes on asking, and `tell` hears it. */
export function Told({ stage, tell, done }: { stage: Exclude<Stage, { at: "signing" }>; tell: (stage: Stage) => void; done: string }) {
  if (stage.at === "failed") return <Row art={SKULL}><span className="[overflow-wrap:anywhere]">{stage.why}</span></Row>;
  if (stage.at === "unknown") return <Row art={ASK}><Unsure stage={stage} tell={tell} /></Row>;
  return (
    <Row art={SIGNS[stage.at]}>
      <span className="grid min-w-0 flex-1 gap-0.5">
        {stage.at === "done" && (
          <span className="flex flex-wrap items-baseline justify-between gap-x-4">
            <b className="font-semibold">{done}</b>
            <a href={elsewhere("tx", stage.journey.signature)} target="_blank" rel="noreferrer" className="flex items-center gap-1 font-semibold text-accent transition-colors hover:text-white">See it <ArrowUpRight size={16} weight="bold" /></a>
          </span>
        )}
        <span className="text-white/85">{inWords(stage.journey, stage.at)}</span>
      </span>
    </Row>
  );
}
