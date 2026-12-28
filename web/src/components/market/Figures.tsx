"use client";

import { useState } from "react";
import { type Frame, FRAMES, type Market } from "@/lib/market";
import { dollars } from "@/lib/money";
import { useBanner } from "@/lib/more";
import type { Pools } from "@/lib/more-read";
import { Change, many, Price, Quiet, safe, Tick } from "./parts";

/** What the coin costs and what is traded, in one column. */
export function Figures({ market, pools, sol }: { market: Market | null; pools: Pools | null; sol: number | null }) {
  const [frame, setFrame] = useState<Frame>("24h");
  const stats = market?.stats[frame] ?? null;
  const own = useBanner(market && !market.banner ? market.mint : null);
  const banner = safe(market?.banner ?? own);
  const people = pools?.people[frame];
  return (
    <section aria-label="Figures" className="card overflow-hidden">
      {banner && <Wide key={banner} url={banner} />}
      <dl className="grid grid-cols-2 gap-px bg-white/10">
        <Cell name="Price in dollars"><Tick value={market?.price}><Price of={market?.price} /></Tick></Cell>
        <Cell name="Price in SOL"><Price of={market?.price != null && sol ? market.price / sol : null} sign="" /></Cell>
      </dl>
      <dl className="mt-px grid grid-cols-3 gap-px bg-white/10">
        <Cell name="Liquidity"><Quiet>{dollars(pools?.liquidity ?? market?.liquidity)}</Quiet></Cell>
        <Cell name="Market cap"><Quiet>{dollars(market?.cap)}</Quiet></Cell>
        <Cell name="Fully diluted"><Quiet>{dollars(market?.fdv)}</Quiet></Cell>
      </dl>

      <div role="group" aria-label="Stretch of time" className="grid grid-cols-4 gap-px border-y border-white/10 bg-white/10">
        {FRAMES.map((one) => (
          <button key={one} type="button" aria-pressed={one === frame} onClick={() => setFrame(one)} className={`relative py-2 text-center transition-colors focus-visible:-outline-offset-2 ${one === frame ? "bg-[#1d1d20]" : "bg-panel hover:bg-well"}`}>
            <span className={`block text-[14px] ${one === frame ? "font-semibold text-white" : "text-white/60"}`}>{one}</span>
            <Change of={market?.stats[one].change} className="mt-0.5 block text-[15px] font-semibold" />
            {one === frame && <span aria-hidden className="absolute inset-x-0 bottom-0 h-[3px] bg-blood" />}
          </button>
        ))}
      </div>

      <div className="grid gap-3.5 px-4 py-3.5">
        <Versus name="Transactions" all={many(stats && stats.buys + stats.sells)} sides={[["Buys", stats?.buys, many(stats?.buys)], ["Sells", stats?.sells, many(stats?.sells)]]} />
        <Versus name="Volume" all={dollars(stats && stats.bought + stats.sold)} sides={[["Bought", stats?.bought, dollars(stats?.bought)], ["Sold", stats?.sold, dollars(stats?.sold)]]} />
        <Versus name="Traders" all={many(people?.traders ?? stats?.traders)} sides={[["Buyers", people?.buyers, many(people?.buyers)], ["Sellers", people?.sellers, many(people?.sellers)]]} />
      </div>
    </section>
  );
}

/** The wide picture a coin has given itself. One that does not load takes no room. */
function Wide({ url }: { url: string }) {
  const [state, setState] = useState<"wait" | "there" | "gone">("wait");
  if (state === "gone") return null;
  return (
    <div className="aspect-[3/1] overflow-hidden border-b border-white/10 bg-well">
      <img src={url} alt="" referrerPolicy="no-referrer" onLoad={() => setState("there")} onError={() => setState("gone")} className={`size-full object-cover transition-opacity duration-300 ${state === "there" ? "" : "opacity-0"}`} />
    </div>
  );
}

function Cell({ name, children }: { name: string; children: React.ReactNode }) {
  return (
    <div className="bg-panel px-2 py-2.5 text-center">
      <dt className="text-[14px] text-white/60">{name}</dt>
      <dd className="mt-0.5 text-[18px] font-semibold leading-6 tabular-nums">{children}</dd>
    </div>
  );
}

type Side = [name: string, n: number | null | undefined, text: string];

/** One side against the other: both numbers, and a bar that is split between them. */
function Versus({ name, all, sides: [left, right] }: { name: string; all: string; sides: [Side, Side] }) {
  const sum = (left[1] ?? 0) + (right[1] ?? 0);
  return (
    <dl className="grid grid-cols-[104px_minmax(0,1fr)] gap-x-4">
      <div>
        <dt className="text-[14px] text-white/60">{name}</dt>
        <dd className="mt-0.5 text-[16px] font-semibold tabular-nums"><Quiet>{all}</Quiet></dd>
      </div>
      <div>
        <div className="flex justify-between">
          {[left, right].map(([side, , text], i) => (
            <div key={side} className={i ? "text-right" : ""}>
              <dt className="text-[14px] text-white/60">{side}</dt>
              <dd className="mt-0.5 text-[16px] font-semibold tabular-nums"><Quiet>{text}</Quiet></dd>
            </div>
          ))}
        </div>
        <div aria-hidden className="mt-1 flex h-[5px] gap-[3px]">
          {sum > 0 ? (
            <>
              <span className="bg-up transition-[width] duration-500" style={{ width: `${((left[1] ?? 0) / sum) * 100}%` }} />
              <span className="flex-1 bg-down" />
            </>
          ) : (
            <span className="flex-1 bg-white/10" />
          )}
        </div>
      </div>
    </dl>
  );
}
