"use client";

import { CaretDown } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import { type Draft, fitting, MOST } from "@/lib/launchpad-form";
import { clean } from "../trade/Amount";

/** What every field gets: the form as it is, how to change it, and which of them is wrong. */
export type Fields = { draft: Draft; change: (more: Partial<Draft>) => void; wrong?: keyof Draft; still: boolean };

const BARE = "min-w-0 bg-transparent outline-none placeholder:text-white/45";
const BOX = "pixel-box focus-within:[--edge:#ff8470]";
const bad = (yes: boolean) => (yes ? "[--edge:#ff8470]" : "");

/** The plate the rocket stands on: the name and the ticker, as large as they will be read. */
export function Plate({ draft: { name, symbol }, change, wrong, still }: Fields) {
  const text = `${BARE} h-full w-full font-display text-[22px] sm:text-[28px]`;
  return (
    <div className={`${BOX} relative flex h-[66px] items-stretch [--edge:#951627] [--fill:#1d080d] sm:h-[74px] ${bad(wrong === "name" || wrong === "symbol")}`}>
      {["left-2 top-2", "right-2 top-2", "bottom-2 left-2", "bottom-2 right-2"].map((at) => <span key={at} aria-hidden className={`absolute size-1 bg-[#ffb49d] ${at}`} />)}
      <input name="name" value={name} onChange={(event) => change({ name: fitting(event.target.value, MOST.name) })} readOnly={still} aria-label="Name" aria-invalid={wrong === "name" || undefined} placeholder="Name" autoComplete="off" spellCheck={false} className={`${text} flex-[3] pl-5 pr-3 sm:pl-7`} />
      <span aria-hidden className="my-3 w-0.5 shrink-0 bg-[#951627]" />
      <label className="flex min-w-0 flex-[2] items-center pl-3 pr-5 sm:pl-6 sm:pr-7">
        <span aria-hidden className={`font-display text-[22px] sm:text-[28px] ${symbol ? "" : "text-white/45"}`}>$</span>
        <input name="symbol" value={symbol} onChange={(event) => change({ symbol: fitting(event.target.value.replace(/^\s*\$/, ""), MOST.symbol) })} readOnly={still} aria-label="Ticker" aria-invalid={wrong === "symbol" || undefined} placeholder="TICKER" autoComplete="off" spellCheck={false} className={text} />
      </label>
    </div>
  );
}

/** The first buy, which fills the tank. `part` is how much of all coins it brings. */
export function Fuel({ draft: { sol }, change, still, part }: Fields & { part: number }) {
  return (
    <div className="mt-4 grid grid-cols-[1fr_auto] items-baseline gap-y-2 lg:absolute lg:bottom-[calc(100%+232px)] lg:left-7 lg:mt-0 lg:w-[212px] lg:grid-cols-1">
      <label htmlFor="first-buy" className="text-[17px] font-semibold">First buy</label>
      <p className="text-[16px] text-white/80 lg:order-last"><b className="figures text-[18px] text-white">{part ? `${(part * 100).toFixed(part < 0.1 ? 2 : 1)}%` : "0%"}</b> of all coins</p>
      <span className={`${BOX} col-span-full flex h-[56px] items-center gap-2 px-4 lg:col-span-1`}>
        <input id="first-buy" name="sol" value={sol} onChange={(event) => change({ sol: clean(event.target.value, { decimals: 9 }) })} readOnly={still} inputMode="decimal" placeholder="0" autoComplete="off" className={`${BARE} figures h-full flex-1 text-[28px]`} />
        <span className="text-[17px] font-semibold text-white/80">SOL</span>
      </span>
    </div>
  );
}

const LINKS = [["website", "Website"], ["x", "X"], ["telegram", "Telegram"]] as const;

/** What a coin can have but does not need. */
export function More({ draft, change, wrong, still, open, onToggle }: Fields & { open: boolean; onToggle: () => void }) {
  const box = `${BOX} w-full bg-transparent px-4 text-[16px] outline-none placeholder:text-white/60`;
  return (
    <div className={`mt-4 flex flex-col ${still ? "invisible" : ""} lg:absolute lg:bottom-[calc(100%+18px)] lg:right-7 lg:mt-0 lg:w-[300px] lg:flex-col-reverse`}>
      <button type="button" onClick={onToggle} aria-expanded={open} className="pixel-box flex h-11 items-center gap-2 self-start px-4 text-[16px] font-semibold transition-colors hover:[--fill:#2b070c] lg:self-end">
        More <CaretDown size={17} weight="bold" className={`transition-transform duration-200 ${open ? "rotate-180 lg:rotate-0" : "lg:rotate-180"}`} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }} className="overflow-hidden">
            <div className="grid gap-2.5 p-0.5 pt-3 lg:pb-3 lg:pt-0.5">
              <textarea name="description" value={draft.description} onChange={(event) => change({ description: event.target.value })} readOnly={still} rows={3} aria-label="Description" placeholder="Description" className={`${box} resize-none py-2.5 leading-[1.45]`} />
              {LINKS.map(([name, word]) => (
                <input key={name} name={name} value={draft[name]} onChange={(event) => change({ [name]: event.target.value })} readOnly={still} aria-label={word} aria-invalid={wrong === name || undefined} placeholder={word} autoComplete="off" spellCheck={false} inputMode={name === "website" ? "url" : "text"} className={`${box} h-[46px] ${bad(wrong === name)}`} />
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
