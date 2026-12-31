"use client";

import { useState } from "react";
import { type Frame, FRAMES, type Market } from "@/lib/market";
import { AT_LEAST, traded } from "@/lib/market-read";
import { amount, dollars, percent } from "@/lib/money";
import type { Pools } from "@/lib/more-read";
import { Change, many, Quiet } from "./parts";

function signedDollars(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "-";
  if (Math.abs(n) < 0.01) return "$0";
  return n > 0 ? `+${dollars(n)}` : dollars(n);
}

/** Razor-sharp Blood volume, order flow, and net-flow module (~82px) for the right terminal rail. */
export function Figures({ market, pools, sol }: { market: Market | null; pools: Pools | null; sol: number | null }) {
  const [frame, setFrame] = useState<Frame>("24h");
  const stats = market?.elsewhere === undefined ? traded(market?.stats[frame]) : null;
  // Where trades are missing a sum is at least this, and nobody can say whether more was bought or sold.
  const [plus, whole] = [stats?.part ? "+" : "", stats && !stats.part ? stats : null];
  const people = pools?.people[frame];

  const totalVol = stats ? stats.bought + stats.sold : null;
  const totalTx = stats ? stats.buys + stats.sells : null;
  const netVol = whole ? whole.bought - whole.sold : null;
  const netFlat = netVol != null && Math.abs(netVol) < 0.01;
  const netTone = netVol == null ? "text-white/35" : netFlat ? "text-white/70" : netVol > 0 ? "text-up" : "text-down";
  const netTitle =
    netVol != null && sol && sol > 0
      ? `${signedDollars(netVol)} (${netVol >= 0 ? "+" : "-"}${amount(Math.abs(netVol) / sol)} SOL)`
      : undefined;

  const buyVolShare = totalVol && totalVol > 0 && whole ? (whole.bought / totalVol) * 100 : null;
  const netSub =
    buyVolShare == null
      ? "-"
      : netFlat
        ? "Balanced"
        : netVol! > 0
          ? `${Math.round(buyVolShare)}% buy`
          : `${Math.round(100 - buyVolShare)}% sell`;

  const traders = people?.traders ?? stats?.traders ?? null;
  const buyers = people?.buyers ?? null;
  const sellers = people?.sellers ?? null;
  const volTitle =
    [
      totalVol != null ? `Volume (${frame}): ${dollars(totalVol)}` : null,
      totalTx != null ? `${many(totalTx)} tx` : null,
      traders != null
        ? buyers != null || sellers != null
          ? `${many(traders)} active traders (${many(buyers)} buyers / ${many(sellers)} sellers)`
          : `${many(traders)} active traders`
        : null,
      plus && AT_LEAST,
    ]
      .filter(Boolean)
      .join(" · ") || undefined;

  const buysTitle =
    stats != null
      ? [`${many(stats.buys)} buys (${dollars(stats.bought)})`, buyers != null ? `${many(buyers)} buyers` : null, plus && AT_LEAST]
          .filter(Boolean)
          .join(" · ")
      : undefined;

  const sellsTitle =
    stats != null
      ? [`${many(stats.sells)} sells (${dollars(stats.sold)})`, sellers != null ? `${many(sellers)} sellers` : null, plus && AT_LEAST]
          .filter(Boolean)
          .join(" · ")
      : undefined;

  return (
    <section aria-label="Volume and net flow" className="max-xl:card overflow-hidden bg-panel">
      {/* Row 1 (28px): inline 4-frame timeframe + % change bar with crimson active hairline */}
      <div role="group" aria-label="Timeframe" className="grid grid-cols-4 gap-px border-b border-white/10 bg-white/10">
        {FRAMES.map((one) => {
          const active = one === frame;
          const change = market?.stats[one].change;
          return (
            <button
              key={one}
              type="button"
              aria-pressed={active}
              title={change != null ? `${one} change: ${percent(change)}` : `${one} change`}
              onClick={() => setFrame(one)}
              className={`relative flex h-[28px] min-w-0 items-center justify-center gap-1 overflow-hidden px-1 text-[12px] leading-none tabular-nums transition-colors focus-visible:-outline-offset-2 xl:h-[36px] ${
                active ? "bg-[#19191c]" : "bg-panel hover:bg-well"
              }`}
            >
              <span className={`shrink-0 ${active ? "font-semibold text-white" : "text-white/50"}`}>{one}</span>
              <Change of={change} className="min-w-0 truncate font-semibold" />
              {active && <span aria-hidden className="absolute inset-x-0 bottom-0 h-[2px] bg-blood" />}
            </button>
          );
        })}
      </div>

      {/* Row 2 (~50px): 4-cell hairline summary strip */}
      <dl className="grid grid-cols-4 gap-px bg-white/10 max-[359px]:grid-cols-2">
        <MetricCell
          label="Vol"
          primary={<Quiet>{dollars(totalVol) + plus}</Quiet>}
          secondary={totalTx != null ? `${many(totalTx)}${plus} tx` : "-"}
          secondaryTone={totalTx != null ? "text-white/65" : "text-white/35"}
          title={volTitle}
        />
        <MetricCell
          label="Buys"
          primary={<Quiet>{many(stats?.buys) + plus}</Quiet>}
          secondary={<Quiet>{dollars(stats?.bought) + plus}</Quiet>}
          secondaryTone="text-up"
          title={buysTitle}
        />
        <MetricCell
          label="Sells"
          primary={<Quiet>{many(stats?.sells) + plus}</Quiet>}
          secondary={<Quiet>{dollars(stats?.sold) + plus}</Quiet>}
          secondaryTone="text-down"
          title={sellsTitle}
        />
        <MetricCell
          label="Net Vol"
          primary={signedDollars(netVol)}
          primaryTone={netTone}
          secondary={netSub}
          secondaryTone={netVol == null ? "text-white/30" : netFlat ? "text-white/50" : netVol > 0 ? "text-up/80" : "text-down/80"}
          title={netTitle ?? (plus ? "Not every trade of it is in our books, so nobody can say whether more was bought or sold" : undefined)}
        />
      </dl>

      {/* Row 3 (4px): flush full-width Buy/Sell volume split bar */}
      <div
        role="img"
        aria-label={
          buyVolShare != null
            ? `Buy volume ${Math.round(buyVolShare)} percent, sell volume ${Math.round(100 - buyVolShare)} percent`
            : "Buy and sell volume split"
        }
        title={
          buyVolShare != null
            ? `Buy ${Math.round(buyVolShare)}% · Sell ${Math.round(100 - buyVolShare)}% volume`
            : "Buy vs sell volume split"
        }
        className="border-t border-white/10 bg-panel"
      >
        <div className="flex h-[3px] gap-px">
          {buyVolShare != null ? (
            <>
              <span className="bg-up transition-[width] duration-500" style={{ width: `${buyVolShare}%` }} />
              <span className="flex-1 bg-down" />
            </>
          ) : (
            <span className="flex-1 bg-white/10" />
          )}
        </div>
      </div>
    </section>
  );
}

function MetricCell({
  label,
  primary,
  primaryTone = "text-white",
  secondary,
  secondaryTone = "text-white/65",
  title,
}: {
  label: string;
  primary: React.ReactNode;
  primaryTone?: string;
  secondary: React.ReactNode;
  secondaryTone?: string;
  title?: string;
}) {
  return (
    <div title={title} className="min-w-0 bg-panel px-1.5 py-[5px] text-center">
      <dt className="truncate text-[12px] font-medium leading-none text-white/65">{label}</dt>
      <dd className={`mt-[2px] truncate text-[13px] font-semibold leading-[15px] tabular-nums ${primaryTone}`}>{primary}</dd>
      <p className={`mt-px truncate text-[12px] font-medium leading-[14px] tabular-nums ${secondaryTone}`}>{secondary}</p>
    </div>
  );
}
