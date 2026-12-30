"use client";

import { ArrowLineRight, BellRinging, X } from "@phosphor-icons/react";
import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Cut } from "@/lib/candles";
import { plain } from "@/lib/format";
import type { Market } from "@/lib/market";
import { age, amount, dollars, price } from "@/lib/money";
import type { SafetyReport } from "@/lib/more";
import { hasChart, type Now } from "@/lib/unread/merge";
import { Bar } from "./chart/Bar";
import { useChoice } from "./chart/choice";
import { Drawing, type MarkRole, type Track } from "./chart/draw";
import type { DrawTool } from "./chart/drawings-primitive";
import { DrawRail } from "./chart/DrawRail";
import { follow, type State } from "./chart/follow";
import { Foot } from "./chart/Foot";
import { Legend } from "./chart/Legend";
import { MarkerBadgeIcon } from "./chart/MarkerBadgeIcon";
import type { HoveredBubbleMark } from "./chart/markers-primitive";
import { Overlays, useOverlayPrefs } from "./chart/Overlays";

export type ChartProps = {
  mint: string;
  market: Market | null;
  venue?: string | null;
  sol: number | null;
  safety?: SafetyReport | null;
  myAvgBuy?: number | null;          // USD price per token
  topHoldersAvgBuy?: number | null;  // USD price per token
  topHoldersAvgSell?: number | null; // USD price per token
  onAth?: (athUsdCap: number | null) => void;
  /** Stands there for a coin that has no chart. */
  instead?: ReactNode;
};

const NOOP_SUBSCRIBE = () => () => {};

const TOOL_HINTS: Record<Exclude<DrawTool, "cursor">, string> = {
  trend: "Click two points to draw a trend line · Esc to cancel",
  hline: "Click chart to place a horizontal ray · Esc to cancel",
  fib: "Click two points for Fib retracement · Esc to cancel",
  measure: "Click two points to measure price & % range · Esc to cancel",
  box: "Click two corners for support / resistance zone · Esc to cancel",
  alert: "Click price level to drop a price alert · Esc to cancel",
};

const ROLE_LABELS: Record<MarkRole, string> = {
  dev: "Dev",
  mine: "My",
  sniper: "Sniper",
  bundler: "Bundler",
  whale: "Whale",
};

function formatCutLevel(value: number, cut: Cut | null): string {
  if (!Number.isFinite(value)) return "-";
  if (!cut || cut.what === "cap") {
    return cut?.unit === "sol" ? `${amount(value)} SOL` : dollars(value);
  }
  const formatted = price(value, cut.unit === "usd" ? "$" : "");
  return cut.unit === "sol" ? `${formatted} SOL` : formatted;
}

/** The coin's candles. It fills the box it stands in. */
export function Chart(props: ChartProps) {
  // Another coin gets a chart of its own, and nothing of the last one stays behind.
  return <Board key={props.mint} {...props} />;
}

function Board({
  mint,
  market,
  venue,
  sol,
  safety,
  myAvgBuy,
  topHoldersAvgBuy,
  topHoldersAvgSell,
  onAth,
  instead,
}: ChartProps) {
  const box = useRef<HTMLDivElement>(null);
  const tracks = useRef(new Map<string, Track>());
  const now = useRef<Now | null>(null);
  now.current = market?.elsewhere && market.price ? { price: market.price, supply: market.supply, sol } : null;
  const [drawing, setDrawing] = useState<Drawing | null>(null);
  const [state, setState] = useState<State>("wait");
  const choice = useChoice(market);
  const shown = hasChart(market);
  const overlays = useOverlayPrefs();
  const {
    step,
    what,
    unit,
    log,
    percent,
    autoScale,
    chartStyle,
    indicators,
    showVolume,
    showGrid,
    showWatermark,
    hideAll,
  } = choice;
  const { frame, full, toggle } = useFull();

  useEffect(() => {
    let gone = false;
    let made: Drawing | null = null;
    const letters = Promise.race([document.fonts.ready, new Promise((done) => setTimeout(done, 1_500))]);
    Promise.all([import("lightweight-charts"), letters])
      .then(([library]) => {
        if (gone || !box.current) return;
        made = new Drawing(library, box.current);
        setDrawing(made);
      })
      .catch(() => !gone && setState("lost"));
    return () => {
      gone = true;
      made?.remove();
      setDrawing(null);
    };
  }, []);

  useEffect(() => {
    drawing?.setMint(mint);
  }, [drawing, mint]);

  useEffect(() => {
    drawing?.setChartStyle(chartStyle);
  }, [drawing, chartStyle]);

  useEffect(() => {
    drawing?.setIndicators(indicators);
  }, [drawing, indicators]);

  useEffect(() => {
    drawing?.setScaleMode({ log, percent, autoScale });
  }, [drawing, log, percent, autoScale]);

  useEffect(() => {
    drawing?.setDisplayOptions({ showVolume: showVolume && !market?.elsewhere, showGrid, showWatermark, hideAll });
  }, [drawing, showVolume, market?.elsewhere, showGrid, showWatermark, hideAll]);

  useEffect(() => {
    if (drawing && step && shown) return follow(drawing, tracks.current, { mint, step, what, unit }, () => now.current, setState);
    drawing?.clear();
  }, [drawing, mint, step, what, unit, shown]);

  const ticker = plain(market?.symbol ?? "", 12);
  useEffect(() => drawing?.name(ticker), [drawing, ticker]);

  const handleSnapshot = useCallback(async () => {
    if (!drawing) return;
    const dataUrl = await drawing.capturePng();
    if (typeof dataUrl !== "string" || !dataUrl) return;
    const link = document.createElement("a");
    const safeTicker = (ticker || mint.slice(0, 6)).replace(/[^a-zA-Z0-9_-]/g, "");
    link.download = `blood-${safeTicker}-${step ?? "chart"}.png`;
    link.href = dataUrl;
    link.click();
  }, [drawing, ticker, mint, step]);

  return (
    <div
      ref={frame}
      className={`@container flex flex-col overflow-hidden bg-panel ${
        full === "over" ? "fixed inset-0 z-[100]" : full ? "size-full" : "size-full rounded-[inherit]"
      }`}
    >
      <Bar
        drawing={drawing}
        choice={choice}
        full={!!full}
        onFull={toggle}
        onFirstCandle={() => drawing?.firstCandle()}
        onSnapshot={() => void handleSnapshot()}
        overlays={overlays}
      />

      <div className="flex min-h-0 flex-1">
        <DrawRail drawing={drawing} />

        <div
          role="figure"
          aria-label={ticker ? `Candles of ${ticker}` : "Candles"}
          className="relative min-h-0 min-w-0 flex-1"
        >
          <div ref={box} className="absolute inset-0" />
          {drawing && <Legend drawing={drawing} market={market} venue={venue} />}
          {drawing && <HoverBubbleTooltip drawing={drawing} boxRef={box} />}
          {drawing && <DrawingHint drawing={drawing} />}
          {drawing && <AlertToast drawing={drawing} />}
          {drawing && <Newest drawing={drawing} />}
          <AthReporter drawing={drawing} supply={market?.supply ?? null} sol={sol} onAth={onAth} />
          {drawing && (
            <Overlays
              drawing={drawing}
              mint={mint}
              market={market}
              sol={sol}
              safety={safety}
              myAvgBuy={myAvgBuy}
              topHoldersAvgBuy={topHoldersAvgBuy}
              topHoldersAvgSell={topHoldersAvgSell}
              prefs={overlays}
            />
          )}
          {market?.elsewhere === "nothing" && instead}
          {shown && (state === "none" || state === "lost") && (
            <p className="pointer-events-none absolute inset-0 z-10 grid place-items-center pb-6 text-[16px] text-white/65">
              {state === "none" ? "No candles yet." : "There are no candles right now."}
            </p>
          )}
        </div>
      </div>

      <Foot drawing={drawing} choice={choice} />
    </div>
  );
}

/** Floating obsidian tooltip shown when hovering a clustered trade marker bubble on the canvas. */
function HoverBubbleTooltip({
  drawing,
  boxRef,
}: {
  drawing: Drawing;
  boxRef: RefObject<HTMLDivElement | null>;
}) {
  const hovered = useSyncExternalStore<HoveredBubbleMark | null>(
    drawing.view.subscribe,
    () => drawing.view.get().hoveredMark,
    () => null,
  );
  const cut = useSyncExternalStore(
    drawing.view.subscribe,
    () => drawing.view.get().cut,
    () => null,
  );

  if (!hovered) return null;

  const { mark, x, y, extraCount } = hovered;
  const boxEl = boxRef.current;
  const maxW = boxEl?.clientWidth ?? 600;
  const maxH = boxEl?.clientHeight ?? 400;

  // Keep tooltip strictly inside the candle plot area so it never crashes into the right Y-axis price column.
  const priceAxisReserve = maxW < 520 ? 72 : 88;
  const plotRight = Math.max(204, maxW - priceAxisReserve);
  const tooltipW = 192;
  const tooltipH = extraCount > 0 ? 76 : 56;
  const clampedLeft = Math.min(Math.max(x - tooltipW / 2, 10), Math.max(10, plotRight - tooltipW - 10));
  const preferAbove = y - tooltipH - 18 >= 10;
  const clampedTop = preferAbove
    ? y - tooltipH - 18
    : Math.min(y + 20, Math.max(10, maxH - tooltipH - 10));
  const caretLeft = Math.min(Math.max(x - clampedLeft, 14), tooltipW - 14);

  const roleName = ROLE_LABELS[mark.role];
  const sideLabel = mark.buy ? "Buy" : "Sell";
  const sideTone = mark.buy ? "text-up" : "text-down";
  const accentBar = mark.buy ? "border-l-up" : "border-l-down";
  const nowSec = Date.now() / 1000;
  const markTimeSec = mark.at > 1e12 ? mark.at / 1000 : mark.at;
  const ageText = age(Math.max(0, nowSec - markTimeSec));

  return (
    <div
      style={{ left: clampedLeft, top: clampedTop, width: tooltipW }}
      className={`pointer-events-none absolute z-20 rounded-[8px] border border-white/14 border-l-2 ${accentBar} bg-[#101013]/96 px-2.5 py-1.5 text-[12px] leading-4 tabular-nums shadow-[0_12px_28px_rgba(0,0,0,0.78)] backdrop-blur-sm`}
    >
      <div className="flex items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <MarkerBadgeIcon role={mark.role} buy={mark.buy} size={18} className="shrink-0" />
          <span className="truncate font-semibold text-bone">
            {roleName} <span className={sideTone}>{sideLabel}</span>
            {mark.count > 1 && (
              <span className="ml-1 font-mono text-[12px] font-normal text-white/55">×{mark.count}</span>
            )}
          </span>
        </div>
        <span className={`shrink-0 whitespace-nowrap font-semibold ${sideTone}`}>{dollars(mark.usd)}</span>
      </div>
      <div className="mt-1 flex items-center justify-between gap-2 text-[12px] text-white/50">
        <span className="truncate">
          {cut?.what === "price" ? "Price" : "MC"}{" "}
          <span className="font-medium text-white/85">{formatCutLevel(mark.close, cut)}</span>
        </span>
        <span className="shrink-0 whitespace-nowrap">{ageText} ago</span>
      </div>
      {extraCount > 0 && (
        <div className="mt-1 border-t border-white/10 pt-1 text-[12px] leading-4 text-white/50">
          +{extraCount} more {extraCount === 1 ? "marker" : "markers"} on candle
        </div>
      )}
      <span
        aria-hidden
        style={{ left: caretLeft }}
        className={`absolute size-2 -translate-x-1/2 rotate-45 border-white/14 bg-[#101013] ${
          preferAbove ? "-bottom-[5px] border-b border-r" : "-top-[5px] border-l border-t"
        }`}
      />
    </div>
  );
}

/** Subtle non-intrusive bottom-center hint while a drawing tool is armed. */
function DrawingHint({ drawing }: { drawing: Drawing }) {
  const tool = useSyncExternalStore(
    drawing.view.subscribe,
    () => drawing.view.get().tool,
    () => "cursor" as DrawTool,
  );
  if (tool === "cursor") return null;

  return (
    <div className="pointer-events-none absolute bottom-2 left-1/2 z-20 -translate-x-1/2 whitespace-nowrap rounded-[6px] border border-white/12 bg-[#0d0d0e]/90 px-2.5 py-1 text-[12px] font-medium text-white/75 shadow-[0_8px_20px_rgba(0,0,0,0.55)] backdrop-blur-sm">
      {TOOL_HINTS[tool]}
    </div>
  );
}

/** Dismissible top-right Blood banner when a user-placed price alert triggers. */
function AlertToast({ drawing }: { drawing: Drawing }) {
  const alert = useSyncExternalStore(
    drawing.view.subscribe,
    () => drawing.view.get().triggeredAlert,
    () => null,
  );
  const cut = useSyncExternalStore(
    drawing.view.subscribe,
    () => drawing.view.get().cut,
    () => null,
  );

  if (!alert) return null;

  const level = typeof alert === "number" ? alert : alert.price;

  return (
    <div
      role="status"
      aria-live="polite"
      className="absolute right-2.5 top-2 z-20 flex items-center gap-2 rounded-[8px] border border-blood/60 bg-[#21070b]/95 px-2.5 py-1.5 text-[12px] font-medium tabular-nums text-bone shadow-[0_12px_28px_rgba(0,0,0,0.72)] backdrop-blur-sm"
    >
      <BellRinging size={14} weight="bold" aria-hidden className="shrink-0 text-accent" />
      <span>
        Price alert hit · <span className="font-semibold text-white">{formatCutLevel(level, cut)}</span>
      </span>
      <button
        type="button"
        onClick={() => drawing.dismissAlert()}
        aria-label="Dismiss price alert"
        className="ml-1 grid size-5 place-items-center rounded-[4px] text-white/60 transition-colors hover:bg-white/10 hover:text-white"
      >
        <X size={12} weight="bold" aria-hidden />
      </button>
    </div>
  );
}

/** Converts the loaded candles' peak high into USD market cap. */
function toAthUsdCap(maxHigh: number | null, cut: Cut | null, supply: number | null, sol: number | null): number | null {
  if (maxHigh === null || !cut || !Number.isFinite(maxHigh) || maxHigh <= 0) return null;
  let value = maxHigh;
  if (cut.unit === "sol") {
    if (sol === null || !Number.isFinite(sol) || sol <= 0) return null;
    value *= sol;
  }
  if (cut.what === "price") {
    if (supply === null || !Number.isFinite(supply) || supply <= 0) return null;
    value *= supply;
  }
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Reports USD market-cap ATH changes to the parent without re-rendering the chart on crosshair moves. */
function AthReporter({
  drawing,
  supply,
  sol,
  onAth,
}: {
  drawing: Drawing | null;
  supply: number | null;
  sol: number | null;
  onAth?: (athUsdCap: number | null) => void;
}) {
  const onAthRef = useRef(onAth);
  onAthRef.current = onAth;

  const maxHigh = useSyncExternalStore(
    drawing ? drawing.view.subscribe : NOOP_SUBSCRIBE,
    () => (drawing ? drawing.view.get().maxHigh : null),
    () => null,
  );
  const cut = useSyncExternalStore(
    drawing ? drawing.view.subscribe : NOOP_SUBSCRIBE,
    () => (drawing ? drawing.view.get().cut : null),
    () => null,
  );

  const athUsdCap = toAthUsdCap(maxHigh, cut, supply, sol);

  useEffect(() => {
    onAthRef.current?.(athUsdCap);
  }, [athUsdCap]);

  return null;
}

/** The way back for somebody who has scrolled into the past. */
function Newest({ drawing }: { drawing: Drawing }) {
  const away = useSyncExternalStore(
    drawing.view.subscribe,
    () => drawing.view.get().away,
    () => false,
  );
  if (!away) return null;
  return (
    <button
      type="button"
      onClick={() => drawing.home()}
      aria-label="Back to the newest candle"
      title="Back to the newest candle"
      className="absolute bottom-[38px] right-[86px] z-10 grid size-[32px] place-items-center rounded-[8px] border border-white/20 bg-well text-white/80 transition-colors hover:border-white/45 hover:text-white"
    >
      <ArrowLineRight size={16} weight="bold" />
    </button>
  );
}

/** Full screen. `over` lays the element over the page, for phones whose browser gives the whole screen to videos only. */
function useFull() {
  const frame = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState<false | "screen" | "over">(false);
  useEffect(() => {
    const change = () => setFull(document.fullscreenElement === frame.current ? "screen" : false);
    document.addEventListener("fullscreenchange", change);
    return () => document.removeEventListener("fullscreenchange", change);
  }, []);
  useEffect(() => {
    if (full !== "over") return;
    const leave = (event: KeyboardEvent) => event.key === "Escape" && setFull(false);
    addEventListener("keydown", leave);
    document.documentElement.style.overflow = "hidden";
    return () => {
      removeEventListener("keydown", leave);
      document.documentElement.style.overflow = "";
    };
  }, [full]);
  const toggle = () => {
    if (full === "screen") void document.exitFullscreen();
    else if (full) setFull(false);
    else if (document.fullscreenEnabled) frame.current?.requestFullscreen().catch(() => setFull("over"));
    else setFull("over");
  };
  return { frame, full, toggle };
}
