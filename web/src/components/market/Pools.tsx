"use client";

import { Check, Copy } from "@phosphor-icons/react";
import { plain, short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { age, amount, dollars } from "@/lib/money";
import type { Pools as All } from "@/lib/more-read";
import { SolMark, UsdcMark, VenueMark } from "../icons/BrandIcons";
import { Change, Look, Quiet, useCopy, useNow } from "./parts";

const COLUMNS = "grid items-center gap-x-2 px-3 sm:gap-x-3 sm:px-4 grid-cols-[minmax(0,1fr)_76px_76px_34px] md:grid-cols-[minmax(150px,1.15fr)_minmax(0,0.9fr)_minmax(0,0.9fr)_64px_72px_52px_122px_34px]";
const BLANK = Array.from({ length: 6 }, (_, i) => i);

/** Every pool the coin is traded in, the deepest first. */
export function Pools({ all, market }: { all: All | null; market: Market | null }) {
  const now = useNow();
  const symbol = plain(market?.symbol ?? "", 14) || "Coin";
  const most = Math.max(...(all?.pools ?? []).map(({ liquidity }) => liquidity), 1);
  return (
    <div className="relative min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]">
      <div className={`${COLUMNS} sticky top-0 z-10 h-10 border-b border-white/10 bg-[#161618] text-[14px] text-white/60`}>
        <span>Pool</span>
        <span className="text-right">Liquidity</span>
        <span className="text-right">Volume<span className="max-md:hidden"> 24h</span></span>
        <span className="text-right max-md:hidden">Trades</span>
        <span className="text-right max-md:hidden">24h</span>
        <span className="text-right max-md:hidden">Age</span>
        <span className="pl-2 max-md:hidden">Address</span>
        <span />
      </div>
      <ul>
        {all
          ? all.pools.map(({ address, dex, against, liquidity, volume, trades, change, made }) => {
              const quote = against.toUpperCase();
              const quoteMark =
                quote === "SOL" ? (
                  <SolMark size={11} className="inline-block shrink-0" />
                ) : quote === "USDC" ? (
                  <UsdcMark size={11} className="inline-block shrink-0" />
                ) : null;
              return (
                <li key={address} className="relative border-b border-white/[0.06]">
                  <span aria-hidden className="absolute inset-y-0 left-0 bg-blood/[0.13]" style={{ width: `${(liquidity / most) * 100}%` }} />
                  <div className={`${COLUMNS} relative h-[54px] text-[15px] tabular-nums transition-colors hover:bg-white/[0.05]`}>
                    <span className="flex min-w-0 items-center gap-2 sm:gap-2.5">
                      <VenueMark venue={dex} size={18} className="shrink-0" />
                      <span className="min-w-0 leading-[1.25]">
                        <span className="flex min-w-0 items-center gap-1 font-semibold">
                          <span className="truncate">{symbol}</span>
                          <span className="inline-flex shrink-0 items-center gap-1 font-normal text-white/60">
                            <span>/</span>
                            {quoteMark}
                            <span>{against}</span>
                          </span>
                        </span>
                        <span className="block truncate text-[13px] text-white/55">{dex}</span>
                      </span>
                    </span>
                    <span className="truncate text-right font-semibold">{dollars(liquidity)}</span>
                    <span className="truncate text-right"><Quiet>{dollars(volume)}</Quiet></span>
                    <span className="truncate text-right max-md:hidden"><Quiet>{amount(trades)}</Quiet></span>
                    <Change of={change} className="truncate text-right max-md:hidden" />
                    <span className="text-right text-white/65 max-md:hidden"><Quiet>{made === null ? "-" : age((now - made) / 1000)}</Quiet></span>
                    <Address of={address} />
                    <Look at={address} />
                  </div>
                </li>
              );
            })
          : BLANK.map((i) => (
              <li key={i} className={`${COLUMNS} h-[54px] border-b border-white/[0.06] text-[15px] text-white/25`}>
                <span>-</span><span className="text-right">-</span><span className="text-right">-</span><span className="text-right max-md:hidden">-</span><span className="text-right max-md:hidden">-</span><span className="text-right max-md:hidden">-</span><span className="pl-2 max-md:hidden">-</span><span />
              </li>
            ))}
      </ul>
      {all && !all.pools.length && <p className="px-6 py-14 text-center text-[16px] text-white/65">No pool of it is known yet.</p>}
    </div>
  );
}

function Address({ of }: { of: string }) {
  const [copied, copy] = useCopy(of);
  return (
    <button type="button" onClick={copy} aria-label={copied ? "Copied" : `Copy the address of the pool, ${of}`} className={`flex h-[34px] items-center gap-2 rounded-[9px] px-2 transition-colors hover:bg-white/10 max-md:hidden ${copied ? "text-accent" : "text-white/75 hover:text-white"}`}>
      <span className="font-mono text-[14px]">{short(of, 4)}</span>
      {copied ? <Check size={15} weight="bold" /> : <Copy size={15} weight="bold" />}
    </button>
  );
}
