"use client";

import { ArrowUpRight, Broadcast, CaretDown, GithubLogo, List, X, XLogo } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { usePathname, useSelectedLayoutSegment } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { HEART } from "@/lib/art";
import { useCoin } from "@/lib/coin";
import { count } from "@/lib/format";
import { BLOOD, CODE, type Entry, leaves, NODE, ON_X, OURS, TRADE } from "@/lib/pages";
import { useWalletTracker } from "@/lib/use-wallet-tracker";
import { toggleWalletTracker } from "@/lib/wallet-tracker";
import { CoinChip } from "./Coin";
import { Mark } from "./Mark";
import { OnX } from "./OnX";
import { Pixels } from "./Pixels";
import { RpcNavButton } from "./RpcNavButton";
import { WalletButton } from "./wallet/WalletButton";
import { Way } from "./Way";

const MAIN: Entry[] = [
  ["/", "Swap"],
  ["/screener", "Screener"],
  ["/pools", "Pools"],
  ["/explorer", "Explorer"],
  ["/rpc", "RPC"],
  ["/docs", "Docs"],
];
const MORE: [string, Entry[]][] = [
  [
    "Look closer",
    [
      ["/physics", "Physics"],
      ["/shreds", "Shreds"],
      ["/race", "Slot race"],
      ["/alpenglow", "Alpenglow"],
      ["/pulse", "Pulse"],
      ["/verify", "Verify"],
      ["/nodes", "Nodes"],
      ["/bank", "Blood bank"],
      ["/clients", "Blood count"],
      ["/reach", "Reach"],
      ["/record", "Signed record"],
    ],
  ],
  [
    "Build",
    [
      ["/verify-rpc", "Verify RPC"],
      ["/zk", "ZK Observatory"],
      ["/trace", "sBPF Trace"],
      ["/studio", "Blood Studio"],
      ["/roadmap", "Roadmap"],
      ["/source", "Source"],
      ["/api/live", "Live feed"],
      [OURS, "GitHub"],
      [BLOOD, "Blood language"],
    ],
  ],
];
/** The square buttons beside the wallet. */
const TOOL = "grid h-9 shrink-0 place-items-center rounded-[10px] border border-white/15 text-white/85 transition-colors hover:border-accent/60 hover:bg-[#2b070c] hover:text-white";

export function Header() {
  const coin = useCoin();
  const path = usePathname();
  // Not the path: the screener's own address has another one for the same page.
  const here = `/${useSelectedLayoutSegment() ?? ""}`;
  const inMore = MORE.some(([, entries]) => entries.some(([href]) => href === here));
  const [open, setOpen] = useState<"more" | "all" | null>(null);
  const bar = useRef<HTMLElement>(null);
  const { wallets: trackedWallets, unreadCount, connected: trackerConnected } = useWalletTracker();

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
      <div className="mx-auto flex h-[60px] w-full max-w-[1600px] items-center gap-3 px-3.5 sm:gap-5 sm:px-5 xl:gap-6 2xl:gap-8">
        <Way href="/" aria-label="Blood Client" className="flex shrink-0 items-center gap-2.5">
          <Mark className="h-[40px] sm:h-[44px]" />
          <span className={`whitespace-nowrap font-display text-[20px] leading-none sm:text-[21px] ${coin ? "max-sm:text-[17px] max-[21.4rem]:hidden" : "max-[22.9rem]:text-[18px] max-[21rem]:hidden"}`}>Blood Client</span>
        </Way>

        <nav aria-label="Main" className={`flex h-full items-center whitespace-nowrap font-[550] ${coin ? "gap-2.5 text-[15px] max-xl:hidden xl:gap-3 min-[90rem]:gap-4 2xl:gap-5 2xl:text-base" : "gap-2.5 text-[15px] max-lg:hidden xl:gap-4 2xl:gap-5 xl:text-base"}`}>
          {MAIN.map(([href, name]) => {
            const active = here === href;
            if (href === "/rpc") return <RpcNavButton key={href} active={active} variant="desktop" />;
            return (
              <Way
                key={href}
                href={href}
                aria-current={active ? "page" : undefined}
                className={`relative flex h-full items-center gap-1.5 transition-colors ${active ? "text-accent" : "text-white/85 hover:text-white"}`}
              >
                {href === "/pulse" && <Pixels art={HEART} className="h-[15px] w-4 animate-throb motion-reduce:animate-none" />}
                {name}
                {active && <span className="absolute inset-x-0 bottom-2 h-[3px] bg-accent" />}
              </Way>
            );
          })}
          <div className="relative flex h-full items-center">
            <button type="button" onClick={() => setOpen(open === "more" ? null : "more")} aria-expanded={open === "more"} className={`flex h-full items-center gap-1.5 transition-colors ${inMore ? "text-accent" : open === "more" ? "text-white" : "text-white/85 hover:text-white"}`}>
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
          <button
            type="button"
            data-tracker-trigger="true"
            onClick={toggleWalletTracker}
            title="Live Wallet Tracker (Blood Geyser WS)"
            aria-label={
              unreadCount > 0
                ? `Wallet Tracker, ${unreadCount} unread alerts`
                : `Wallet Tracker, ${trackedWallets.length} tracked`
            }
            className={`${TOOL} min-w-9 grid-flow-col gap-1.5 px-2.5 text-[13px] font-semibold ${
              unreadCount > 0 ? "" : "max-sm:hidden"
            }`}
          >
            <Broadcast
              size={16}
              weight={trackerConnected && trackedWallets.length > 0 ? "fill" : "bold"}
              className={trackerConnected && trackedWallets.length > 0 ? "text-accent" : "text-white/75"}
              aria-hidden
            />
            <span className={coin ? "max-2xl:sr-only" : "max-md:sr-only"}>Tracker</span>
            {trackedWallets.length > 0 && (
              <span className="font-mono text-[11.5px] font-medium tabular-nums text-white/60">
                {count(trackedWallets.length)}
              </span>
            )}
            {unreadCount > 0 && (
              <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-accent" />
            )}
          </button>
          <a href={OURS} target="_blank" rel="noreferrer" className={`${TOOL} min-w-9 grid-flow-col gap-2 px-2.5 text-[14px] font-semibold max-sm:hidden`}>
            <GithubLogo size={19} weight="fill" /> <span className={coin ? "sr-only" : "max-[86rem]:sr-only"}>Blood Client on GitHub</span>
          </a>
          {ON_X && (
            <a href={ON_X} target="_blank" rel="noreferrer" aria-label="Blood Client on X" className={`${TOOL} w-9 ${coin ? "max-[82.5rem]:hidden" : "max-[72rem]:hidden"}`}>
              <XLogo size={18} weight="bold" />
            </a>
          )}
          <WalletButton brief={coin !== null} />
          <button type="button" onClick={() => setOpen(open === "all" ? null : "all")} aria-expanded={open === "all"} aria-label="Menu" className={`${TOOL} w-9 ${coin ? "xl:hidden" : "lg:hidden"}`}>
            {open === "all" ? <X size={20} /> : <List size={20} />}
          </button>
        </div>
      </div>
      <AnimatePresence>
        {open === "all" && (
          <motion.nav aria-label="All pages" initial={{ height: 0 }} animate={{ height: "auto" }} exit={{ height: 0 }} transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }} className={`overflow-hidden border-t border-white/10 ${coin ? "xl:hidden" : "lg:hidden"}`}>
            <ul className="mx-auto grid w-full max-w-[1600px] grid-cols-2 gap-x-6 px-3.5 py-4 sm:px-5">
              <li className="col-span-2 mb-2 flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <RpcNavButton active={here === "/rpc"} variant="mobile" />
                </div>
                <button
                  type="button"
                  data-tracker-trigger="true"
                  onClick={() => {
                    setOpen(null);
                    toggleWalletTracker();
                  }}
                  className="inline-flex h-11 shrink-0 items-center gap-2 rounded-[10px] border border-white/15 bg-white/[0.03] px-3.5 text-[14px] font-semibold text-bone transition-colors hover:border-accent/60 hover:bg-[#2b070c]"
                >
                  <Broadcast
                    size={16}
                    weight={trackerConnected && trackedWallets.length > 0 ? "fill" : "bold"}
                    className={trackerConnected && trackedWallets.length > 0 ? "text-accent" : "text-white/75"}
                    aria-hidden
                  />
                  <span>Tracker</span>
                  {trackedWallets.length > 0 && (
                    <span className="font-mono text-[12px] font-medium tabular-nums text-white/60">
                      {count(trackedWallets.length)}
                    </span>
                  )}
                </button>
              </li>
              {[
                ...TRADE,
                ...NODE,
                ...CODE,
                ...MORE.flatMap(([, entries]) => entries),
              ]
                .filter(([href], idx, arr) => href !== "/rpc" && arr.findIndex(([h]) => h === href) === idx)
                .map((entry) => (
                  <li key={entry[0]}>
                    <Line entry={entry} here={here} />
                  </li>
                ))}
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
  return (
    <Way href={href} className={look}>
      {href === "/pulse" && <Pixels art={HEART} className="h-[15px] w-4 animate-throb motion-reduce:animate-none" />}
      {name}
    </Way>
  );
}
