"use client";

import { useEffect, useState } from "react";
import { type Cut, type Step, STEPS } from "@/lib/candles";
import type { Market } from "@/lib/market";
import { createStore } from "@/lib/store";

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
  ["old", Infinity, "1h"],
];

type Choice = Pick<Cut, "what" | "unit"> & { log: boolean; steps: Partial<Record<Age, Step>> };

const KEY = "blood:chart";
const choice = createStore<Choice>({ what: "cap", unit: "usd", log: false, steps: {} });

function remembered(): Partial<Choice> {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Choice>;
    const steps = Object.fromEntries(AGES.flatMap(([age]) => (STEPS.includes(kept.steps?.[age] as Step) ? [[age, kept.steps![age]]] : [])));
    return { what: kept.what === "price" ? "price" : "cap", unit: kept.unit === "sol" ? "sol" : "usd", log: kept.log === true, steps };
  } catch {
    return {};
  }
}

export function choose(change: Partial<Choice>) {
  choice.set(change);
  try {
    localStorage.setItem(KEY, JSON.stringify(choice.get()));
  } catch {
    // Without a place to keep it the choice holds until the page is closed.
  }
}

/** Seconds to wait for the coin's age before the chart begins without it. */
const PATIENCE = 2.5;

/** What is chosen for this coin. `step` is null until its age is known, and does not change when it gets older. */
export function useChoice(market: Market | null) {
  const { steps, ...rest } = choice.use();
  const [age, setAge] = useState<Age | null>(null);
  useEffect(() => choice.set(remembered()), []);
  useEffect(() => {
    if (age) return;
    if (market) return setAge(market.made ? AGES.find(([, until]) => Date.now() - market.made! < until)![0] : "old");
    const timer = setTimeout(() => setAge("hours"), PATIENCE * 1000);
    return () => clearTimeout(timer);
  }, [market, age]);
  const step = age && (steps[age] ?? AGES.find(([name]) => name === age)![2]);
  return { ...rest, step, cut: (to: Step) => age && choose({ steps: { ...steps, [age]: to } }) };
}
