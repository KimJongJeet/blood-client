"use client";

import { ArrowUpRight } from "@phosphor-icons/react";
import { usePathname } from "next/navigation";
import { CODE, leaves, NODE, TRADE } from "@/lib/pages";
import { CoinAddress } from "./Coin";
import { Blood } from "./Glass";
import { Mark } from "./Mark";
import { OnX } from "./OnX";
import { Way } from "./Way";

const COIN_TERMINAL_PATH = /^\/(?:screener\/)?[1-9A-HJ-NP-Za-km-z]{32,44}\/?$/;

/** The page ends in blood. Not /pools: it is one window high, and nothing comes after it. */
export function Footer() {
  const pathname = usePathname();
  if (pathname === "/pools") return null;
  const isCoinTerminal = pathname ? COIN_TERMINAL_PATH.test(pathname) : false;

  return (
    <footer className={isCoinTerminal ? "mt-20 xl:hidden" : "mt-20"}>
      <div aria-hidden className="relative h-24 overflow-hidden"><Blood share={1} rest={4} foot={1} /></div>
      <div className="bg-[#12050a]">
        <div className="wrap grid grid-cols-2 gap-x-8 gap-y-10 pb-14 pt-6 sm:grid-cols-3 lg:grid-cols-[1.6fr_1fr_1fr_1fr]">
          <div className="col-span-2 sm:col-span-3 lg:col-span-1">
            <p className="flex items-center gap-3">
              <Mark className="h-[68px]" /> <span className="font-display text-[25px] leading-[1.13]">Blood Client</span>
            </p>
            <p className="mt-4 max-w-[26ch] text-[17px] leading-relaxed text-white/75">A Solana node and an AMM, written in Blood, Anomaly's language.</p>
            <OnX className="mt-3" />
            <CoinAddress />
          </div>
          {([["Trade", TRADE], ["The node", NODE], ["The code", CODE]] as const).map(([name, entries]) => (
            <div key={name}>
              <p className="text-[17px] font-[650]">{name}</p>
              <ul className="mt-2">
                {entries.map(([href, label]) => {
                  const look = "flex min-h-9 w-fit items-center gap-1.5 text-[16px] text-white/75 transition-colors hover:text-white";
                  return (
                    <li key={href}>
                      {leaves(href) ? <a href={href} target="_blank" rel="noreferrer" className={look}>{label} <ArrowUpRight size={15} /></a> : <Way href={href} className={look}>{label}</Way>}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      </div>
    </footer>
  );
}
