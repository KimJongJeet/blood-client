"use client";

import { Drop, Fire, Lock, Robot, Vault } from "@phosphor-icons/react";
import { useState } from "react";
import { part } from "@/lib/forensics/words";
import { short } from "@/lib/format";
import { APART, type Apart, lockSays, NAMELESS, type Page, PARTS, type Past, priceOf, type Spread } from "@/lib/holders-read";
import type { Market } from "@/lib/market";
import { dollars } from "@/lib/money";
import { many } from "../parts";

type Name = keyof Spread;
const hatched = (dark: string, light: string) => `repeating-linear-gradient(135deg, ${dark} 0 3px, ${light} 3px 6px)`;
/** The deeper the red, the fewer hands. What belongs to nobody is hatched. */
const LOOK: Record<Name, { name: string; says: string; ink: string }> = {
  top10: { name: "Top 10", says: "The 10 largest", ink: "#c21d28" },
  top50: { name: "11–50", says: "Places 11 to 50", ink: "#83161e" },
  top100: { name: "51–100", says: "Places 51 to 100", ink: "#531116" },
  rest: { name: "Others", says: "Everybody else", ink: "#2b2b2f" },
  exchanges: { name: "Exchanges", says: "With exchanges and services", ink: hatched("#1c2038", "#262b4a") },
  programs: { name: "Programs", says: "With programs", ink: hatched("#1e1e22", "#2a2a30") },
  pools: { name: "Pools", says: "In pools", ink: hatched("#17282b", "#1d3237") },
  agent: { name: "Mayhem agent", says: "With pump.fun's own agent, which trades along,", ink: hatched("#1d2a1e", "#253627") },
  locked: { name: "Locked", says: "Locked or burned", ink: hatched("#262229", "#322c37") },
};
const SIGN = { pool: Drop, lock: Lock, burn: Fire, agent: Robot, exchange: Vault, program: Vault };

/** What belongs to no person, by its names and the largest first. Of a lock it counts as well until when it holds, and what has no name
 *  stands there with its address. */
function byName(apart: readonly Apart[], supply: number) {
  const now = Date.now();
  const sums = new Map<string, { kind: Apart["kind"]; name: string; says: string | null; share: number }>();
  for (const { address, kind, name, coins, lock } of apart) {
    const says = lock ? lockSays(lock, now) : NAMELESS.includes(name) ? short(address, 4) : null;
    const one = sums.get(`${name} ${says}`) ?? { kind, name, says, share: 0 };
    sums.set(`${name} ${says}`, { ...one, share: one.share + (coins / supply) * 100 });
  }
  return [...sums.values()].filter(({ share }) => share >= 0.005).sort((a, b) => b.share - a.share).slice(0, 6);
}

/** How many hold the coin, how that has moved, and how the supply is spread over them. `lost`: nobody can tell that right now. */
export function Head({ page, market, lost }: { page: Page | null; market: Market | null; lost: boolean }) {
  const [at, setAt] = useState<Name | null>(null);
  // The market has the number of the list, and until that has come nobody is not nobody yet.
  const count = page ? (market?.holders ?? page.count) : market?.holders || null;
  // An answer that the browser has kept may be older than one of them.
  const parts = page ? PARTS.filter((name) => page.spread[name]?.share >= 0.05) : [];
  const upTo = (n: number) => parts.slice(0, n).reduce((sum, name) => sum + page!.spread[name].share, 0);
  const atLeast = page?.count != null && !page.exact;
  const gone = lost && !page;
  if (gone && count === null) return null;
  return (
    <div className="flex h-[36px] items-center gap-x-4 px-3 max-md:h-auto max-md:flex-col max-md:items-stretch max-md:gap-y-1.5 max-md:py-2">
      {count !== null && (
        <p className="flex shrink-0 items-baseline gap-1.5">
          <span className="text-[19px] font-semibold leading-none tabular-nums tracking-tight">{count.toLocaleString("en-US")}{atLeast ? "+" : ""}</span>
          <span className="text-[13px] text-white/60">{count === 1 && !atLeast ? "holder" : "holders"}</span>
          {page && <Moved {...page.past} />}
        </p>
      )}
      <div className="flex h-[24px] min-w-0 flex-1 gap-px max-md:flex-none" onPointerLeave={() => setAt(null)}>
        {!page && !gone && <span className="flex-1 bg-white/[0.06]" />}
        {page &&
          parts.map((name, i) => {
            const { share } = page.spread[name];
            return (
              <div key={name} className="relative min-w-[4px] transition-[flex-grow] duration-300" style={{ flexGrow: share, flexBasis: 0 }}>
                <button
                  type="button"
                  onPointerEnter={() => setAt(name)}
                  onFocus={() => setAt(name)}
                  onBlur={() => setAt(null)}
                  onClick={() => setAt(name)}
                  aria-label={`${LOOK[name].says}: ${part(share)} of the supply`}
                  className={`@container block size-full cursor-default overflow-hidden transition-opacity duration-200 focus-visible:-outline-offset-2 ${at && at !== name ? "opacity-45" : ""}`}
                  style={{ background: LOOK[name].ink }}
                >
                  <span className="flex h-full items-center justify-center gap-1.5 whitespace-nowrap text-[13px] tabular-nums">
                    <span className="hidden text-white/70 @min-[98px]:inline">{LOOK[name].name}</span>
                    <span className="hidden font-semibold text-white @min-[42px]:inline">{part(share)}</span>
                  </span>
                </button>
                {at === name && <Says name={name} page={page} price={priceOf(market)} right={upTo(i) + share / 2 > upTo(parts.length) / 2} />}
              </div>
            );
          })}
      </div>
    </div>
  );
}

/** What stands behind a part of the bar. */
function Says({ name, page, price, right }: { name: Name; page: Page; price: number | null; right: boolean }) {
  const { wallets, share } = page.spread[name];
  const kinds: readonly string[] = (name in APART && name !== "agent" && APART[name as keyof typeof APART]) || [];
  const apart = byName(page.apart.filter(({ kind }) => kinds.includes(kind)), page.supply);
  return (
    <div role="tooltip" className={`pointer-events-none absolute top-[calc(100%+6px)] z-30 w-max rounded-[7px] border border-white/15 bg-[#1a1a1d] px-3 py-2 text-[13px] leading-[20px] shadow-[0_10px_30px_rgb(0_0_0/0.6)] ${right ? "right-0" : "left-0"}`}>
      <p className="text-white/65">
        {LOOK[name].says} <b className="font-semibold tabular-nums text-white">{part(share)}</b>
        {price !== null && <> worth <b className="font-semibold tabular-nums text-white">{dollars((share / 100) * page.supply * price)}</b></>}
        {name === "rest" && wallets > 0 && <>, {many(wallets)} wallets</>}
      </p>
      {apart.map(({ kind, name, says, share }) => {
        const Sign = SIGN[kind];
        return (
          <p key={`${name} ${says}`} className="flex items-center gap-1.5 text-white/85">
            <Sign size={13} weight="fill" aria-hidden className="text-white/45" />
            {says ?? name}
            {says && <span className="text-white/50">{name}</span>}
            <span className="ml-auto pl-5 font-semibold tabular-nums">{part(share)}</span>
          </p>
        );
      })}
    </div>
  );
}

/** How many more or fewer there are than an hour and a day ago, if somebody has counted them then. */
function Moved({ hour, day }: Past) {
  return ([["1h", hour], ["24h", day]] as const).map(([stretch, more]) =>
    more === null ? null : (
      <span key={stretch} className="ml-1 text-[13px]">
        <span className={`font-medium tabular-nums ${more === 0 ? "text-white/70" : more > 0 ? "text-up" : "text-down"}`}>{more > 0 ? "+" : ""}{many(more)}</span> <span className="text-white/45">{stretch}</span>
      </span>
    ),
  );
}
