"use client";

import { ArrowUpRight } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { DROP } from "@/lib/art";
import { ASK, THERE } from "@/lib/art-swap";
import { elsewhere } from "@/lib/block";
import type { Stage } from "@/lib/carry";
import { inWords } from "@/lib/journey";
import { SKULL } from "@/lib/relics";
import { useWalletOptions, wallet } from "@/lib/wallet";
import { Pixels } from "../Pixels";
import { busy } from "../trade/Act";
import { Unsure } from "../trade/Unsure";

/** Three drops, one after the other, while somebody else has to do something. */
const Wait = () => (
  <span aria-hidden className="flex items-end gap-1.5">
    {[0, 1, 2].map((i) => <Pixels key={i} art={DROP} className="h-[24px] animate-pulse [&>path]:fill-white" />)}
  </span>
);

/** The large red button of the machine. `ready` is whether a press does what it says, and lights it. */
export function Press({ stage, ready, onClick, children }: { stage: Stage | null; ready: boolean; onClick: () => void; children: React.ReactNode }) {
  const { address, walletId, instant } = wallet.use();
  const name = useWalletOptions().find(({ id }) => id === walletId)?.name ?? "your wallet";
  const step = stage && "steps" in stage && stage.steps > 1 ? ` ${stage.step + 1} of ${stage.steps}` : "";
  const lit = ready || !address || busy(stage);
  return (
    <button
      type="button"
      onClick={() => void (busy(stage) || onClick())}
      className={`pixel-box group/button relative isolate flex h-[62px] w-full items-center justify-center gap-3.5 whitespace-nowrap font-pixel text-[31px] leading-none text-white transition-[translate,filter] duration-100 [text-shadow:0_2px_0_rgba(60,4,10,0.7)] active:translate-y-[3px] ${
        lit ? "[--edge:#ff8470] [--fill:#d3202b] hover:[--edge:#ffb49d]! hover:[--fill:#df2f34]!" : "[--edge:#bf1c2b] [--fill:#6e1021] hover:[--edge:#ff8470]! hover:[--fill:#951627]!"
      }`}
    >
      <span aria-hidden className={`absolute inset-x-0 top-0 -z-10 h-[4px] ${lit ? "bg-[#ff6f68]" : "bg-[#951627]"}`} />
      <span aria-hidden className={`absolute inset-x-0 bottom-0 -z-10 h-[6px] ${lit ? "bg-[#951627]" : "bg-[#4d0d1a]"}`} />
      {busy(stage) && <Wait />}
      {stage?.at === "signing" ? (instant ? `Signing${step}` : `Confirm${step} in ${name}`) : stage?.at === "sending" ? `On its way${step}` : address ? children : "Connect wallet"}
    </button>
  );
}

/** Under the button: how far the last press is, and how it ended. As long as nobody knows that, it goes on asking and `tell`
 *  hears it. */
export function Word({ stage, tell, done }: { stage: Stage | null; tell: (stage: Stage) => void; done: string }) {
  return (
    <div aria-live="polite">
      <AnimatePresence initial={false}>
        {stage && stage.at !== "signing" && (
          <motion.div key={stage.at === "failed" ? "failed" : "way"} initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }} className="overflow-hidden">
            <div className="flex items-start gap-3.5 px-1 pt-4 text-[17px] leading-snug">
              <Pixels art={{ failed: SKULL, done: THERE, unknown: ASK, sending: DROP }[stage.at]} className="mt-0.5 h-[30px] shrink-0" />
              {stage.at === "failed" ? (
                <span className="self-center [overflow-wrap:anywhere]">{stage.why}</span>
              ) : stage.at === "unknown" ? (
                <Unsure stage={stage} tell={tell} />
              ) : (
                <span className="grid flex-1 gap-1">
                  {stage.at === "done" && (
                    <span className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                      <span className="font-semibold">{done}</span>
                      <a href={elsewhere("tx", stage.journey.signature)} target="_blank" rel="noreferrer" className="flex items-center gap-1 font-semibold text-accent transition-colors hover:text-white">See it <ArrowUpRight size={17} weight="bold" /></a>
                    </span>
                  )}
                  <span className="text-white/85">{inWords(stage.journey, stage.at)}</span>
                </span>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
