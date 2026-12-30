"use client";

import { ArrowUpRight } from "@phosphor-icons/react";
import { type RefObject, useState } from "react";
import type { Bank } from "@/lib/bank-types";
import { elsewhere } from "@/lib/block";
import { short, span } from "@/lib/format";
import { Belt } from "../Belt";
import { Button } from "../Button";
import { coins, dollars, listed, ticker, unit } from "./figures";

export type Tab = "buys" | "claims";

const TABS: [Tab, string][] = [["buys", "Buys"], ["claims", "Collected fees"]];
const ROW = 79;
const FIRST = 8;

/** Every buy and every collection, newest first. Each row leads to its transaction. */
export function Ledger({ bank, tab, onTab, place }: { bank: Bank; tab: Tab; onTab: (tab: Tab) => void; place: RefObject<HTMLElement | null> }) {
  const [room, setRoom] = useState(FIRST);
  const buys = tab === "buys";
  const all = buys ? bank.buys : bank.claims;
  const shown = Math.min(room, all.length);
  // The bars compare the rows that are in sight: beside the very first buy, all others would be nothing.
  const most = Math.max(...all.slice(0, shown).map((row) => (buys ? row[3] ?? 0 : row[2])), 0) || 1;
  const columns = `grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 px-5 sm:px-8 ${buys ? "lg:grid-cols-[1.1fr_1.7fr_1fr_1.1fr_24px]" : "lg:grid-cols-[1.1fr_1.7fr_1.1fr_24px]"}`;

  return (
    <section ref={place} className="card scroll-mt-24 overflow-hidden">
      <div className="flex items-center justify-between gap-x-6 border-b border-white/10 px-5 sm:px-8">
        <div role="tablist" aria-label="Transactions" className="flex gap-x-6 sm:gap-x-8">
          {TABS.map(([id, name]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => { onTab(id); setRoom(FIRST); }} className={`relative flex h-[64px] items-center whitespace-nowrap text-[18px] font-semibold transition-colors ${tab === id ? "text-white" : "text-white/60 hover:text-white"}`}>
              {name}
              {tab === id && <span className="absolute inset-x-0 bottom-0 h-[3px] rounded-t-full bg-blood" />}
            </button>
          ))}
        </div>
        {bank.wallet && <a href={elsewhere("address", bank.wallet)} target="_blank" rel="noreferrer" className="group flex items-center gap-2 whitespace-nowrap text-[17px] font-semibold text-accent transition-colors hover:text-white">
          <span className="max-sm:hidden">The bank's wallet</span><span className="sm:hidden">Wallet</span> <ArrowUpRight size={18} weight="bold" className="transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
        </a>}
      </div>
      <div className={`${columns} h-[46px] bg-white/[0.045] text-[16px] text-white/60`}>
        <span>{buys ? "Bought" : "Collected"}</span>
        <span className="max-lg:hidden">When</span>
        {buys && <span className="max-lg:hidden">Price of one</span>}
        <span className="max-lg:text-right">{buys ? "Spent" : "Transaction"}</span>
      </div>
      <div style={{ height: Math.max(shown, 1) * ROW }} className="overflow-hidden">
        <Belt key={tab} top={all[0]?.[0]}>
          {all.slice(0, room + 1).map(([signature, at, first, second]) => {
            const [size, price] = buys ? [second ?? 0, (first * bank.usd) / (second || 1)] : [first, 0];
            return (
              <li key={signature} className="border-t border-white/10 first:border-t-0" style={{ height: ROW }}>
                <a href={elsewhere("tx", signature)} target="_blank" rel="noreferrer" className={`${columns} group h-full text-[17px] tabular-nums transition-colors hover:bg-blood/12`}>
                  <span className="min-w-0">
                    <span className="block truncate text-[18px] font-semibold">{buys ? `${coins(size)} ${ticker(bank)}` : `${listed(size)}${unit(bank)}`}</span>
                    <span className="mt-0.5 block text-[15px] text-white/60 lg:hidden">{span((bank.at - at) / 1000)} ago</span>
                  </span>
                  <span className="flex items-center gap-5 max-lg:hidden">
                    <span className="w-[130px] shrink-0 text-white/75">{span((bank.at - at) / 1000)} ago</span>
                    <span className="mr-8 h-2 flex-1 overflow-hidden rounded-full bg-white/10" aria-hidden>
                      <span className="block h-full rounded-full bg-blood" style={{ width: `${(size / most) * 100}%` }} />
                    </span>
                  </span>
                  {buys && <span className="text-white/75 max-lg:hidden">{tiny(price)}</span>}
                  <span className="max-lg:text-right">
                    {buys ? <><span className="font-semibold">{listed(first)}{unit(bank)}</span><span className="mt-0.5 block text-[15px] text-white/60 lg:hidden">{dollars(first * bank.usd)}</span></> : <span className="text-white/75">{short(signature, 5)}</span>}
                  </span>
                  <ArrowUpRight size={22} className="text-white/50 transition-[transform,color] group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-white max-lg:hidden" />
                </a>
              </li>
            );
          })}
          {!all.length && <li className="grid place-items-center text-[17px] text-white/65" style={{ height: ROW }}>{buys ? "The first buy is still filling up." : "The first fee is still on its way."}</li>}
        </Belt>
      </div>
      {all.length > room && (
        <div className="flex justify-center border-t border-white/10 py-4">
          <Button look="quiet" onClick={() => setRoom(room + 20)}>Show more</Button>
        </div>
      )}
    </section>
  );
}

/** A price with a crowd of zeros, down to its first three figures. */
const tiny = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumSignificantDigits: 3, maximumSignificantDigits: 3 });
