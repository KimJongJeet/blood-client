"use client";

import { useEffect, useState } from "react";
import { type Cut, type Step, STEPS } from "@/lib/candles";
import type { Market } from "@/lib/market";
import { createStore } from "@/lib/store";
import { type ChartStyle, DEFAULT_INDICATORS, type IndicatorId, type IndicatorPrefs } from "./indicators";

// What somebody has chosen on the bar of the chart. The browser remembers it.

/** How old a coin is. A step is remembered for all coins of about the same age: a day to a candle that suits an old one says
 *  nothing about a coin that is minutes old. */
export type Age = "new" | "minutes" | "hours" | "days" | "old";

const HOUR = 3_600_000;
/** Up to which age it is what, and the step it starts with. */
const AGES: [age: Age, until: number, step: Step][] = [
  ["new", HOUR / 6, "1s"],
  ["minutes", HOUR, "15s"],
  ["hours", 24 * HOUR, "1m"],
  ["days", 14 * 24 * HOUR, "15m"],
  ["old", Infinity, "15m"],
];

const CHART_STYLES: readonly ChartStyle[] = ["candles", "hollow", "heikin", "line"];

export type Choice = Pick<Cut, "what" | "unit"> & {
  log: boolean;
  percent: boolean;
  autoScale: boolean;
  chartStyle: ChartStyle;
  indicators: IndicatorPrefs;
  showVolume: boolean;
  showGrid: boolean;
  showWatermark: boolean;
  hideAll: boolean;
  steps: Partial<Record<Age, Step>>;
};

const DEFAULT_CHOICE: Choice = {
  what: "cap",
  unit: "usd",
  log: false,
  percent: false,
  autoScale: true,
  chartStyle: "candles",
  indicators: { ...DEFAULT_INDICATORS },
  showVolume: true,
  showGrid: true,
  showWatermark: true,
  hideAll: false,
  steps: {},
};

const KEY = "blood:chart";
const choice = createStore<Choice>(DEFAULT_CHOICE);
let hydrated = false;

function isChartStyle(value: unknown): value is ChartStyle {
  return typeof value === "string" && (CHART_STYLES as readonly string[]).includes(value);
}

function parseIndicators(raw: unknown): IndicatorPrefs {
  const input = raw && typeof raw === "object" ? (raw as Partial<Record<IndicatorId, unknown>>) : {};
  return {
    ema9: typeof input.ema9 === "boolean" ? input.ema9 : DEFAULT_INDICATORS.ema9,
    ema20: typeof input.ema20 === "boolean" ? input.ema20 : DEFAULT_INDICATORS.ema20,
    ema50: typeof input.ema50 === "boolean" ? input.ema50 : DEFAULT_INDICATORS.ema50,
    vwap: typeof input.vwap === "boolean" ? input.vwap : DEFAULT_INDICATORS.vwap,
    bb: typeof input.bb === "boolean" ? input.bb : DEFAULT_INDICATORS.bb,
  };
}

function remembered(): Partial<Choice> {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const kept = JSON.parse(raw) as Partial<Choice>;
    if (!kept || typeof kept !== "object") return {};
    const steps = Object.fromEntries(
      AGES.flatMap(([age]) => (STEPS.includes(kept.steps?.[age] as Step) ? [[age, kept.steps![age]]] : [])),
    );
    const log = kept.log === true;
    const percent = !log && kept.percent === true;
    return {
      what: kept.what === "price" ? "price" : "cap",
      unit: kept.unit === "sol" ? "sol" : "usd",
      log,
      percent,
      autoScale: typeof kept.autoScale === "boolean" ? kept.autoScale : DEFAULT_CHOICE.autoScale,
      chartStyle: isChartStyle(kept.chartStyle) ? kept.chartStyle : DEFAULT_CHOICE.chartStyle,
      indicators: parseIndicators(kept.indicators),
      showVolume: typeof kept.showVolume === "boolean" ? kept.showVolume : DEFAULT_CHOICE.showVolume,
      showGrid: typeof kept.showGrid === "boolean" ? kept.showGrid : DEFAULT_CHOICE.showGrid,
      showWatermark: typeof kept.showWatermark === "boolean" ? kept.showWatermark : DEFAULT_CHOICE.showWatermark,
      hideAll: kept.hideAll === true,
      steps,
    };
  } catch {
    return {};
  }
}

function persist(next: Choice) {
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Without a place to keep it the choice holds until the page is closed.
  }
}

export function choose(change: Partial<Choice>) {
  const next: Partial<Choice> = { ...change };
  // Logarithmic and percentage price scales are mutually exclusive.
  if (next.percent === true) {
    next.log = false;
  } else if (next.log === true) {
    next.percent = false;
  }
  choice.set(next);
  persist(choice.get());
}

export function toggleIndicator(id: IndicatorId) {
  const current = choice.get();
  choose({
    indicators: {
      ...current.indicators,
      [id]: !current.indicators[id],
    },
  });
}

/** Seconds to wait for the coin's age before the chart begins without it. */
const PATIENCE = 2.5;

/** What is chosen for this coin. `step` is null until its age is known, and does not change when it gets older. */
export function useChoice(market: Market | null) {
  const { steps, ...rest } = choice.use();
  const [age, setAge] = useState<Age | null>(null);
  useEffect(() => {
    if (hydrated) return;
    hydrated = true;
    choice.set(remembered());
  }, []);
  useEffect(() => {
    if (age) return;
    if (market) return setAge(market.made ? AGES.find(([, until]) => Date.now() - market.made! < until)![0] : "hours");
    const timer = setTimeout(() => setAge("hours"), PATIENCE * 1000);
    return () => clearTimeout(timer);
  }, [market, age]);
  const step = age && (steps[age] ?? AGES.find(([name]) => name === age)![2]);
  // A coin with a price and without a market cap has candles of its price only.
  const what = market?.price && !market.cap ? "price" : rest.what;
  return { ...rest, what, step, cut: (to: Step) => age && choose({ steps: { ...steps, [age]: to } }) };
}
