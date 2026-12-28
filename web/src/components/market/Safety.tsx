"use client";

import { ArrowUpRight, CheckCircle, WarningCircle } from "@phosphor-icons/react";
import type { Market } from "@/lib/market";
import { percent } from "@/lib/money";
import { reportOn, useChecked } from "@/lib/more";

/** Below this somebody may take a good part of the liquidity away. Percent. */
const LOCKED = 80;

/** What could go wrong with the coin, and what cannot. */
export function Safety({ mint, market }: { mint: string; market: Market | null }) {
  const checked = useChecked(mint);
  const { locked, risks, score } = checked ?? { locked: null, risks: [], score: null };
  const curve = market?.launchpad != null && market.bonded === null && market.curve !== null;
  return (
    <section aria-label="Safety checks" className="card overflow-hidden">
      <header className="flex items-center justify-between gap-4 border-b border-white/10 py-2.5 pl-4 pr-2">
        <h2 className="text-[16px] font-semibold">Safety checks</h2>
        <a href={reportOn(mint)} target="_blank" rel="noreferrer nofollow" className="flex h-8 items-center gap-1.5 rounded-[9px] px-2 text-[14px] text-white/65 transition-colors hover:bg-white/10 hover:text-white">
          Full report <ArrowUpRight size={14} weight="bold" />
        </a>
      </header>
      <ul className="px-4 py-2 text-[15px]">
        {market?.copies && market.copies !== mint && <Check good={false}>It seems to pretend to be another coin</Check>}
        <Check good={market?.mintable == null ? null : !market.mintable}>{market?.mintable ? "Its owner can make more coins" : "Nobody can make more coins"}</Check>
        <Check good={market?.freezable == null ? null : !market.freezable}>{market?.freezable ? "Its owner can freeze wallets" : "Nobody can freeze a wallet"}</Check>
        <Check good={curve || (locked === null ? null : locked >= LOCKED)}>{curve ? "The curve holds the liquidity" : locked === null ? "Locked liquidity" : locked >= LOCKED ? `${percent(locked, false)} of the liquidity is locked` : locked > 0 ? `Only ${percent(locked, false)} of the liquidity is locked` : "The liquidity is not locked"}</Check>
        {risks.map(({ name, says }) => <Check key={name} good={false} says={says}>{name}</Check>)}
        {!risks.length && <Check good={checked ? true : null}>{checked ? "No other risk found" : "Other risks"}</Check>}
      </ul>
      <div className="flex items-center gap-3 border-t border-white/10 px-4 py-3 text-[14px] text-white/60">
        <span className="shrink-0">Risk</span>
        {/* Ten steps from nothing to fear to all of it. */}
        <span aria-hidden className="flex h-[8px] flex-1 gap-[3px]">
          {Array.from({ length: 10 }, (_, i) => <span key={i} className={`flex-1 ${score !== null && score > i * 10 ? (score > 60 ? "bg-down" : score > 30 ? "bg-accent" : "bg-up") : "bg-white/10"}`} />)}
        </span>
        <span className="shrink-0 text-[15px] font-semibold tabular-nums text-white">{score === null ? <span className="font-normal text-white/40">-</span> : <>{Math.round(score)} <span className="font-normal text-white/60">of 100</span></>}</span>
      </div>
    </section>
  );
}

/** One of them: fine, not fine, or not known yet. */
function Check({ good, says, children }: { good: boolean | null; says?: string; children: React.ReactNode }) {
  return (
    <li title={says || undefined} className={`flex min-h-9 items-center gap-2.5 ${good === null ? "text-white/40" : ""}`}>
      {good === null ? <span aria-hidden className="size-[20px] shrink-0 rounded-full border-2 border-white/15" /> : good ? <CheckCircle size={20} weight="fill" aria-label="Fine" className="shrink-0 text-up" /> : <WarningCircle size={20} weight="fill" aria-label="Careful" className="shrink-0 text-accent" />}
      <span className="leading-snug">{children}</span>
    </li>
  );
}
