"use client";

import { DROP } from "@/lib/art";
import type { Stage } from "@/lib/carry";
import { useWalletOptions, wallet } from "@/lib/wallet";
import { Pixels } from "../Pixels";
import { busy } from "../trade/Act";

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
      className={`pixel-box relative isolate flex h-[63px] min-w-0 flex-1 items-center justify-center gap-3.5 px-2 font-pixel text-[27px] leading-[0.9] text-white transition-transform duration-100 [text-shadow:0_2px_0_rgba(60,4,10,0.7)] active:translate-y-[3px] sm:text-[31px] ${
        lit ? "[--edge:#ff8470] [--fill:#d3202b] hover:[--edge:#ffb49d]! hover:[--fill:#df2f34]!" : "[--edge:#bf1c2b] [--fill:#6e1021] hover:[--edge:#ff8470]! hover:[--fill:#951627]!"
      }`}
    >
      <span aria-hidden className={`absolute inset-x-0 top-0 -z-10 h-1 ${lit ? "bg-[#ff6f68]" : "bg-[#951627]"}`} />
      <span aria-hidden className={`absolute inset-x-0 bottom-0 -z-10 h-1.5 ${lit ? "bg-[#951627]" : "bg-[#4d0d1a]"}`} />
      {busy(stage) && (
        <span aria-hidden className="flex gap-1.5 max-sm:hidden">
          {[0, 1, 2].map((i) => <Pixels key={i} art={DROP} className={`h-[24px] animate-pulse motion-reduce:animate-none [&>path]:fill-white ${["", "[animation-delay:250ms]", "[animation-delay:500ms]"][i]}`} />)}
        </span>
      )}
      <span className="text-balance">{stage?.at === "signing" ? (instant ? `Signing${step}` : `Confirm${step} in ${name}`) : stage?.at === "sending" ? `On its way${step}` : address ? children : "Connect wallet"}</span>
    </button>
  );
}
