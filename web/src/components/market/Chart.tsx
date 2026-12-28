"use client";

import { ArrowLineRight } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import type { Spare } from "@/lib/candles";
import { plain } from "@/lib/format";
import type { Market } from "@/lib/market";
import { Bar } from "./chart/Bar";
import { useChoice } from "./chart/choice";
import { Creator } from "./chart/Creator";
import { Drawing, type Track } from "./chart/draw";
import { follow, type State } from "./chart/follow";
import { Legend } from "./chart/Legend";

type Props = { mint: string; market: Market | null; sol: number | null };

/** The coin's candles. It fills the box it stands in. */
export function Chart(props: Props) {
  // Another coin gets a chart of its own, and nothing of the last one stays behind.
  return <Board key={props.mint} {...props} />;
}

function Board({ mint, market, sol }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const tracks = useRef(new Map<string, Track>());
  const spare = useRef<Spare>({ pool: null, supply: null, sol: null });
  spare.current = { pool: market?.pool ?? null, supply: market?.supply ?? null, sol };
  const [drawing, setDrawing] = useState<Drawing | null>(null);
  const [state, setState] = useState<State>("wait");
  const choice = useChoice(market);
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
      <Bar choice={choice} full={!!full} onFull={toggle} />
      <div role="figure" aria-label={ticker ? `Candles of ${ticker}` : "Candles"} className="relative min-h-0 flex-1">
        <div ref={box} className="absolute inset-0" />
        {drawing && <Legend drawing={drawing} />}
        {drawing && <Newest drawing={drawing} />}
        {drawing && market?.maker && <Creator drawing={drawing} mint={mint} maker={market.maker} />}
        {(state === "none" || state === "lost") && (
          <p className="pointer-events-none absolute inset-0 z-10 grid place-items-center pb-6 text-[16px] text-white/65">{state === "none" ? "No candles yet." : "There are no candles right now."}</p>
        )}
      </div>
    </div>
  );
}

/** The way back for somebody who has scrolled into the past. */
function Newest({ drawing }: { drawing: Drawing }) {
  const { away } = drawing.view.use();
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
