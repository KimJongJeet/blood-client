"use client";

import { useState } from "react";
import { type Frame, FRAMES, type Market } from "@/lib/market";
import { amount, dollars } from "@/lib/money";
import type { Pools } from "@/lib/more-read";
import { Change, many, Quiet } from "./parts";

function signedDollars(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return "-";
  if (Math.abs(n) < 0.01) return "$0";
  return n > 0 ? `+${dollars(n)}` : dollars(n);
}

/** High-density Blood volume, order flow, and net-flow pulse card for the right terminal rail. */
export function Figures({ market, pools, sol }: { market: Market | null; pools: Pools | null; sol: number | null }) {
  const [frame, setFrame] = useState<Frame>("24h");
  const stats = market?.stats[frame] ?? null;
  const people = pools?.people[frame];

  const totalVol = stats ? stats.bought + stats.sold : null;
  const totalTx = stats ? stats.buys + stats.sells : null;
  const netVol = stats ? stats.bought - stats.sold : null;
  const netFlat = netVol != null && Math.abs(netVol) < 0.01;
  const netTone = netVol == null ? "text-white/35" : netFlat ? "text-white/70" : netVol > 0 ? "text-up" : "text-down";
  const netTitle =
    netVol != null && sol && sol > 0
      ? `${signedDollars(netVol)} (${netVol >= 0 ? "+" : "-"}${amount(Math.abs(netVol) / sol)} SOL)`
      : undefined;

  const buyVolShare = totalVol && totalVol > 0 && stats ? (stats.bought / totalVol) * 100 : null;
  const buyTxShare = totalTx && totalTx > 0 && stats ? (stats.buys / totalTx) * 100 : null;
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
  const hasPeopleSplit = buyers != null || sellers != null;
  const peopleSum = (buyers ?? 0) + (sellers ?? 0);
  const buyerShare = peopleSum > 0 && buyers != null ? (buyers / peopleSum) * 100 : null;

  return (
    <section aria-label="Volume and net flow" className="card overflow-hidden">
      {/* 4-frame timeframe selector with % change and crimson active hairline */}
      <div role="group" aria-label="Timeframe" className="grid grid-cols-4 gap-px border-b border-white/10 bg-white/10">
        {FRAMES.map((one) => (
          <button
            key={one}
            type="button"
            aria-pressed={one === frame}
            onClick={() => setFrame(one)}
            className={`relative py-2 text-center transition-colors focus-visible:-outline-offset-2 ${
              one === frame ? "bg-[#1d1d20]" : "bg-panel hover:bg-well"
            }`}
          >
            <span className={`block text-[12px] leading-4 ${one === frame ? "font-semibold text-white" : "text-white/55"}`}>{one}</span>
            <Change of={market?.stats[one].change} className="mt-0.5 block text-[13px] font-semibold leading-4" />
            {one === frame && <span aria-hidden className="absolute inset-x-0 bottom-0 h-[2px] bg-blood" />}
          </button>
        ))}
      </div>

      {/* 4-cell hairline summary strip: Vol, Buys, Sells, Net Vol */}
      <dl className="grid grid-cols-4 gap-px bg-white/10 max-[359px]:grid-cols-2">
        <MetricCell
          label="Vol"
          primary={<Quiet>{dollars(totalVol)}</Quiet>}
          secondary={totalTx != null ? `${many(totalTx)} tx` : "-"}
          secondaryTone={totalTx != null ? "text-white/50" : "text-white/30"}
        />
        <MetricCell
          label="Buys"
          primary={<Quiet>{many(stats?.buys)}</Quiet>}
          secondary={<Quiet>{dollars(stats?.bought)}</Quiet>}
          secondaryTone="text-up"
        />
        <MetricCell
          label="Sells"
          primary={<Quiet>{many(stats?.sells)}</Quiet>}
          secondary={<Quiet>{dollars(stats?.sold)}</Quiet>}
          secondaryTone="text-down"
        />
        <MetricCell
          label="Net Vol"
          primary={signedDollars(netVol)}
          primaryTone={netTone}
          secondary={netSub}
          secondaryTone={netVol == null ? "text-white/30" : netFlat ? "text-white/50" : netVol > 0 ? "text-up/80" : "text-down/80"}
          title={netTitle}
        />
      </dl>

      {/* Dual buy/sell split hairline bar + active traders readout */}
      <div className="grid gap-2 border-t border-white/10 px-3.5 py-2.5">
        <div>
          <div className="flex items-baseline justify-between gap-2 text-[12px] tabular-nums">
            <span className="text-white/55">
              Buy <span className="font-semibold text-up">{buyVolShare != null ? `${Math.round(buyVolShare)}%` : "-"}</span>
            </span>
            <span className="text-[11px] text-white/45">
              {buyTxShare != null ? `${Math.round(buyTxShare)}% / ${Math.round(100 - buyTxShare)}% tx` : "Flow"}
            </span>
            <span className="text-white/55">
              <span className="font-semibold text-down">{buyVolShare != null ? `${Math.round(100 - buyVolShare)}%` : "-"}</span> Sell
            </span>
          </div>
          <div aria-hidden className="mt-1.5 grid gap-[2px]">
            <SplitBar leftPct={buyVolShare} height="h-[4px]" title="Buy vs sell volume split" />
            <SplitBar leftPct={buyTxShare} height="h-[2px]" muted title="Buy vs sell transaction count split" />
          </div>
        </div>

        {hasPeopleSplit ? (
          <div>
            <div className="flex items-baseline justify-between gap-2 text-[12px] tabular-nums">
              <span className="text-white/55">
                Buyers <span className="font-semibold text-up"><Quiet>{many(buyers)}</Quiet></span>
              </span>
              <span className="text-[11px] text-white/55">
                Traders <span className="font-semibold text-white"><Quiet>{many(traders)}</Quiet></span>
              </span>
              <span className="text-white/55">
                <span className="font-semibold text-down"><Quiet>{many(sellers)}</Quiet></span> Sellers
              </span>
            </div>
            <div aria-hidden className="mt-1.5">
              <SplitBar leftPct={buyerShare} height="h-[4px]" title="Buyers vs sellers split" />
            </div>
          </div>
        ) : traders != null ? (
          <div className="flex items-center justify-between text-[12px] tabular-nums text-white/55">
            <span>Active traders ({frame})</span>
            <span className="font-semibold text-white">{many(traders)}</span>
          </div>
        ) : null}
      </div>
    </section>
  );
}

function MetricCell({
  label,
  primary,
  primaryTone = "text-white",
  secondary,
  secondaryTone = "text-white/50",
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
    <div title={title} className="min-w-0 bg-panel px-2 py-2.5 text-center">
      <dt className="truncate text-[11px] font-medium leading-4 text-white/50">{label}</dt>
      <dd className={`mt-0.5 truncate text-[14px] font-semibold leading-5 tabular-nums ${primaryTone}`}>{primary}</dd>
      <p className={`mt-0.5 truncate text-[11px] font-medium leading-4 tabular-nums ${secondaryTone}`}>{secondary}</p>
    </div>
  );
}

function SplitBar({ leftPct, height, muted = false, title }: { leftPct: number | null; height: string; muted?: boolean; title?: string }) {
  return (
    <div title={title} className={`flex ${height} gap-[2px] ${muted ? "opacity-60" : ""}`}>
      {leftPct != null ? (
        <>
          <span className="bg-up transition-[width] duration-500" style={{ width: `${leftPct}%` }} />
          <span className="flex-1 bg-down" />
        </>
      ) : (
        <span className="flex-1 bg-white/10" />
      )}
    </div>
  );
}
