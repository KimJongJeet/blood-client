"use client";

import { ArrowUpRight, CheckCircle, CircleNotch, PaperPlaneTilt, WarningCircle } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { elsewhere } from "@/lib/block";
import type { Stage } from "@/lib/carry";
import { inWords } from "@/lib/journey";
import { useWalletOptions, wallet } from "@/lib/wallet";
import { Button } from "../Button";

export const busy = (stage: Stage | null) => stage?.at === "signing" || stage?.at === "sending";

export type ActTone = "blood" | "buy" | "sell" | "idle";

const TONE_CLASS: Record<ActTone, string> = {
  blood: "",
  sell: "",
  buy: "!bg-up !text-[#05140a] hover:!bg-[#56d696]",
  idle: "!border !border-white/14 !bg-well !text-white/60 hover:!border-white/30 hover:!bg-[#222226] hover:!text-white/85",
};

/** The big button of a card that ends in the wallet. Under it stands how far the last press is and who took it to the chain. */
export function Act({
  stage,
  onClick,
  done,
  tone = "blood",
  children,
}: {
  stage: Stage | null;
  onClick: () => void;
  done: React.ReactNode;
  tone?: ActTone;
  children: React.ReactNode;
}) {
  const { address, walletId, instant } = wallet.use();
  const name = useWalletOptions().find(({ id }) => id === walletId)?.name ?? "your wallet";
  const step = stage && "steps" in stage && stage.steps > 1 ? ` ${stage.step + 1} of ${stage.steps}` : "";
  const resolvedTone = !address || busy(stage) ? "blood" : tone;
  return (
    <>
      <Button
        look={resolvedTone === "idle" || resolvedTone === "buy" ? "quiet" : "blood"}
        onClick={() => void (busy(stage) || onClick())}
        className={`mt-3 h-[54px] w-full rounded-[13px] text-[18px] ${TONE_CLASS[resolvedTone]}`}
      >
        {stage?.at === "signing" && (
          <>
            <CircleNotch size={22} weight="bold" className="animate-spin" />
            {instant ? `Signing${step}…` : `Confirm${step} in ${name}`}
          </>
        )}
        {stage?.at === "sending" && <><CircleNotch size={22} weight="bold" className="animate-spin" /> On its way{step}</>}
        {!busy(stage) && (address ? children : "Connect wallet")}
      </Button>
      <div aria-live="polite">
        <AnimatePresence initial={false}>
          {stage && stage.at !== "signing" && (
            <motion.div key={stage.at === "failed" ? "failed" : "way"} initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }} className="overflow-hidden">
              <div className={`mt-3 flex items-start gap-2.5 rounded-[14px] border px-4 py-3 text-[17px] leading-snug ${stage.at === "done" ? "border-blood/60 bg-blood/15" : "border-white/20 bg-well"}`}>
                {stage.at === "done" && <CheckCircle size={23} weight="fill" className="mt-px shrink-0 text-accent" />}
                {stage.at === "sending" && <PaperPlaneTilt size={23} weight="fill" className="mt-px shrink-0 text-white/80" />}
                {stage.at === "failed" && <WarningCircle size={23} weight="fill" className="mt-px shrink-0 text-white/80" />}
                {stage.at === "failed" ? (
                  <span className="[overflow-wrap:anywhere]">{stage.why}</span>
                ) : (
                  <span className="grid flex-1 gap-1">
                    {stage.at === "done" && (
                      <span className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
                        <span className="font-semibold">{done}</span>
                        <a href={elsewhere("tx", stage.journey.signature)} target="_blank" rel="noreferrer" className="flex items-center gap-1 text-white/75 transition-colors hover:text-white">See it <ArrowUpRight size={17} /></a>
                      </span>
                    )}
                    <span className="text-white/85">{inWords(stage.journey)}</span>
                  </span>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </>
  );
}
