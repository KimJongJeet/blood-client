"use client";

import { useState } from "react";
import { Pixels } from "../Pixels";

/** What can be pressed on the machine, in the frame and the font of the menu. */
export const KEY = "pixel-box inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap font-pixel leading-none transition-colors";
/** One that is on. */
export const LIT = "text-white [--edge:#ff8470] [--fill:#951627] hover:[--edge:#ffb49d]! hover:[--fill:#bf1c2b]!";
/** Words that may lie on blood. */
export const WORDS = "font-pixel leading-none [text-shadow:0_2px_0_rgba(20,3,8,0.6)]";

/** A sign and a word. */
export function Key({ art, on = false, label, open, onClick, className = "", children }: { art: string; on?: boolean; label?: string; open?: boolean; onClick: () => void; className?: string; children?: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} aria-label={label} aria-expanded={open} className={`${KEY} h-10 px-2.5 text-[23px] sm:px-3 ${on ? LIT : "text-white/90 hover:text-white"} ${className}`}>
      <Pixels art={art} className="size-[22px] shrink-0" />
      {children}
    </button>
  );
}

/** A lever: up is on. */
export function Switch({ name, on, onClick, children }: { name: string; on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" role="switch" aria-checked={on} onClick={onClick} className="flex w-full items-center justify-between gap-5 pr-0.5 text-left">
      <span>
        <span className={`${WORDS} block text-[23px]`}>{name}</span>
        <span className="mt-1.5 block text-[16px] leading-snug text-white/80">{children}</span>
      </span>
      <span aria-hidden className={`pixel-box relative h-8 w-[60px] shrink-0 transition-colors ${on ? "[--edge:#ff8470] [--fill:#bf1c2b]" : ""}`}>
        <span className={`absolute top-1 h-6 w-6 transition-[left] duration-150 ${on ? "left-[32px] bg-[#fff4ec] shadow-[inset_0_-4px_0_#ffb49d]" : "left-1 bg-[#6e1021] shadow-[inset_0_-4px_0_#4d0d1a]"}`} />
      </span>
    </button>
  );
}

/** A few values to choose from, and with `other` a field for any one up to that, in hundredths of a percent. */
export function Choices({ name, bare = false, value, choices, say, onChange, other }: { name: string; /** The name stands above it already. */ bare?: boolean; value: number; choices: readonly number[]; say: (one: number) => string; onChange: (one: number) => void; other?: number }) {
  const [text, setText] = useState(other && !choices.includes(value) ? String(value / 100) : "");
  const type = (next: string) => {
    const typed = next.replace(",", ".").replace(/[^\d.]/g, "").slice(0, 5);
    setText(typed);
    const rate = Math.round(Number(typed) * 100);
    if (rate >= 1 && rate <= other!) onChange(rate);
  };
  return (
    <div role="group" aria-label={name} className="px-0.5">
      {!bare && <p className={`${WORDS} mb-2.5 text-[23px] text-white/85`}>{name}</p>}
      <div className="grid grid-cols-4 gap-2 sm:flex sm:gap-3">
        {choices.map((one) => (
          <button key={one} type="button" aria-pressed={!text && one === value} onClick={() => (setText(""), onChange(one))} className={`${KEY} h-11 min-w-0 flex-1 text-[23px] tabular-nums ${!text && one === value ? LIT : "text-white/90 hover:text-white"}`}>{say(one)}</button>
        ))}
        {other && (
          <label className={`${KEY} h-11 px-2 text-[23px] max-sm:col-span-4 sm:w-[86px] tabular-nums focus-within:[--edge:#ff8470] ${text ? LIT : ""}`}>
            <span className="sr-only">Another {name.toLowerCase()}, up to {say(other)}</span>
            <input value={text} onChange={(event) => type(event.target.value)} inputMode="decimal" autoComplete="off" placeholder="Other" className="w-full min-w-0 bg-transparent text-center outline-none placeholder:text-white/65" />
            {text && "%"}
          </label>
        )}
      </div>
    </div>
  );
}
