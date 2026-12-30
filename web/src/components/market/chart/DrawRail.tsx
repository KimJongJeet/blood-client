"use client";

import {
  Bell,
  Crosshair,
  Eye,
  EyeSlash,
  type Icon,
  LineSegment,
  Magnet,
  Minus,
  Rectangle,
  Rows,
  Ruler,
  Trash,
} from "@phosphor-icons/react";
import { useSyncExternalStore } from "react";
import type { Drawing } from "./draw";
import type { DrawTool } from "./drawings-primitive";

const NOOP_SUBSCRIBE = () => () => {};

const TOOLS: { id: DrawTool; icon: Icon; label: string; title: string }[] = [
  { id: "cursor", icon: Crosshair, label: "Cursor", title: "Cursor (Esc)" },
  { id: "trend", icon: LineSegment, label: "Trend line", title: "Trend line" },
  { id: "hline", icon: Minus, label: "Horizontal ray", title: "Horizontal ray" },
  { id: "fib", icon: Rows, label: "Fib retracement", title: "Fib retracement" },
  { id: "measure", icon: Ruler, label: "Measure range", title: "Measure price & % range" },
  { id: "box", icon: Rectangle, label: "Support / resistance zone", title: "Support / resistance zone" },
  { id: "alert", icon: Bell, label: "Price alert", title: "Drop price alert on chart" },
];

export type DrawRailProps = {
  drawing: Drawing | null;
};

/** Left vertical drawing rail modeled after pro charting terminals, hidden on narrow containers. */
export function DrawRail({ drawing }: DrawRailProps) {
  const subscribe = drawing ? drawing.view.subscribe : NOOP_SUBSCRIBE;

  const tool = useSyncExternalStore(
    subscribe,
    () => (drawing ? drawing.view.get().tool : ("cursor" as DrawTool)),
    () => "cursor" as DrawTool,
  );
  const magnet = useSyncExternalStore(
    subscribe,
    () => (drawing ? drawing.view.get().magnet : false),
    () => false,
  );
  const drawingsHidden = useSyncExternalStore(
    subscribe,
    () => (drawing ? drawing.view.get().drawingsHidden : false),
    () => false,
  );
  const drawingCount = useSyncExternalStore(
    subscribe,
    () => (drawing ? drawing.view.get().drawingCount : 0),
    () => 0,
  );
  const selectedDrawingId = useSyncExternalStore(
    subscribe,
    () => (drawing ? drawing.view.get().selectedDrawingId : null),
    () => null,
  );

  const disabled = !drawing;
  const hasDrawings = drawingCount > 0;
  const trashLabel = selectedDrawingId ? "Delete selected drawing" : "Clear all drawings";

  return (
    <aside
      aria-label="Chart drawing tools"
      className="hidden min-h-0 w-[36px] shrink-0 flex-col items-center gap-0.5 overflow-y-auto border-r border-white/10 bg-[#0b0b0d] py-1.5 [scrollbar-width:none] @min-[640px]:flex [&>*]:shrink-0"
    >
      {TOOLS.map(({ id, icon: Glyph, label, title }) => {
        const active = tool === id;
        return (
          <button
            key={id}
            type="button"
            disabled={disabled}
            onClick={() => drawing?.setTool(active && id !== "cursor" ? "cursor" : id)}
            aria-pressed={active}
            aria-label={label}
            title={title}
            className={`relative grid size-[26px] place-items-center rounded-[6px] transition-colors focus-visible:-outline-offset-2 disabled:pointer-events-none disabled:opacity-40 ${
              active
                ? "border border-accent/45 bg-blood/20 text-white"
                : "text-[#9c9ba6] hover:bg-white/[0.08] hover:text-white"
            }`}
          >
            <Glyph size={15} weight={active ? "bold" : "regular"} aria-hidden />
          </button>
        );
      })}

      <span aria-hidden className="my-1 h-px w-4 bg-white/10" />

      <button
        type="button"
        disabled={disabled}
        onClick={() => drawing?.setMagnet(!magnet)}
        aria-pressed={magnet}
        aria-label={magnet ? "Disable OHLC magnet snap" : "Enable OHLC magnet snap"}
        title={magnet ? "Magnet snap ON (OHLC)" : "Magnet snap (OHLC)"}
        className={`grid size-[26px] place-items-center rounded-[6px] transition-colors focus-visible:-outline-offset-2 disabled:pointer-events-none disabled:opacity-40 ${
          magnet
            ? "bg-amber-500/15 text-amber-400 hover:bg-amber-500/20"
            : "text-[#9c9ba6] hover:bg-white/[0.08] hover:text-white"
        }`}
      >
        <Magnet size={15} weight={magnet ? "fill" : "regular"} aria-hidden />
      </button>

      <button
        type="button"
        disabled={disabled || (!hasDrawings && !drawingsHidden)}
        onClick={() => drawing?.setDrawingsHidden(!drawingsHidden)}
        aria-pressed={drawingsHidden}
        aria-label={drawingsHidden ? "Show all drawings" : "Hide all drawings"}
        title={drawingsHidden ? "Show drawings" : "Hide drawings"}
        className={`grid size-[26px] place-items-center rounded-[6px] transition-colors focus-visible:-outline-offset-2 disabled:pointer-events-none disabled:opacity-45 ${
          drawingsHidden
            ? "bg-white/[0.11] text-accent"
            : "text-[#9c9ba6] hover:bg-white/[0.08] hover:text-white"
        }`}
      >
        {drawingsHidden ? (
          <EyeSlash size={15} weight="bold" aria-hidden />
        ) : (
          <Eye size={15} weight="regular" aria-hidden />
        )}
      </button>

      <button
        type="button"
        disabled={disabled || !hasDrawings}
        onClick={() => {
          if (!drawing) return;
          if (selectedDrawingId) drawing.deleteSelectedDrawing();
          else drawing.clearDrawings();
        }}
        aria-label={trashLabel}
        title={trashLabel}
        className={`grid size-[26px] place-items-center rounded-[6px] transition-colors focus-visible:-outline-offset-2 disabled:pointer-events-none disabled:opacity-45 ${
          selectedDrawingId
            ? "text-accent hover:bg-[#2b070c] hover:text-white"
            : "text-[#9c9ba6] hover:bg-[#2b070c] hover:text-accent"
        }`}
      >
        <Trash size={15} weight="regular" aria-hidden />
      </button>
    </aside>
  );
}
