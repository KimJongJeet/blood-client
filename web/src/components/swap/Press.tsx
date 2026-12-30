"use client";

import type { Stage } from "@/lib/carry";
import { useWalletOptions, wallet } from "@/lib/wallet";
import { busy } from "../trade/Act";
import { DIM, Drops, RED } from "./Key";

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
      className={`pixel-box flex h-[63px] min-w-0 flex-1 items-center justify-center gap-3.5 px-2 font-pixel text-[27px] leading-[0.9] transition-transform duration-100 active:translate-y-[3px] sm:text-[31px] ${lit ? RED : DIM}`}
    >
      {busy(stage) && <span className="max-sm:hidden"><Drops /></span>}
      <span className="text-balance">{stage?.at === "signing" ? (instant ? `Signing${step}` : `Confirm${step} in ${name}`) : stage?.at === "sending" ? `On its way${step}` : address ? children : "Connect wallet"}</span>
    </button>
  );
}
