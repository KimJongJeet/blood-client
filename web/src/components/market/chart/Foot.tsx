"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { choose, type useChoice } from "./choice";
import type { Drawing } from "./draw";

const NOOP_SUBSCRIBE = () => () => {};

const RANGE_PRESETS: { label: string; value: number | "all"; title: string }[] = [
  { label: "15m", value: 900, title: "Zoom to last 15 minutes" },
  { label: "1h", value: 3600, title: "Zoom to last 1 hour" },
  { label: "6h", value: 21600, title: "Zoom to last 6 hours" },
  { label: "1d", value: 86400, title: "Zoom to last 24 hours" },
  { label: "All", value: "all", title: "Fit all loaded candles" },
];

function formatLocalClock(date: Date): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absMin = Math.abs(offsetMin);
  const hrs = Math.floor(absMin / 60);
  const mins = absMin % 60;
  const tz = mins ? `UTC${sign}${hrs}:${String(mins).padStart(2, "0")}` : `UTC${sign}${hrs}`;
  return `${hh}:${mm}:${ss} ${tz}`;
}

function formatCountdown(raw: number | string | null | undefined): string | null {
  if (raw == null) return null;
  if (typeof raw === "string") return raw.trim() || null;
  if (!Number.isFinite(raw) || raw < 0) return null;
  const total = Math.floor(raw);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export type FootProps = {
  drawing: Drawing | null;
  choice: ReturnType<typeof useChoice>;
};

/** TradingView-style bottom range, clock, countdown, and price-scale strip (26px tall). */
export function Foot({ drawing, choice }: FootProps) {
  const { log, percent, autoScale } = choice;
  const [clock, setClock] = useState<string>("");

  useEffect(() => {
    const tick = () => setClock(formatLocalClock(new Date()));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, []);

  const subscribe = drawing ? drawing.view.subscribe : NOOP_SUBSCRIBE;
  const liveAutoScale = useSyncExternalStore(
    subscribe,
    () => (drawing ? drawing.view.get().autoScale : autoScale),
    () => autoScale,
  );
  const rawCountdown = useSyncExternalStore(
    subscribe,
    () => (drawing ? drawing.view.get().countdown : null),
    () => null,
  );

  const countdown = formatCountdown(rawCountdown);
  const isAuto = liveAutoScale ?? autoScale;

  const handleAutoClick = () => {
    if (!isAuto) {
      choose({ autoScale: true });
      drawing?.setScaleMode({ log, percent, autoScale: true });
    } else {
      choose({ autoScale: false });
      drawing?.setScaleMode({ log, percent, autoScale: false });
    }
  };

  return (
    <div className="flex h-[26px] shrink-0 items-center justify-between border-t border-white/10 bg-[#0b0b0d] px-2 text-[11px] tabular-nums select-none">
      {/* Quick range zoom presets */}
      <div role="group" aria-label="Visible range zoom" className="flex items-center gap-0.5">
        {RANGE_PRESETS.map((preset) => (
          <button
            key={preset.label}
            type="button"
            disabled={!drawing}
            onClick={() => drawing?.setRangeWindow(preset.value)}
            title={preset.title}
            className="rounded-[4px] px-1.5 py-0.5 font-medium text-white/55 transition-colors hover:bg-white/[0.06] hover:text-white disabled:pointer-events-none disabled:opacity-40"
          >
            {preset.label}
          </button>
        ))}
      </div>

      {/* Live local clock, candle countdown, and scale mode toggles */}
      <div className="flex items-center gap-1.5">
        {countdown && (
          <span
            title="Time until current candle closes"
            className="hidden text-white/45 @min-[520px]:inline"
          >
            Next <span className="text-white/75">{countdown}</span>
          </span>
        )}
        {clock && (
          <span className="hidden text-white/50 @min-[420px]:inline">{clock}</span>
        )}

        <span aria-hidden className="hidden h-3 w-px bg-white/12 @min-[420px]:block" />

        <div role="group" aria-label="Price scale mode" className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => choose({ percent: !percent })}
            aria-pressed={percent}
            aria-label="Percentage scale"
            title="Percentage scale"
            className={`rounded-[4px] px-1.5 py-0.5 font-semibold transition-colors ${
              percent
                ? "text-accent hover:bg-white/[0.06]"
                : "text-white/50 hover:bg-white/[0.06] hover:text-white"
            }`}
          >
            %
          </button>
          <button
            type="button"
            onClick={() => choose({ log: !log })}
            aria-pressed={log}
            aria-label="Logarithmic scale"
            title="Logarithmic scale"
            className={`rounded-[4px] px-1.5 py-0.5 font-semibold transition-colors ${
              log
                ? "text-accent hover:bg-white/[0.06]"
                : "text-white/50 hover:bg-white/[0.06] hover:text-white"
            }`}
          >
            log
          </button>
          <button
            type="button"
            onClick={handleAutoClick}
            aria-pressed={isAuto}
            aria-label="Auto-fit price scale"
            title={isAuto ? "Auto scale ON (click to toggle)" : "Reset auto scale"}
            className={`rounded-[4px] px-1.5 py-0.5 font-semibold transition-colors ${
              isAuto
                ? "text-accent hover:bg-white/[0.06]"
                : "text-white/50 hover:bg-white/[0.06] hover:text-white"
            }`}
          >
            auto
          </button>
        </div>
      </div>
    </div>
  );
}
