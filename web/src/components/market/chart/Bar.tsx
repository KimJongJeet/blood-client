"use client";

import {
  ArrowLineLeft,
  ArrowUUpLeft,
  ArrowUUpRight,
  Bell,
  Camera,
  CaretDown,
  ChartBar,
  ChartLine,
  ChartLineUp,
  Check,
  CornersIn,
  CornersOut,
  Eye,
  EyeSlash,
  Faders,
  type Icon,
  SlidersHorizontal,
  Trash,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { type Step, STEPS } from "@/lib/candles";
import { choose, toggleIndicator, type useChoice } from "./choice";
import type { Drawing, MarkRole } from "./draw";
import {
  type ChartStyle,
  INDICATOR_META,
  type IndicatorId,
} from "./indicators";
import { MarkerBadgeIcon } from "./MarkerBadgeIcon";
import {
  type OverlayLines,
  type OverlayPrefs,
  setAllLines,
  setAllMarks,
  toggleLineKind,
  toggleMarkRole,
} from "./Overlays";

const NOOP_SUBSCRIBE = () => () => {};

const CHIP =
  "h-[26px] whitespace-nowrap rounded-[6px] px-1.5 text-[11.5px] font-semibold tabular-nums transition-colors focus-visible:outline-offset-0 @min-[980px]:px-2 @min-[980px]:text-[12px]";
const ON = "bg-white/[0.11] text-white";
const OFF = "text-white/60 hover:bg-white/[0.06] hover:text-white";
const MENU =
  "absolute top-full z-30 mt-1.5 rounded-[10px] border border-white/15 bg-well p-1.5 shadow-[0_14px_36px_rgba(0,0,0,0.72)]";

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

const STYLE_OPTIONS: { id: ChartStyle; label: string; icon: Icon }[] = [
  { id: "candles", label: "Candles", icon: ChartBar },
  { id: "hollow", label: "Hollow Candles", icon: Faders },
  { id: "heikin", label: "Heikin Ashi", icon: ChartLineUp },
  { id: "line", label: "Line / Area", icon: ChartLine },
];

const INDICATOR_IDS: IndicatorId[] = ["ema9", "ema20", "ema50", "vwap", "bb"];

const MARK_ROWS: { role: MarkRole; label: string; hint?: string }[] = [
  { role: "dev", label: "Dev" },
  { role: "mine", label: "Mine" },
  { role: "sniper", label: "Snipers" },
  { role: "bundler", label: "Bundlers" },
  { role: "whale", label: "Whales", hint: "$1K+" },
];

const LINE_ROWS: { kind: keyof OverlayLines; label: string; style: "dashed" | "dotted"; color: string }[] = [
  { kind: "myAvgBuy", label: "My Avg Buy", style: "dashed", color: "#46c988" },
  { kind: "topHolders", label: "Top Holders Avg", style: "dotted", color: "rgba(70, 201, 136, 0.8)" },
  { kind: "ath", label: "ATH", style: "dotted", color: "rgba(247, 244, 243, 0.55)" },
];

type OpenMenu = "style" | "indicators" | "display" | null;

export type BarProps = {
  drawing: Drawing | null;
  choice: ReturnType<typeof useChoice>;
  full: boolean;
  onFull: () => void;
  onFirstCandle: () => void;
  onSnapshot: () => void;
  overlays: OverlayPrefs;
};

/** Pro single-row chart header: timeframes, series style, indicators, display options, alerts, unit switches, undo/redo, snapshot, and fullscreen. */
export function Bar({
  drawing,
  choice,
  full,
  onFull,
  onFirstCandle,
  onSnapshot,
  overlays,
}: BarProps) {
  const {
    step,
    what,
    unit,
    chartStyle,
    indicators,
    showVolume,
    showGrid,
    showWatermark,
    hideAll,
    cut,
  } = choice;

  const [openMenu, setOpenMenu] = useState<OpenMenu>(null);
  const menusRef = useRef<HTMLDivElement>(null);

  const subscribe = drawing ? drawing.view.subscribe : NOOP_SUBSCRIBE;
  const tool = useSyncExternalStore(
    subscribe,
    () => (drawing ? drawing.view.get().tool : "cursor"),
    () => "cursor",
  );
  const alertCount = useSyncExternalStore(
    subscribe,
    () => (drawing ? drawing.view.get().alertCount : 0),
    () => 0,
  );
  const canUndo = useSyncExternalStore(
    subscribe,
    () => (drawing ? drawing.view.get().canUndo : false),
    () => false,
  );
  const canRedo = useSyncExternalStore(
    subscribe,
    () => (drawing ? drawing.view.get().canRedo : false),
    () => false,
  );
  const drawingCount = useSyncExternalStore(
    subscribe,
    () => (drawing ? drawing.view.get().drawingCount : 0),
    () => 0,
  );

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (event: PointerEvent) => {
      if (menusRef.current && !menusRef.current.contains(event.target as Node)) {
        setOpenMenu(null);
      }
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

  const anyMarks =
    overlays.marks.dev ||
    overlays.marks.mine ||
    overlays.marks.sniper ||
    overlays.marks.bundler ||
    overlays.marks.whale;
  const anyLines = overlays.lines.myAvgBuy || overlays.lines.topHolders || overlays.lines.ath;
  const activeIndicatorsCount = INDICATOR_IDS.reduce(
    (sum, id) => sum + (indicators[id] ? 1 : 0),
    0,
  );
  const activeStyleMeta =
    STYLE_OPTIONS.find((item) => item.id === chartStyle) ?? STYLE_OPTIONS[0];
  const ActiveStyleIcon = activeStyleMeta.icon;
  const alertToolActive = tool === "alert";

  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-1 gap-y-1 border-b border-white/10 bg-[#0b0b0d] px-1.5 py-1 @min-[460px]:h-[36px] @min-[460px]:flex-nowrap @min-[460px]:py-0 @min-[960px]:px-2">
      {/* Left controls */}
      <div className="flex min-w-0 items-center gap-0.5">
        {/* Desktop timeframes */}
        <div role="group" aria-label="Candle interval" className="hidden gap-0.5 @min-[740px]:flex">
          {STEPS.map((one) => {
            const active = one === step;
            return (
              <button
                key={one}
                type="button"
                onClick={() => cut(one)}
                aria-pressed={active}
                aria-label={SPOKEN[one]}
                className={`relative ${CHIP} ${active ? ON : OFF}`}
              >
                {one}
                {active && (
                  <span
                    aria-hidden
                    className="absolute inset-x-1 bottom-0 h-[2px] rounded-full bg-blood"
                  />
                )}
              </button>
            );
          })}
        </div>

        <span aria-hidden className="mx-0.5 hidden h-4 w-px shrink-0 bg-white/10 @min-[740px]:block" />

        <div ref={menusRef} className="flex items-center gap-0.5">
          {/* Compact timeframe select on mobile or when Chart is dragged narrow */}
          <div className="relative mr-0.5 @min-[740px]:hidden">
            <select
              aria-label="Candle interval"
              value={step ?? "1m"}
              onChange={(event) => cut(event.target.value as Step)}
              className="h-[26px] cursor-pointer appearance-none rounded-[6px] border border-white/15 bg-white/[0.09] pl-2 pr-5 text-[11.5px] font-semibold tabular-nums text-white [color-scheme:dark]"
            >
              {STEPS.map((one) => (
                <option key={one} value={one}>
                  {one}
                </option>
              ))}
            </select>
            <CaretDown
              size={10}
              weight="bold"
              aria-hidden
              className="pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-white/85"
            />
          </div>

          {/* Chart Style dropdown */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu((now) => (now === "style" ? null : "style"))}
              aria-expanded={openMenu === "style"}
              aria-haspopup="menu"
              aria-label={`Chart style: ${activeStyleMeta.label}`}
              title={`Chart style: ${activeStyleMeta.label}`}
              className={`${CHIP} inline-flex items-center gap-0.5 ${openMenu === "style" ? ON : OFF}`}
            >
              <ActiveStyleIcon size={14} weight="bold" aria-hidden />
              <CaretDown
                size={9}
                weight="bold"
                aria-hidden
                className={`opacity-65 transition-transform ${openMenu === "style" ? "rotate-180" : ""}`}
              />
            </button>
            {openMenu === "style" && (
              <div role="menu" aria-label="Chart style" className={`${MENU} left-0 w-[178px]`}>
                <div className="px-2 py-1 text-[11px] font-medium text-white/45">Chart style</div>
                <div className="mt-0.5 flex flex-col gap-0.5">
                  {STYLE_OPTIONS.map(({ id, label, icon: Glyph }) => {
                    const active = chartStyle === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        onClick={() => {
                          choose({ chartStyle: id });
                          setOpenMenu(null);
                        }}
                        className={`flex h-7 w-full items-center gap-2 rounded-[7px] px-2 text-left text-[12.5px] transition-colors ${
                          active
                            ? "bg-white/[0.08] text-white"
                            : "text-white/60 hover:bg-white/[0.06] hover:text-white"
                        }`}
                      >
                        <Glyph size={14} weight={active ? "bold" : "regular"} aria-hidden />
                        <span className="font-medium">{label}</span>
                        <span className="ml-auto grid w-4 place-items-center text-accent">
                          {active && <Check size={13} weight="bold" aria-hidden />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* fx Indicators dropdown — flat unified hairline style with crimson bottom indicator */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu((now) => (now === "indicators" ? null : "indicators"))}
              aria-expanded={openMenu === "indicators"}
              aria-haspopup="menu"
              title="Technical indicators"
              className={`relative ${CHIP} inline-flex items-center gap-1 ${
                openMenu === "indicators" ? ON : activeIndicatorsCount > 0 ? "text-white hover:bg-white/[0.06]" : OFF
              }`}
            >
              <span aria-hidden className="font-serif text-[12.5px] italic leading-none text-white/85">
                fx
              </span>
              <span className="hidden @min-[860px]:inline">Indicators</span>
              {activeIndicatorsCount > 0 && (
                <span className="text-[10.5px] font-semibold tabular-nums text-accent">
                  {activeIndicatorsCount}
                </span>
              )}
              <CaretDown
                size={9}
                weight="bold"
                aria-hidden
                className={`opacity-65 transition-transform ${openMenu === "indicators" ? "rotate-180" : ""}`}
              />
              {activeIndicatorsCount > 0 && (
                <span
                  aria-hidden
                  className="absolute inset-x-1.5 bottom-0 h-[2px] rounded-full bg-blood"
                />
              )}
            </button>
            {openMenu === "indicators" && (
              <div role="menu" aria-label="Technical indicators" className={`${MENU} left-0 w-[228px]`}>
                <div className="flex items-center justify-between px-2 py-1 text-[11px] font-medium text-white/45">
                  <span>Indicators</span>
                  {activeIndicatorsCount > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        choose({
                          indicators: {
                            ema9: false,
                            ema20: false,
                            ema50: false,
                            vwap: false,
                            bb: false,
                          },
                        })
                      }
                      className="text-white/60 transition-colors hover:text-white"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <div className="mt-0.5 flex flex-col gap-0.5">
                  {INDICATOR_IDS.map((id) => {
                    const meta = INDICATOR_META[id];
                    const active = indicators[id];
                    return (
                      <button
                        key={id}
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={active}
                        title={meta.description}
                        onClick={() => toggleIndicator(id)}
                        className={`flex h-7 w-full items-center gap-2 rounded-[7px] px-2 text-left text-[12.5px] transition-colors ${
                          active
                            ? "text-white hover:bg-white/[0.08]"
                            : "text-white/55 hover:bg-white/[0.06] hover:text-white/85"
                        }`}
                      >
                        <span
                          aria-hidden
                          className="h-[2.5px] w-3.5 shrink-0 rounded-full"
                          style={{ backgroundColor: meta.color }}
                        />
                        <span className="font-medium">{meta.label}</span>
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

          {/* Unified Display dropdown */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu((now) => (now === "display" ? null : "display"))}
              aria-expanded={openMenu === "display"}
              aria-haspopup="menu"
              title="Display markers, price lines, and canvas layers"
              className={`${CHIP} inline-flex items-center gap-1 ${
                openMenu === "display" ? ON : OFF
              }`}
            >
              <SlidersHorizontal size={13} weight="bold" aria-hidden className="@min-[720px]:hidden" />
              <span className="hidden @min-[720px]:inline">Display</span>
              <CaretDown
                size={9}
                weight="bold"
                aria-hidden
                className={`opacity-65 transition-transform ${openMenu === "display" ? "rotate-180" : ""}`}
              />
            </button>
            {openMenu === "display" && (
              <div
                role="menu"
                aria-label="Chart display options"
                className={`${MENU} -left-10 max-h-[min(390px,calc(100vh-160px))] w-[238px] overflow-y-auto @min-[640px]:left-0`}
              >
                {/* Trade Markers */}
                <div className="flex items-center justify-between px-2 py-0.5 text-[11px] font-medium text-white/45">
                  <span>Trade markers</span>
                  <button
                    type="button"
                    onClick={() => setAllMarks(!anyMarks)}
                    className="text-white/60 transition-colors hover:text-white"
                  >
                    {anyMarks ? "Hide all" : "Show default"}
                  </button>
                </div>
                <div className="mt-0.5 flex flex-col gap-0.5">
                  {MARK_ROWS.map(({ role, label, hint }) => {
                    const active = overlays.marks[role];
                    return (
                      <button
                        key={role}
                        type="button"
                        role="menuitemcheckbox"
                        aria-checked={active}
                        onClick={() => toggleMarkRole(role)}
                        className={`flex h-[25px] w-full items-center gap-2 rounded-[6px] px-2 text-left text-[12px] transition-colors ${
                          active
                            ? "text-white hover:bg-white/[0.08]"
                            : "text-white/50 hover:bg-white/[0.06] hover:text-white/80"
                        }`}
                      >
                        <span
                          aria-hidden
                          className={`inline-flex shrink-0 items-center gap-1 transition-opacity ${
                            active ? "opacity-100" : "opacity-50"
                          }`}
                        >
                          <MarkerBadgeIcon role={role} buy={true} size={16} />
                          <MarkerBadgeIcon role={role} buy={false} size={16} />
                        </span>
                        <span className="inline-flex items-baseline gap-1.5 font-medium">
                          <span>{label}</span>
                          {hint && <span className="font-mono text-[10px] font-normal text-white/40">{hint}</span>}
                        </span>
                        <span className="ml-auto grid w-4 place-items-center text-white">
                          {active && <Check size={12} weight="bold" aria-hidden />}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className="my-1 h-px bg-white/10" />

                {/* Price Lines */}
                <div className="flex items-center justify-between px-2 py-0.5 text-[11px] font-medium text-white/45">
                  <span>Price lines</span>
                  <button
                    type="button"
                    onClick={() => setAllLines(!anyLines)}
                    className="text-white/60 transition-colors hover:text-white"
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
                        className={`flex h-[25px] w-full items-center gap-2 rounded-[6px] px-2 text-left text-[12px] transition-colors ${
                          active
                            ? "text-white hover:bg-white/[0.08]"
                            : "text-white/50 hover:bg-white/[0.06] hover:text-white/80"
                        }`}
                      >
                        <span
                          aria-hidden
                          className="w-3.5 shrink-0 border-t-2"
                          style={{ borderColor: color, borderStyle: style }}
                        />
                        <span className="font-medium">{label}</span>
                        <span className="ml-auto grid w-4 place-items-center text-white">
                          {active && <Check size={12} weight="bold" aria-hidden />}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <div className="my-1 h-px bg-white/10" />

                {/* Canvas layers — compact 3-column toggle row so menu never clips below chart pane */}
                <div className="px-2 py-0.5 text-[11px] font-medium text-white/45">Canvas</div>
                <div className="mt-0.5 grid grid-cols-3 gap-1 px-0.5">
                  <CanvasToggle
                    label="Volume"
                    checked={showVolume}
                    onToggle={() => choose({ showVolume: !showVolume })}
                  />
                  <CanvasToggle
                    label="Grid"
                    checked={showGrid}
                    onToggle={() => choose({ showGrid: !showGrid })}
                  />
                  <CanvasToggle
                    label="Mark"
                    title="Token watermark"
                    checked={showWatermark}
                    onToggle={() => choose({ showWatermark: !showWatermark })}
                  />
                </div>
              </div>
            )}
          </div>

          {/* Hide All overlays quick toggle — distinct label so it never reads as duplicate Eye icon */}
          <button
            type="button"
            onClick={() => choose({ hideAll: !hideAll })}
            aria-pressed={hideAll}
            aria-label={hideAll ? "Show markers and overlays" : "Hide all markers and overlays"}
            title={hideAll ? "Show all markers & lines" : "Hide all markers & lines"}
            className={`${CHIP} inline-flex items-center gap-1 @max-[720px]:w-[26px] @max-[720px]:justify-center @max-[720px]:px-0 ${
              hideAll ? "bg-white/[0.11] text-accent" : OFF
            }`}
          >
            {hideAll ? (
              <EyeSlash size={13} weight="bold" aria-hidden />
            ) : (
              <Eye size={13} weight="bold" aria-hidden />
            )}
            <span className="hidden @min-[720px]:inline">{hideAll ? "Show" : "Hide"}</span>
          </button>

          {/* First candle jump */}
          <button
            type="button"
            onClick={onFirstCandle}
            aria-label="Jump to first candle"
            title="Jump to first candle"
            className={`${CHIP} inline-flex items-center gap-1 @max-[940px]:w-[26px] @max-[940px]:justify-center @max-[940px]:px-0 ${OFF}`}
          >
            <ArrowLineLeft size={13} weight="bold" aria-hidden />
            <span className="hidden @min-[940px]:inline">First</span>
          </button>

          {/* Price alerts toggle: shown on mobile (<640px where DrawRail is hidden) or when alerts exist */}
          <button
            type="button"
            disabled={!drawing}
            onClick={() => drawing?.setTool(alertToolActive ? "cursor" : "alert")}
            aria-pressed={alertToolActive}
            aria-label={alertCount > 0 ? `Price alerts (${alertCount} active)` : "Drop price alert on chart"}
            title={alertToolActive ? "Click chart to place alert (Esc to cancel)" : "Drop price alert on chart"}
            className={`${CHIP} relative items-center gap-1 disabled:pointer-events-none disabled:opacity-40 ${
              alertCount > 0 || alertToolActive ? "inline-flex" : "inline-flex @min-[640px]:hidden"
            } ${alertToolActive ? "bg-white/[0.11] text-white" : OFF}`}
          >
            <Bell
              size={13}
              weight={alertToolActive || alertCount > 0 ? "bold" : "regular"}
              aria-hidden
              className={alertToolActive ? "text-accent" : ""}
            />
            {alertCount > 0 && (
              <span className="text-[10.5px] font-semibold tabular-nums text-accent">
                {alertCount}
              </span>
            )}
            {alertToolActive && (
              <span
                aria-hidden
                className="absolute inset-x-1 bottom-0 h-[2px] rounded-full bg-blood"
              />
            )}
          </button>

          {/* Mobile clear-drawings button when drawings exist (DrawRail is hidden < 640px) */}
          {drawingCount > 0 && (
            <button
              type="button"
              disabled={!drawing}
              onClick={() => drawing?.clearDrawings()}
              aria-label="Clear all chart drawings"
              title="Clear all drawings"
              className={`${CHIP} inline-flex w-[26px] items-center justify-center px-0 text-white/65 hover:bg-[#2b070c] hover:text-accent @min-[640px]:hidden`}
            >
              <Trash size={13} weight="regular" aria-hidden />
            </button>
          )}
        </div>
      </div>

      {/* Right controls */}
      <div className="flex shrink-0 items-center gap-1.5 @max-[440px]:w-full @max-[440px]:justify-between">
        <div className="flex items-center gap-1.5">
          <InlinePair
            name="Currency"
            value={unit}
            options={[
              ["usd", "USD"],
              ["sol", "SOL"],
            ]}
            onPick={(next) => choose({ unit: next })}
          />
          <span aria-hidden className="h-3.5 w-px bg-white/10" />
          <InlinePair
            name="Display metric"
            value={what}
            options={[
              ["cap", "MC"],
              ["price", "Price"],
            ]}
            onPick={(next) => choose({ what: next })}
          />
        </div>

        <div className="flex items-center gap-0.5">
          <span aria-hidden className="mr-0.5 hidden h-3.5 w-px bg-white/10 @min-[740px]:block" />

          <button
            type="button"
            disabled={!drawing || !canUndo}
            onClick={() => drawing?.undoDrawing()}
            aria-label="Undo drawing"
            title="Undo drawing (Ctrl+Z)"
            className={`${CHIP} hidden w-[24px] items-center justify-center px-0 disabled:pointer-events-none disabled:opacity-35 @min-[740px]:inline-flex ${OFF}`}
          >
            <ArrowUUpLeft size={13} weight="bold" aria-hidden />
          </button>
          <button
            type="button"
            disabled={!drawing || !canRedo}
            onClick={() => drawing?.redoDrawing()}
            aria-label="Redo drawing"
            title="Redo drawing (Ctrl+Shift+Z)"
            className={`${CHIP} hidden w-[24px] items-center justify-center px-0 disabled:pointer-events-none disabled:opacity-35 @min-[740px]:inline-flex ${OFF}`}
          >
            <ArrowUUpRight size={13} weight="bold" aria-hidden />
          </button>

          <button
            type="button"
            disabled={!drawing}
            onClick={onSnapshot}
            aria-label="Download chart PNG snapshot"
            title="Download PNG snapshot"
            className={`${CHIP} grid w-[26px] place-items-center px-0 disabled:pointer-events-none disabled:opacity-40 ${OFF}`}
          >
            <Camera size={14} weight="regular" aria-hidden />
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

function InlinePair<T extends string>({
  name,
  value,
  options,
  onPick,
}: {
  name: string;
  value: T;
  options: [[T, string], [T, string]];
  onPick: (next: T) => void;
}) {
  const [[firstVal, firstLabel], [secondVal, secondLabel]] = options;
  return (
    <div
      role="group"
      aria-label={name}
      className="inline-flex h-[26px] items-center text-[11.5px] font-semibold tabular-nums"
    >
      <button
        type="button"
        onClick={() => onPick(firstVal)}
        aria-pressed={value === firstVal}
        className={`rounded-[4px] px-1 py-0.5 transition-colors ${
          value === firstVal ? "text-bone" : "text-white/45 hover:text-white/75"
        }`}
      >
        {firstLabel}
      </button>
      <span aria-hidden className="select-none text-white/20">
        /
      </span>
      <button
        type="button"
        onClick={() => onPick(secondVal)}
        aria-pressed={value === secondVal}
        className={`rounded-[4px] px-1 py-0.5 transition-colors ${
          value === secondVal ? "text-bone" : "text-white/45 hover:text-white/75"
        }`}
      >
        {secondLabel}
      </button>
    </div>
  );
}

function CanvasToggle({
  label,
  title,
  checked,
  onToggle,
}: {
  label: string;
  title?: string;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitemcheckbox"
      aria-checked={checked}
      title={title}
      onClick={onToggle}
      className={`flex h-[26px] items-center justify-center gap-1 rounded-[6px] px-1.5 text-[11.5px] font-medium transition-colors ${
        checked
          ? "bg-white/[0.1] text-white hover:bg-white/[0.14]"
          : "text-white/50 hover:bg-white/[0.06] hover:text-white/80"
      }`}
    >
      <span>{label}</span>
    </button>
  );
}
