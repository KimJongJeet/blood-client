"use client";

import { ArrowUpRight, CaretDown, GithubLogo, List, X, XLogo } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { usePathname, useSelectedLayoutSegment } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { HEART } from "@/lib/art";
import { useCoin } from "@/lib/coin";
import { BLOOD, CODE, type Entry, leaves, NODE, ON_X, OURS, TRADE } from "@/lib/pages";
import { CoinChip } from "./Coin";
import { Mark } from "./Mark";
import { OnX } from "./OnX";
import { Pixels } from "./Pixels";
import { WalletButton } from "./wallet/WalletButton";
import { Way } from "./Way";

const MAIN: Entry[] = [["/", "Swap"], ["/screener", "Screener"], ["/pools", "Pools"], ["/pulse", "Pulse"], ["/verify", "Verify"], ["/nodes", "Nodes"], ["/docs", "Docs"]];
const MORE: [string, Entry[]][] = [
  ["Look closer", [["/bank", "Blood bank"], ["/clients", "Blood count"], ["/reach", "Reach"], ["/record", "Signed record"]]],
  ["Build", [["/roadmap", "Roadmap"], ["/source", "Source"], ["/api/live", "Live feed"], [OURS, "GitHub"], [BLOOD, "Blood language"]]],
];
/** The square buttons beside the wallet. */
const TOOL = "grid h-11 shrink-0 place-items-center rounded-[11px] border border-white/15 text-white/85 transition-colors hover:border-accent/60 hover:bg-[#2b070c] hover:text-white";

export function Header() {
  const coin = useCoin();
  const path = usePathname();
  // Not the path: the screener's own address has another one for the same page.
  const here = `/${useSelectedLayoutSegment() ?? ""}`;
  // As wide as the page below it.
  const wrap = here === "/screener" ? "wrap !max-w-[1760px]" : "wrap";
  const [open, setOpen] = useState<"more" | "all" | null>(null);
  const bar = useRef<HTMLElement>(null);

  useEffect(() => setOpen(null), [path]);
  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => {
      if (event instanceof KeyboardEvent ? event.key === "Escape" : !bar.current?.contains(event.target as Node)) setOpen(null);
    };
    addEventListener("pointerdown", away);
    addEventListener("keydown", away);
    return () => {
      removeEventListener("pointerdown", away);
      removeEventListener("keydown", away);
    };
  }, [open]);

  return (
    <header ref={bar} className="sticky top-0 z-30 border-b border-white/12 bg-panel">
      <div className={`${wrap} flex h-[72px] items-center gap-3 sm:gap-5 xl:gap-9`}>
        <Way href="/" aria-label="Blood Client" className="flex shrink-0 items-center gap-2.5">
          <Mark className="h-[50px] sm:h-[56px]" />
          {/* On a phone the coin needs the room: the name stands in two lines then. */}
          <span className={`font-display text-[23px] leading-none ${coin ? "max-sm:w-min max-sm:text-[19px] max-sm:leading-[1.05] max-[21.4rem]:hidden" : "max-[22.9rem]:text-[19px] max-[21rem]:hidden"}`}>Blood Client</span>
        </Way>

        <nav aria-label="Main" className={`flex h-full items-center whitespace-nowrap text-base font-[550] ${coin ? "gap-4 max-xl:hidden" : "gap-4 max-lg:hidden xl:gap-6"}`}>
          {MAIN.map(([href, name]) => {
            const active = here === href;
            if (href === "/pulse") {
              return (
                <Way key={href} href={href} aria-current={active ? "page" : undefined} className={`group flex h-9 items-center gap-2 rounded-[11px] px-3.5 transition-colors ${active ? "bg-blood text-white" : "bg-[#2b070c] text-accent hover:bg-[#450b13] hover:text-white"}`}>
                  <Pixels art={HEART} className="h-[15px] w-4 animate-throb motion-reduce:animate-none" /> {name}
                </Way>
              );
            }
            return (
              <Way key={href} href={href} aria-current={active ? "page" : undefined} className={`relative flex h-full items-center transition-colors ${active ? "text-accent" : "text-white/85 hover:text-white"}`}>
                {name}
                {active && <span className="absolute inset-x-0 bottom-3 h-[3px] bg-accent" />}
              </Way>
            );
          })}
          <div className="relative flex h-full items-center">
            <button type="button" onClick={() => setOpen(open === "more" ? null : "more")} aria-expanded={open === "more"} className={`flex h-full items-center gap-1.5 transition-colors ${open === "more" ? "text-white" : "text-white/85 hover:text-white"}`}>
              More <CaretDown size={14} weight="bold" className={`transition-transform duration-200 ${open === "more" ? "rotate-180" : ""}`} />
            </button>
            <AnimatePresence>
              {open === "more" && (
                <motion.div
                  initial={{ opacity: 0, y: -8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.18, ease: "easeOut" }}
                  className="card absolute -right-10 top-[calc(100%-4px)] grid w-[440px] grid-cols-2 gap-6 p-6 shadow-[0_30px_60px_rgba(0,0,0,0.7)]"
                >
                  {MORE.map(([name, entries]) => (
                    <div key={name}>
                      <p className="text-[15px] text-white/55">{name}</p>
                      <ul className="mt-2">{entries.map((entry) => <li key={entry[0]}><Line entry={entry} here={here} /></li>)}</ul>
                    </div>
                  ))}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </nav>

        {/* The coin takes the place of the words beside the GitHub mark, and some room from the others. */}
        <div className="ml-auto flex min-w-0 items-center gap-2">
          {coin && <CoinChip />}
          <a href={OURS} target="_blank" rel="noreferrer" className={`${TOOL} min-w-11 grid-flow-col gap-2 px-2.5 text-[15px] font-semibold max-sm:hidden`}>
            <GithubLogo size={21} weight="fill" /> <span className={coin ? "sr-only" : "max-[78rem]:sr-only"}>Blood Client on GitHub</span>
          </a>
          {ON_X && (
            <a href={ON_X} target="_blank" rel="noreferrer" aria-label="Blood Client on X" className={`${TOOL} w-11 ${coin ? "max-[82.5rem]:hidden" : "max-[72rem]:hidden"}`}>
              <XLogo size={20} weight="bold" />
            </a>
          )}
          <WalletButton brief={coin !== null} />
          <button type="button" onClick={() => setOpen(open === "all" ? null : "all")} aria-expanded={open === "all"} aria-label="Menu" className={`${TOOL} w-11 ${coin ? "xl:hidden" : "lg:hidden"}`}>
            {open === "all" ? <X size={22} /> : <List size={22} />}
          </button>
        </div>
      </div>
      <AnimatePresence>
        {open === "all" && (
          <motion.nav aria-label="All pages" initial={{ height: 0 }} animate={{ height: "auto" }} exit={{ height: 0 }} transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }} className={`overflow-hidden border-t border-white/10 ${coin ? "xl:hidden" : "lg:hidden"}`}>
            <ul className={`${wrap} grid grid-cols-2 gap-x-6 py-4`}>
              {[...TRADE, ...NODE, ...CODE].map((entry) => <li key={entry[0]}><Line entry={entry} here={here} /></li>)}
              {ON_X && <li><OnX /></li>}
            </ul>
          </motion.nav>
        )}
      </AnimatePresence>
    </header>
  );
}

/** A line of a menu. */
function Line({ entry: [href, name], here }: { entry: Entry; here: string }) {
  const look = `flex min-h-11 items-center gap-1.5 text-[17px] transition-colors ${here === href ? "text-accent" : "text-white/85 hover:text-white"}`;
  if (leaves(href)) return <a href={href} target="_blank" rel="noreferrer" className={look}>{name} <ArrowUpRight size={16} /></a>;
  return <Way href={href} className={look}>{name}</Way>;
}
