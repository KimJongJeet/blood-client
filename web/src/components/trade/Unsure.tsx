"use client";

import { ArrowUpRight } from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { elsewhere } from "@/lib/block";
import { askOn, type Stage, type Unknown } from "@/lib/carry";
import { inWords } from "@/lib/journey";

/** What is said of a transaction as long as nobody knows how it ended. While it stands there it is asked about on. */
export function Unsure({ stage, tell }: { stage: Unknown; tell: (stage: Stage) => void }) {
  const known = useRef(tell);
  known.current = tell;
  useEffect(() => {
    let here = true;
    void askOn(stage, (end) => known.current(end), () => here);
    return () => {
      here = false;
    };
  }, [stage]);
  return (
    <span className="grid min-w-0 flex-1 gap-1">
      <span className="[overflow-wrap:anywhere]">{inWords(stage.journey, "unknown")}</span>
      <a href={elsewhere("tx", stage.journey.signature)} target="_blank" rel="noreferrer" className="flex w-fit items-center gap-1 font-semibold text-white transition-colors hover:text-accent">
        Look it up before you try again <ArrowUpRight size="1em" weight="bold" aria-hidden className="shrink-0" />
      </a>
    </span>
  );
}
