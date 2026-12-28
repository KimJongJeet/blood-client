"use client";

import { ArrowLineRight } from "@phosphor-icons/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Cut, Spare } from "@/lib/candles";
import { plain } from "@/lib/format";
import type { Market } from "@/lib/market";
import type { SafetyReport } from "@/lib/more";
import { Bar } from "./chart/Bar";
import { useChoice } from "./chart/choice";
import { Drawing, type Track } from "./chart/draw";
import { follow, type State } from "./chart/follow";
import { Legend } from "./chart/Legend";
import { Overlays, useOverlayPrefs } from "./chart/Overlays";

export type ChartProps = {
  mint: string;
  market: Market | null;
  sol: number | null;
  safety?: SafetyReport | null;
  myAvgBuy?: number | null;          // USD price per token
  topHoldersAvgBuy?: number | null;  // USD price per token
  topHoldersAvgSell?: number | null; // USD price per token
  onAth?: (athUsdCap: number | null) => void;
};

/** The coin's candles. It fills the box it stands in. */
export function Chart(props: ChartProps) {
  // Another coin gets a chart of its own, and nothing of the last one stays behind.
  return <Board key={props.mint} {...props} />;
}

function Board({
  mint,
  market,
  sol,
  safety,
  myAvgBuy,
  topHoldersAvgBuy,
  topHoldersAvgSell,
  onAth,
}: ChartProps) {
  const box = useRef<HTMLDivElement>(null);
  const tracks = useRef(new Map<string, Track>());
  const spare = useRef<Spare>({ pool: null, supply: null, sol: null });
  spare.current = { pool: market?.pool ?? null, supply: market?.supply ?? null, sol };
  const [drawing, setDrawing] = useState<Drawing | null>(null);
  const [state, setState] = useState<State>("wait");
  const choice = useChoice(market);
  const overlays = useOverlayPrefs();
  const { step, what, unit, log } = choice;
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

  useEffect(() => drawing?.logarithmic(log), [drawing, log]);
  useEffect(() => {
    if (drawing && step) return follow(drawing, tracks.current, { mint, step, what, unit }, () => spare.current, setState);
  }, [drawing, mint, step, what, unit]);
  const ticker = plain(market?.symbol ?? "", 12);
  useEffect(() => drawing?.name(ticker), [drawing, ticker]);

  return (
    <div ref={frame} className={`@container flex flex-col overflow-hidden bg-panel ${full === "over" ? "fixed inset-0 z-[100]" : full ? "size-full" : "size-full rounded-[inherit]"}`}>
      <Bar
        choice={choice}
        full={!!full}
        onFull={toggle}
        onFirstCandle={() => drawing?.firstCandle()}
        overlays={overlays}
      />
      <div role="figure" aria-label={ticker ? `Candles of ${ticker}` : "Candles"} className="relative min-h-0 flex-1">
        <div ref={box} className="absolute inset-0" />
        {drawing && <Legend drawing={drawing} />}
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
        {(state === "none" || state === "lost") && (
          <p className="pointer-events-none absolute inset-0 z-10 grid place-items-center pb-6 text-[16px] text-white/65">{state === "none" ? "No candles yet." : "There are no candles right now."}</p>
        )}
      </div>
    </div>
  );
}

const NOOP_SUBSCRIBE = () => () => {};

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
    <button type="button" onClick={() => drawing.home()} aria-label="Back to the newest candle" title="Back to the newest candle" className="absolute bottom-[38px] right-[86px] z-10 grid size-[36px] place-items-center rounded-[9px] border border-white/20 bg-well text-white/80 transition-colors hover:border-white/45 hover:text-white">
      <ArrowLineRight size={18} weight="bold" />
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
