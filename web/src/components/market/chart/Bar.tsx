"use client";

import { ArrowLineLeft, CaretDown, Check, CornersIn, CornersOut } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { type Step, STEPS } from "@/lib/candles";
import { choose, type useChoice } from "./choice";
import type { MarkRole } from "./draw";
import { type OverlayLines, type OverlayPrefs, setAllLines, setAllMarks, toggleLineKind, toggleMarkRole } from "./Overlays";

const CHIP =
  "h-[26px] whitespace-nowrap rounded-[6px] px-1.5 text-[11.5px] font-semibold tabular-nums transition-colors focus-visible:outline-offset-0 @min-[960px]:px-2 @min-[960px]:text-[12px]";
const ON = "bg-white/[0.13] text-white";
const OFF = "text-white/60 hover:bg-white/[0.07] hover:text-white";
const MENU =
  "absolute top-full z-30 mt-1.5 w-[216px] rounded-[10px] border border-white/15 bg-well p-1.5 shadow-[0_14px_36px_rgba(0,0,0,0.68)]";

const SPOKEN: Record<Step, string> = {
  "1s": "1 second",
  "15s": "15 seconds",
  "1m": "1 minute",
  "5m": "5 minutes",
  "15m": "15 minutes",
  "1h": "1 hour",
  "4h": "4 hours",
  "1d": "1 day",
};

const MARK_ROWS: { role: MarkRole; label: string; keyText: string; up: string; down: string }[] = [
  { role: "dev", label: "Dev", keyText: "DB / DS", up: "#46c988", down: "#f0454f" },
  { role: "mine", label: "Mine", keyText: "B / S", up: "#f7f4f3", down: "#ff6f68" },
  { role: "bundler", label: "Bundlers", keyText: "BND", up: "#f59e0b", down: "#d3202b" },
  { role: "whale", label: "Whales", keyText: "W · $1K+", up: "#46c988", down: "#f0454f" },
];

const LINE_ROWS: { kind: keyof OverlayLines; label: string; style: "dashed" | "dotted"; color: string }[] = [
  { kind: "myAvgBuy", label: "My Avg Buy", style: "dashed", color: "#46c988" },
  { kind: "topHolders", label: "Top Holders Avg", style: "dotted", color: "rgba(70, 201, 136, 0.8)" },
  { kind: "ath", label: "ATH", style: "dotted", color: "rgba(247, 244, 243, 0.55)" },
];

export type BarProps = {
  choice: ReturnType<typeof useChoice>;
  full: boolean;
  onFull: () => void;
  onFirstCandle: () => void;
  overlays: OverlayPrefs;
};

/** Chart toolbar: candle interval, overlays, first-candle jump, scale, and fullscreen controls. */
export function Bar({ choice, full, onFull, onFirstCandle, overlays }: BarProps) {
  const { step, what, unit, log, cut } = choice;
  const [openMenu, setOpenMenu] = useState<"marks" | "lines" | null>(null);
  const menusRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (event: PointerEvent) => {
      if (menusRef.current && !menusRef.current.contains(event.target as Node)) setOpenMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpenMenu(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  const anyMarks = overlays.marks.dev || overlays.marks.mine || overlays.marks.bundler || overlays.marks.whale;
  const anyLines = overlays.lines.myAvgBuy || overlays.lines.topHolders || overlays.lines.ath;

  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-1 gap-y-1 border-b border-white/10 px-1.5 py-1 @min-[640px]:h-[36px] @min-[640px]:flex-nowrap @min-[640px]:py-0 @min-[960px]:px-2">
      <div className="flex min-w-0 items-center gap-0.5">
        <div role="group" aria-label="Length of a candle" className="hidden gap-0.5 @min-[640px]:flex">
          {STEPS.map((one) => (
            <button
              key={one}
              type="button"
              onClick={() => cut(one)}
              aria-pressed={one === step}
              aria-label={SPOKEN[one]}
              className={`relative ${CHIP} ${one === step ? "bg-white/[0.11] text-white" : OFF}`}
            >
              {one}
              {one === step && (
                <span aria-hidden className="absolute inset-x-1 bottom-0 h-[2px] rounded-full bg-blood" />
              )}
            </button>
          ))}
        </div>

        <span aria-hidden className="mx-0.5 hidden h-4 w-px shrink-0 bg-white/10 @min-[640px]:block" />

        <div ref={menusRef} className="flex items-center gap-0.5">
          {/* Compact timeframe select on narrow screens so mobile toolbar stays 1–2 crisp rows */}
          <div className="relative mr-0.5 @min-[640px]:hidden">
            <select
              aria-label="Length of a candle"
              value={step ?? "1m"}
              onChange={(event) => cut(event.target.value as Step)}
              className="h-[26px] cursor-pointer appearance-none rounded-[6px] border border-white/15 bg-white/[0.09] pl-2 pr-5 text-[11.5px] font-semibold tabular-nums text-white [color-scheme:dark]"
            >
              {STEPS.map((one) => (
                <option key={one} value={one}>{one}</option>
              ))}
            </select>
            <CaretDown size={10} weight="bold" aria-hidden className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-white/85" />
          </div>

          <button
            type="button"
            onClick={onFirstCandle}
            aria-label="Jump to first candle"
            title="Jump to first candle"
            className={`${CHIP} inline-flex items-center gap-1 @max-[860px]:w-[26px] @max-[860px]:justify-center @max-[860px]:px-0 ${OFF}`}
          >
            <ArrowLineLeft size={13} weight="bold" aria-hidden />
            <span className="@max-[860px]:hidden">First</span>
          </button>

          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu((now) => (now === "marks" ? null : "marks"))}
              aria-expanded={openMenu === "marks"}
              aria-haspopup="menu"
              title="Toggle trade markers"
              className={`${CHIP} inline-flex items-center gap-0.5 ${anyMarks ? ON : OFF}`}
            >
              <span>Marks</span>
              <CaretDown
                size={10}
                weight="bold"
                aria-hidden
                className={`opacity-70 transition-transform ${openMenu === "marks" ? "rotate-180" : ""}`}
              />
            </button>
            {openMenu === "marks" && (
              <div role="menu" aria-label="Trade markers" className={`${MENU} left-0`}>
                <div className="flex items-center justify-between px-2 py-1 text-[12px] text-white/50">
                  <span>Trade markers</span>
                  <button
                    type="button"
                    onClick={() => setAllMarks(!anyMarks)}
                    className="font-medium text-white/65 transition-colors hover:text-white"
                  >
                    {anyMarks ? "Hide all" : "Show default"}
                  </button>
                </div>
                <div className="mt-0.5 flex flex-col gap-0.5">
                  {MARK_ROWS.map(({ role, label, keyText, up, down }) => {
                    const active = overlays.marks[role];
                    return (
                      <button
                        key={role}
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={active}
                        onClick={() => toggleMarkRole(role)}
                        className={`flex h-8 w-full items-center gap-2 rounded-[8px] px-2 text-left text-[13px] transition-colors ${active ? "text-white hover:bg-white/[0.08]" : "text-white/50 hover:bg-white/[0.06] hover:text-white/80"}`}
                      >
                        <span aria-hidden className="flex w-3.5 shrink-0 items-center justify-center gap-0.5">
                          <span className="size-[6px] rounded-[2px]" style={{ backgroundColor: up }} />
                          <span className="size-[6px] rounded-[2px]" style={{ backgroundColor: down }} />
                        </span>
                        <span className="font-medium">{label}</span>
                        <span className="ml-auto font-mono text-[11px] text-white/40">{keyText}</span>
                        <span className="grid w-4 place-items-center text-white">
                          {active && <Check size={13} weight="bold" aria-hidden />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu((now) => (now === "lines" ? null : "lines"))}
              aria-expanded={openMenu === "lines"}
              aria-haspopup="menu"
              title="Toggle horizontal price lines"
              className={`${CHIP} inline-flex items-center gap-0.5 ${anyLines ? ON : OFF}`}
            >
              <span>Lines</span>
              <CaretDown
                size={10}
                weight="bold"
                aria-hidden
                className={`opacity-70 transition-transform ${openMenu === "lines" ? "rotate-180" : ""}`}
              />
            </button>
            {openMenu === "lines" && (
              <div role="menu" aria-label="Horizontal price lines" className={`${MENU} -left-8 @min-[640px]:left-0`}>
                <div className="flex items-center justify-between px-2 py-1 text-[12px] text-white/50">
                  <span>Price lines</span>
                  <button
                    type="button"
                    onClick={() => setAllLines(!anyLines)}
                    className="font-medium text-white/65 transition-colors hover:text-white"
                  >
                    {anyLines ? "Hide all" : "Show all"}
                  </button>
                </div>
                <div className="mt-0.5 flex flex-col gap-0.5">
                  {LINE_ROWS.map(({ kind, label, style, color }) => {
                    const active = overlays.lines[kind];
                    return (
                      <button
                        key={kind}
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={active}
                        onClick={() => toggleLineKind(kind)}
                        className={`flex h-8 w-full items-center gap-2 rounded-[8px] px-2 text-left text-[13px] transition-colors ${active ? "text-white hover:bg-white/[0.08]" : "text-white/50 hover:bg-white/[0.06] hover:text-white/80"}`}
                      >
                        <span
                          aria-hidden
                          className="w-4 shrink-0 border-t-2"
                          style={{ borderColor: color, borderStyle: style }}
                        />
                        <span className="font-medium">{label}</span>
                        <span className="ml-auto grid w-4 place-items-center text-white">
                          {active && <Check size={13} weight="bold" aria-hidden />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1 @max-[440px]:w-full @max-[440px]:justify-between">
        <div className="flex items-center gap-1">
          <Switch name="Shown as" at={what} of={[["cap", "MC"], ["price", "Price"]]} pick={(next) => choose({ what: next })} />
          <Switch name="Currency" at={unit} of={[["usd", "USD"], ["sol", "SOL"]]} pick={(next) => choose({ unit: next })} />
        </div>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => choose({ log: !log })}
            aria-pressed={log}
            aria-label="Logarithmic scale"
            title="Logarithmic scale"
            className={`${CHIP} ${log ? ON : OFF}`}
          >
            Log
          </button>
          <button
            type="button"
            onClick={onFull}
            aria-pressed={full}
            aria-label={full ? "Leave full screen" : "Full screen"}
            title={full ? "Leave full screen" : "Full screen"}
            className={`${CHIP} grid w-[26px] place-items-center px-0 ${OFF}`}
          >
            {full ? <CornersIn size={14} weight="bold" /> : <CornersOut size={14} weight="bold" />}
          </button>
        </div>
      </div>
    </div>
  );
}

function Switch<T extends string>({ name, at, of, pick }: { name: string; at: T; of: [T, string][]; pick: (one: T) => void }) {
  return (
    <div role="group" aria-label={name} className="flex rounded-[7px] border border-white/10">
      {of.map(([one, text]) => (
        <button
          key={one}
          type="button"
          onClick={() => pick(one)}
          aria-pressed={one === at}
          className={`${CHIP} -my-px first:-ml-px last:-mr-px ${one === at ? ON : OFF}`}
        >
          {text}
        </button>
      ))}
    </div>
  );
}
