"use client";

import type { Market } from "@/lib/market";
import { amount, dollars, percent } from "@/lib/money";
import { useTraders } from "@/lib/traders";
import { Look, Marks, Wallet } from "./parts";

const COLUMNS = "grid items-center gap-x-2 px-3 sm:gap-x-3 sm:px-4 grid-cols-[24px_minmax(0,1fr)_74px_84px_34px] md:grid-cols-[36px_minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_34px]";
const BLANK = Array.from({ length: 12 }, (_, i) => i);
const often = (n: number, what: string) => `${amount(n)} ${n === 1 ? what : `${what}s`}`;

/** The wallets that made the most with the coin. */
export function Traders({ mint, market, onPick }: { mint: string; market: Market | null; onPick: (wallet: string) => void }) {
  const traders = useTraders(mint);
  return (
    <div className="relative min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]">
      <div className={`${COLUMNS} sticky top-0 z-10 h-10 border-b border-white/10 bg-[#161618] text-[14px] text-white/60`}>
        <span>#</span>
        <span>Wallet</span>
        <span className="text-right max-md:hidden">Bought</span>
        <span className="text-right">Sold</span>
        <span className="text-right">Made</span>
        <span className="text-right max-md:hidden">Still holds</span>
        <span />
      </div>
      <ol>
        {traders
          ? traders.map((one, i) => {
              const tone = one.gained > 0 ? "text-up" : one.gained < 0 ? "text-down" : "text-white/60";
              // Coins that came by a transfer were not bought.
              const left = one.holds > 0 ? one.holds : null;
              return (
                <li key={one.address} className={`${COLUMNS} h-[54px] border-b border-white/[0.06] text-[15px] tabular-nums transition-colors hover:bg-white/[0.05]`}>
                  <span className="text-white/50">{i + 1}</span>
                  <span className="flex min-w-0 items-center gap-2">
                    <Wallet address={one.address} name={one.name} who={one.who} creator={one.address === market?.maker} onPick={onPick} />
                    {one.address !== market?.maker && <Marks of={one.marks.filter((mark) => mark !== "topPnl")} className="max-lg:hidden" />}
                  </span>
                  <Two className="max-md:hidden" top={dollars(one.bought)} under={one.buys ? often(one.buys, "buy") : "Got them sent"} />
                  <Two top={dollars(one.sold)} under={one.sells ? often(one.sells, "sell") : "Sold nothing"} />
                  <Two top={`${one.gained > 0 ? "+" : ""}${dollars(one.gained)}`} under={percent(one.gain)} tone={tone} />
                  <Two className="max-md:hidden" top={left === null ? "Nothing" : amount(left)} under={left === null || market?.price == null ? "" : dollars(left * market.price)} tone={left === null ? "font-normal text-white/45" : ""} />
                  <Look at={one.address} />
                </li>
              );
            })
          : BLANK.map((i) => (
              <li key={i} className={`${COLUMNS} h-[54px] border-b border-white/[0.06] text-[15px] text-white/25`}>
                <span>{i + 1}</span><span>-</span><span className="text-right max-md:hidden">-</span><span className="text-right">-</span><span className="text-right">-</span><span className="text-right max-md:hidden">-</span><span />
              </li>
            ))}
      </ol>
      {traders && !traders.length && <p className="px-6 py-14 text-center text-[16px] text-white/65">Nobody has made anything with it yet.</p>}
    </div>
  );
}

/** A figure with what it is made of under it. */
function Two({ top, under, tone = "", className = "" }: { top: string; under: string; tone?: string; className?: string }) {
  return (
    <span className={`min-w-0 text-right leading-[1.25] ${className}`}>
      <span className={`block truncate font-semibold ${tone}`}>{top}</span>
      <span className="block truncate text-[13px] text-white/50">{under}</span>
    </span>
  );
}
