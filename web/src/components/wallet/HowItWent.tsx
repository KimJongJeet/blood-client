import { ArrowUpRight, CheckCircle, Question, WarningCircle } from "@phosphor-icons/react";
import { elsewhere } from "@/lib/block";
import type { Stage } from "@/lib/carry";
import { Unsure } from "../trade/Unsure";

/** What a button of the wallet window says while its transaction is on its way. One that is in a block may have failed there. */
export const onItsWay = (stage: Stage) => (stage.at === "sending" && stage.journey.slot !== undefined ? "Waiting for the result…" : "Sending…");

/** What stands under it once that has come to an end, or once nobody can tell. */
export function HowItWent({ stage, done, tell }: { stage: Stage | null; done: string; tell: (stage: Stage) => void }) {
  if (stage?.at === "done") {
    return (
      <div className="mt-2.5 flex items-center justify-between gap-2 rounded-[10px] border border-up/35 bg-[#0f1f17] px-3 py-2 text-[13.5px] text-up">
        <span className="inline-flex items-center gap-1.5 font-semibold">
          <CheckCircle size={16} weight="fill" />
          {done}
        </span>
        <a
          href={elsewhere("tx", stage.journey.signature)}
          target="_blank"
          rel="noreferrer"
          title="Open transaction in Blood Explorer"
          className="inline-flex items-center gap-1 text-white/80 transition-colors hover:text-white"
        >
          See tx <ArrowUpRight size={14} weight="bold" />
        </a>
      </div>
    );
  }
  if (stage?.at === "unknown") {
    return (
      <div className="mt-2.5 flex min-w-0 items-start gap-1.5 text-[13px] leading-snug text-white/80">
        <Question size={15} weight="fill" className="mt-0.5 shrink-0" />
        <Unsure stage={stage} tell={tell} />
      </div>
    );
  }
  if (stage?.at === "failed") {
    return (
      <p className="mt-2.5 flex min-w-0 items-start gap-1.5 whitespace-normal break-words text-[13px] text-down">
        <WarningCircle size={15} weight="fill" className="mt-0.5 shrink-0" />
        <span className="min-w-0 flex-1 break-words">{stage.why}</span>
      </p>
    );
  }
  return null;
}
