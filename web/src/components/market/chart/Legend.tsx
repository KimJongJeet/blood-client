"use client";

import { CaretDown, CaretUp } from "@phosphor-icons/react";
import { useState } from "react";
import type { Cut } from "@/lib/candles";
import { plain } from "@/lib/format";
import type { Market } from "@/lib/market";
import { amount, dollars, percent, price } from "@/lib/money";
import { SolMark, VenueMark } from "../../icons/BrandIcons";
import { type Drawing, ends, type RoleFlow } from "./draw";
import { INDICATOR_META, type IndicatorValues } from "./indicators";
import type { BubbleMarkRole } from "./marker-glyphs";
import { MarkerBadgeIcon } from "./MarkerBadgeIcon";

function formatCutValue(value: number | null | undefined, cut: Cut): string {
  if (value == null || !Number.isFinite(value)) return "-";
  if (cut.what === "cap") {
    return cut.unit === "usd" ? dollars(value) : `${amount(value)} SOL`;
  }
  const formatted = price(value, cut.unit === "usd" ? "$" : "");
  return cut.unit === "sol" ? `${formatted} SOL` : formatted;
}

/** Two-line pro chart header legend: pair/venue/OHLC/flow on line 1, collapsible volume & live indicator readouts on line 2. */
export function Legend({
  drawing,
  market,
  venue: venueProp,
}: {
  drawing: Drawing;
  market: Market | null;
  venue?: string | null;
}) {
  // Null = responsive default (expanded on desktop >= 540px, collapsed on narrow phones to prevent legend overflow).
  const [expandedChoice, setExpandedChoice] = useState<boolean | null>(null);
  const { look, indicators } = drawing.view.use();
  if (!look) return null;

  const { cut, candle, flow } = look;
  const { open, close } = candle;
  const volume = market?.elsewhere ? null : candle.volume;
  const tone = close >= open ? "text-up" : "text-down";
  const pctMove = open > 0 ? (close / open - 1) * 100 : 0;

  const symbol = plain(market?.symbol ?? "", 16) || "Token";
  const rawVenue = plain(venueProp ?? market?.launchpad ?? "", 24);
  const venue = rawVenue && !/jupiter|rugcheck|axiom/i.test(rawVenue) ? rawVenue : "Solana";
  const ohlc = ends(candle, cut);

  const activeIndCount = indicators
    ? [indicators.ema9, indicators.ema20, indicators.ema50, indicators.vwap, indicators.bbUpper].filter(
        (v) => v != null,
      ).length
    : 0;

  return (
    <div className="pointer-events-none absolute left-2.5 top-1.5 z-10 flex max-w-[calc(100%-156px)] flex-col gap-0.5 text-[12px] leading-[16px] tabular-nums @max-[540px]:max-w-[calc(100%-78px)]">
      {/* Line 1: Compact pair + C/% on narrow screens; full venue/OHLC/flow on desktop */}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-white/60">
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span className="font-semibold text-bone">
            {symbol}/{cut.unit.toUpperCase()}
          </span>
          <span aria-hidden className="hidden text-white/25 @min-[540px]:inline">
            ·
          </span>
          <span className="hidden items-center gap-1 text-white/60 @min-[540px]:inline-flex">
            <VenueMark
              venue={venueProp}
              launchpad={market?.launchpad}
              bonded={market?.bonded}
              size={12}
              className="shrink-0"
            />
            <span>{venue}</span>
          </span>
          <span aria-hidden className="text-white/25">
            ·
          </span>
          <span className="text-white/70">{cut.step}</span>
          <span aria-hidden className="hidden text-white/25 @min-[680px]:inline">
            ·
          </span>
          <span className="hidden text-white/45 @min-[680px]:inline">bloodclient.app</span>
        </span>

        {/* Narrow mobile compact close + % */}
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap @min-[540px]:hidden">
          <span className={`font-medium ${tone}`}>{ohlc[3]}</span>
          <span className={`font-medium ${tone}`}>{percent(pctMove)}</span>
        </span>

        {/* Full desktop OHLC + % + role flows */}
        <span className="hidden flex-wrap items-center gap-x-2 @min-[540px]:inline-flex">
          {ohlc.map((value, i) => (
            <span key={i}>
              <span className="text-white/45">{"OHLC"[i]}</span>{" "}
              <span className={`font-medium ${tone}`}>{value}</span>
            </span>
          ))}
          <span className={`font-medium ${tone}`}>{percent(pctMove)}</span>
        </span>

        <span className="hidden flex-wrap items-center gap-x-2.5 @min-[540px]:inline-flex">
          <FlowReadout role="dev" label="Dev" flow={flow.dev} />
          <FlowReadout role="mine" label="You" flow={flow.mine} />
          <FlowReadout role="sniper" label="Snipers" flow={flow.sniper} />
          <FlowReadout role="bundler" label="Bundlers" flow={flow.bundler} />
        </span>
      </div>

      {/* Line 2: Collapsible Volume + active technical indicators (collapsed by default on narrow mobile) */}
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => setExpandedChoice((prev) => (prev === null ? false : !prev))}
          aria-expanded={expandedChoice ?? true}
          aria-label="Toggle indicator readouts"
          title="Toggle volume and indicator readouts"
          className="pointer-events-auto hidden size-[16px] shrink-0 place-items-center rounded-[4px] text-white/55 transition-colors hover:bg-white/[0.08] hover:text-white @min-[540px]:grid"
        >
          {expandedChoice === false ? (
            <CaretDown size={10} weight="bold" aria-hidden />
          ) : (
            <CaretUp size={10} weight="bold" aria-hidden />
          )}
        </button>

        <button
          type="button"
          onClick={() => setExpandedChoice((prev) => (prev === null ? true : !prev))}
          aria-expanded={expandedChoice ?? false}
          aria-label="Toggle indicator readouts"
          className="pointer-events-auto inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[4px] px-1 text-[12px] text-white/60 transition-colors hover:bg-white/[0.08] hover:text-white @min-[540px]:hidden"
        >
          {expandedChoice === true ? (
            <CaretUp size={10} weight="bold" aria-hidden />
          ) : (
            <CaretDown size={10} weight="bold" aria-hidden />
          )}
          <span>Vol {cut.unit === "usd" ? dollars(volume) : `${amount(volume)} SOL`}</span>
          {activeIndCount > 0 && <span className="text-accent">· {activeIndCount} ind</span>}
        </button>

        <div
          className={`flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px] text-white/60 ${
            expandedChoice === true
              ? "flex"
              : expandedChoice === false
                ? "hidden"
                : "hidden @min-[540px]:flex"
          }`}
        >
          <span className="hidden items-center gap-1 @min-[540px]:inline-flex">
            <span>Volume</span>
            {cut.unit === "usd" ? (
              <span className={`font-medium ${tone}`}>{dollars(volume)}</span>
            ) : (
              <span className={`inline-flex items-center gap-1 font-medium ${tone}`}>
                <SolMark size={10} className="inline-block shrink-0" />
                <span>{amount(volume)}</span>
                <span className="sr-only">SOL</span>
              </span>
            )}
          </span>
          <IndicatorReadouts values={indicators} cut={cut} />
        </div>
      </div>
    </div>
  );
}

function IndicatorReadouts({
  values,
  cut,
}: {
  values: IndicatorValues | null | undefined;
  cut: Cut;
}) {
  if (!values) return null;
  const items: { key: string; label: string; color: string; text: string }[] = [];

  if (values.ema9 != null) {
    items.push({
      key: "ema9",
      label: INDICATOR_META.ema9.short,
      color: INDICATOR_META.ema9.color,
      text: formatCutValue(values.ema9, cut),
    });
  }
  if (values.ema20 != null) {
    items.push({
      key: "ema20",
      label: INDICATOR_META.ema20.short,
      color: INDICATOR_META.ema20.color,
      text: formatCutValue(values.ema20, cut),
    });
  }
  if (values.ema50 != null) {
    items.push({
      key: "ema50",
      label: INDICATOR_META.ema50.short,
      color: INDICATOR_META.ema50.color,
      text: formatCutValue(values.ema50, cut),
    });
  }
  if (values.vwap != null) {
    items.push({
      key: "vwap",
      label: INDICATOR_META.vwap.short,
      color: INDICATOR_META.vwap.color,
      text: formatCutValue(values.vwap, cut),
    });
  }
  if (values.bbUpper != null && values.bbLower != null) {
    items.push({
      key: "bb",
      label: INDICATOR_META.bb.short,
      color: INDICATOR_META.bb.color,
      text: `${formatCutValue(values.bbUpper, cut)} / ${formatCutValue(values.bbLower, cut)}`,
    });
  }

  if (!items.length) return null;

  return (
    <>
      {items.map((item) => (
        <span key={item.key} className="whitespace-nowrap">
          <span className="text-white/45">{item.label}</span>{" "}
          <span className="font-medium" style={{ color: item.color }}>
            {item.text}
          </span>
        </span>
      ))}
    </>
  );
}

function FlowReadout({
  role,
  label,
  flow,
}: {
  role: BubbleMarkRole;
  label: string;
  flow: RoleFlow | undefined;
}) {
  if (!flow || (flow.bought <= 0 && flow.sold <= 0)) return null;
  return (
    <span className="inline-flex items-center gap-1">
      <MarkerBadgeIcon role={role} buy={flow.bought >= flow.sold} size={13} />
      <span>{label}</span>
      {flow.bought > 0 && <span className="font-medium text-up">bought {dollars(flow.bought)}</span>}
      {flow.bought > 0 && flow.sold > 0 && <span className="text-white/30">·</span>}
      {flow.sold > 0 && <span className="font-medium text-down">sold {dollars(flow.sold)}</span>}
    </span>
  );
}
