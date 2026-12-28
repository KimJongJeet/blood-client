"use client";

import { useState } from "react";
import { percent } from "@/lib/token";

const LOOK = "h-11 rounded-[12px] border text-[17px] font-semibold tabular-nums transition-colors";

/** A few percentages to choose from and a field for any other one. They are counted in hundredths of a percent. */
export function Rates({ name, value, onChange, choices, most }: { name: string; value: number; onChange: (value: number) => void; choices: number[]; most: number }) {
  const [text, setText] = useState(choices.includes(value) ? "" : String(value / 100));
  const type = (next: string) => {
    const typed = next.replace(",", ".").replace(/[^\d.]/g, "").slice(0, 5);
    setText(typed);
    const rate = Math.round(Number(typed) * 100);
    if (rate >= 1 && rate <= most) onChange(rate);
  };
  return (
    <div role="group" aria-label={name} className="grid grid-cols-[repeat(4,1fr)_1.25fr] gap-2">
      {choices.map((one) => (
        <button key={one} type="button" aria-pressed={!text && one === value} onClick={() => (setText(""), onChange(one))} className={`${LOOK} ${!text && one === value ? "border-blood bg-blood" : "border-white/15 hover:border-accent/60 hover:bg-[#2a0b0f]"}`}>
          {percent(one / 10_000)}
        </button>
      ))}
      <label className={`${LOOK} flex items-center px-2.5 focus-within:border-accent ${text ? "border-blood bg-blood/25" : "border-white/15"}`}>
        <span className="sr-only">Another {name.toLowerCase()}, up to {percent(most / 10_000)}</span>
        <input value={text} onChange={(event) => type(event.target.value)} inputMode="decimal" autoComplete="off" placeholder="Other" className="w-full min-w-0 bg-transparent text-center outline-none placeholder:font-medium placeholder:text-white/55" />
        {text && "%"}
      </label>
    </div>
  );
}
