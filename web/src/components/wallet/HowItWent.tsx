import { ASK, CARE, THERE } from "@/lib/art-swap";
import { AWAY } from "@/lib/art-wallet";
import { elsewhere } from "@/lib/block";
import type { Stage } from "@/lib/carry";
import { Pixels } from "../Pixels";
import { Unsure } from "../trade/Unsure";
import { ALARM, HEAD } from "./look";

/** What a button of the wallet window says while its transaction is on its way. One that is in a block may have failed there. */
export const onItsWay = (stage: Stage) => (stage.at === "sending" && stage.journey.slot !== undefined ? "Waiting for the result…" : "Sending…");

/** What stands under it once that has come to an end, or once nobody can tell. */
export function HowItWent({ stage, done, tell }: { stage: Stage | null; done: string; tell: (stage: Stage) => void }) {
  if (stage?.at === "done") {
    return (
      <div className={`${ALARM} mt-3.5 flex items-center justify-between gap-2`}>
        <span className={`${HEAD} inline-flex items-center gap-2.5`}>
          <Pixels art={THERE} className="size-[20px]" />
          {done}
        </span>
        <a
          href={elsewhere("tx", stage.journey.signature)}
          target="_blank"
          rel="noreferrer"
          title="Open transaction in Blood Explorer"
          className="inline-flex items-center gap-2 font-pixel text-[22px] leading-none text-white/85 transition-colors hover:text-white"
        >
          See tx <Pixels art={AWAY} className="size-[14px]" />
        </a>
      </div>
    );
  }
  if (stage?.at === "unknown") {
    return (
      <div className={`${ALARM} mt-3.5 flex min-w-0 items-start gap-3 text-[15px] leading-snug`}>
        <Pixels art={ASK} className="mt-0.5 size-[24px] shrink-0" />
        <Unsure stage={stage} tell={tell} />
      </div>
    );
  }
  if (stage?.at === "failed") {
    return (
      <p className={`${ALARM} mt-3.5 flex min-w-0 items-start gap-3 whitespace-normal break-words text-[15px] leading-snug`}>
        <Pixels art={CARE} className="mt-0.5 size-[22px] shrink-0" />
        <span className="min-w-0 flex-1 break-words">{stage.why}</span>
      </p>
    );
  }
  return null;
}
