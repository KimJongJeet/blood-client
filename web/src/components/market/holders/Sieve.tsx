"use client";

import { MagnifyingGlass, X } from "@phosphor-icons/react";
import { part as shareOf } from "@/lib/forensics/words";
import { type Mark, MARKS, type Page, type View } from "@/lib/holders-read";
import { BundlerMark, ClusterMark, DevMark, FreshWalletMark, SniperMark, WhaleMark } from "../../icons/WalletRoleIcons";
import { many } from "../parts";

export const MARK_LOOK: Record<Mark, { name: string; all: string; says: string; Sign: React.ComponentType<{ size?: number; className?: string }> }> = {
  dev: { name: "Dev", all: "Dev", says: "Made the coin", Sign: DevMark },
  sniper: { name: "Sniper", all: "Snipers", says: "Bought in the first moment", Sign: SniperMark },
  bundled: { name: "Bundled", all: "Bundled", says: "Bought together with others", Sign: BundlerMark },
  linked: { name: "Linked", all: "Linked", says: "Belongs together with others", Sign: ClusterMark },
  fresh: { name: "Fresh", all: "Fresh", says: "Got its first SOL less than a day before it bought", Sign: FreshWalletMark },
  whale: { name: "Whale", all: "Whales", says: "Holds 1% of the supply or more", Sign: WhaleMark },
};

/** Which of the holders one wants to see: all, those of a kind, or one that is looked for. */
export function Sieve({ page, view, onView }: { page: Page | null; view: View; onView: (change: Partial<View>) => void }) {
  const chip = (on: boolean, idle = false) =>
    `inline-flex h-[26px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[6px] px-2 text-[13px] font-medium transition-colors ${on ? "bg-white/[0.12] text-white" : idle ? "text-white/40" : "text-white/65 hover:bg-white/[0.06] hover:text-white"}`;
  return (
    <div className="flex h-[32px] items-center gap-2 border-y border-white/10 bg-[#111113] pl-1.5 pr-2">
      <div role="group" aria-label="Kinds of holders" className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
        <button type="button" aria-pressed={view.only === null} onClick={() => onView({ only: null })} className={chip(view.only === null)}>
          All
        </button>
        {MARKS.map((mark) => {
          const part = page?.marks[mark];
          if (!part) return null;
          const { all, says, Sign } = MARK_LOOK[mark];
          const on = view.only === mark;
          return (
            <button key={mark} type="button" title={says} aria-pressed={on} disabled={!part.wallets && !on} onClick={() => onView({ only: on ? null : mark })} className={chip(on, !part.wallets)}>
              <Sign size={14} className={part.wallets ? "" : "opacity-50 grayscale"} />
              {all}
              <span className={`tabular-nums ${part.wallets ? "text-white/90" : ""}`}>{many(part.wallets)}</span>
              {part.wallets > 0 && <span className="tabular-nums text-white/50">{shareOf(part.share)}</span>}
            </button>
          );
        })}
      </div>
      {/* It takes the room that the kinds leave, and its words are there if all of them fit. */}
      <label className="@container relative ml-auto flex h-[26px] min-w-[34px] max-w-[142px] flex-1 items-center rounded-[6px] border border-white/12 transition-[min-width,max-width,border-color] duration-200 focus-within:min-w-[190px] focus-within:max-w-[190px] focus-within:border-white/35 hover:border-white/25 has-[input:not(:placeholder-shown)]:min-w-[190px] has-[input:not(:placeholder-shown)]:max-w-[190px]">
        <MagnifyingGlass size={14} weight="bold" aria-hidden className="pointer-events-none absolute left-2.5 text-white/50" />
        <input
          value={view.find}
          onChange={(event) => onView({ find: event.target.value.slice(0, 44) })}
          placeholder="Find a wallet"
          aria-label="Find a wallet"
          spellCheck={false}
          autoComplete="off"
          className="h-full w-full min-w-0 rounded-[6px] bg-transparent pl-8 pr-7 text-[13px] text-white outline-none placeholder:text-white/45 @max-[134px]:placeholder:text-transparent max-md:text-[16px]"
        />
        {view.find && (
          <button type="button" onClick={() => onView({ find: "" })} aria-label="Look at all of them again" className="absolute right-0.5 grid size-[24px] place-items-center rounded-[5px] text-white/60 hover:text-white">
            <X size={12} weight="bold" />
          </button>
        )}
      </label>
    </div>
  );
}
