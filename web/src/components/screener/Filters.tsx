"use client";

import { SlidersHorizontal, X } from "@phosphor-icons/react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { PADS } from "@/lib/launch";
import type { Frame } from "@/lib/market";
import { age, amount, dollars } from "@/lib/money";
import { VenueMark } from "../icons/BrandIcons";
import { useMedia } from "./clock";
import { type Bounds, isFiltered, PAD_NAMES, type Range, RANGES, type Switch, SWITCHES, type View } from "./view";

const NAMES: Record<Range, string> = { cap: "Market cap", liquidity: "Liquidity", volume: "Volume", txs: "Transactions", holders: "Holders", age: "Age" };
const TOLD: Record<Switch, [name: string, hint: string]> = {
  links: ["Has links", "A website, X or Telegram"],
  clean: ["Creator holds less than 5%", "As far as it is known"],
  unique: ["Hide copies", "Of one ticker only the largest coin stays"],
};
/** What stands in an empty field. */
const SHAPE: Record<Range, [string, string]> = { cap: ["10K", "1M"], liquidity: ["5K", "100K"], volume: ["1K", "500K"], txs: ["50", "10K"], holders: ["20", "1K"], age: ["5m", "2h"] };
/** Whether a range is about the chosen time only. */
const TIMED: Range[] = ["volume", "txs"];

const SIZES: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9 };
const TIMES: Record<string, number> = { s: 1 / 60, m: 1, h: 60, d: 1440 };

/** `10k`, `$1.5M`, `250`, and for ages `30s`, `5m`, `2h`, `1d`, or minutes without a letter. Null for anything else. */
function toNumber(text: string, range: Range): number | null {
  const [, digits, unit] = /^\$?\s*(\d+(?:\.\d*)?|\.\d+)\s*([a-z]?)[a-z]*$/i.exec(text.trim().replaceAll(",", "")) ?? [];
  if (!digits) return null;
  const by = unit ? (range === "age" ? TIMES : SIZES)[unit.toLowerCase()] : 1;
  return by ? Number(digits) * by : null;
}
/** 2.50K is 2.5K and 2.00K is 2K. */
const brief = (text: string) => text.replace(/(\.\d*?)0+(?=\D|$)/, "$1").replace(/\.(?=\D|$)/, "");
const toText = (n: number | null, range: Range) => (n === null ? "" : range === "age" ? age(n * 60) : brief(amount(n)));
const shown = (n: number, range: Range) => (range === "age" ? age(n * 60) : brief(range === "txs" || range === "holders" ? amount(n) : dollars(n)));

type Props = { view: View; change: (patch: Partial<View>) => void; /** How many coins fit. */ fits: number };

/** The button, and behind it what a coin has to be like: a card on a desk, a sheet on a phone. */
export function Filters({ view, change, fits }: Props) {
  const [open, setOpen] = useState(false);
  const wide = useMedia("(min-width: 1024px)");
  const calm = useReducedMotion();
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const set = +(view.pads.length > 0) + Object.keys(view.bounds).length + SWITCHES.filter((one) => view[one]).length;

  useEffect(() => {
    if (!open) return;
    const away = (event: Event) => {
      if (event instanceof KeyboardEvent) {
        if (event.key !== "Escape") return;
        setOpen(false);
        button.current?.focus();
      } else if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    addEventListener("pointerdown", away);
    addEventListener("keydown", away);
    if (!wide) document.documentElement.style.overflow = "hidden";
    return () => {
      removeEventListener("pointerdown", away);
      removeEventListener("keydown", away);
      document.documentElement.style.overflow = "";
    };
  }, [open, wide]);

  return (
    <div ref={box} className="relative shrink-0">
      <button ref={button} type="button" onClick={() => setOpen(!open)} aria-expanded={open} className={`flex h-11 items-center gap-2 rounded-[11px] border px-3.5 text-[15px] font-semibold transition-colors ${open || set ? "border-accent/60 bg-[#2b070c] text-white" : "border-white/20 text-white/85 hover:border-accent/60 hover:bg-[#2b070c] hover:text-white"}`}>
        <SlidersHorizontal size={18} weight="bold" /> Filters
        {set > 0 && <span className="grid h-[22px] min-w-[22px] place-items-center rounded-[6px] bg-blood px-1 text-[14px] tabular-nums">{set}</span>}
      </button>
      <AnimatePresence>
        {open && (
          <>
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onPointerDown={() => setOpen(false)} className="fixed inset-0 z-40 bg-black/70 lg:hidden" />
            <motion.div
              role="dialog"
              aria-label="Filters"
              initial={calm ? { opacity: 0 } : wide ? { opacity: 0, y: -6 } : { y: "100%" }}
              animate={{ opacity: 1, y: 0 }}
              exit={calm ? { opacity: 0 } : wide ? { opacity: 0, y: -6 } : { y: "100%" }}
              transition={{ duration: wide ? 0.16 : 0.28, ease: [0.16, 1, 0.3, 1] }}
              className="z-50 overflow-y-auto overscroll-contain border border-white/20 bg-panel shadow-[0_24px_60px_rgba(0,0,0,0.8)] max-lg:fixed max-lg:inset-x-0 max-lg:bottom-0 max-lg:max-h-[88dvh] max-lg:rounded-t-[20px] max-lg:border-x-0 max-lg:border-b-0 lg:absolute lg:right-0 lg:top-[calc(100%+8px)] lg:w-[452px] lg:rounded-[16px]"
            >
              <Panel view={view} change={change} fits={fits} onClose={() => setOpen(false)} />
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  );
}

function Panel({ view, change, fits, onClose }: Props & { onClose: () => void }) {
  return (
    <>
      <div className="flex items-center justify-between px-5 pb-1 pt-4">
        <h2 className="font-display text-[21px] leading-tight">Filters</h2>
        <button type="button" onClick={onClose} aria-label="Close" className="-mr-2 grid size-10 place-items-center rounded-[10px] text-white/65 transition-colors hover:bg-white/10 hover:text-white"><X size={20} weight="bold" /></button>
      </div>
      <div role="group" aria-label="Launchpad" className="grid grid-cols-3 gap-2 px-5 pb-3 pt-2">
        {PADS.map((pad) => {
          const on = view.pads.includes(pad);
          return (
            <button key={pad} type="button" title={pad} aria-pressed={on} onClick={() => change({ pads: PADS.filter((one) => (one === pad ? !on : view.pads.includes(one))) })} className={`flex h-11 items-center justify-center gap-2 rounded-[11px] border text-[15px] font-semibold transition-colors ${on ? "border-accent bg-[#2b070c] text-white" : "border-white/15 text-white/75 hover:border-white/40 hover:text-white"}`}>
              <VenueMark launchpad={pad} size={18} /> {PAD_NAMES[pad]}
            </button>
          );
        })}
      </div>
      <div className="grid grid-cols-[minmax(0,1fr)_104px_104px] items-center gap-x-2.5 gap-y-2 border-t border-white/10 px-5 py-2 max-lg:grid-cols-[minmax(0,1fr)_96px_96px]">
        <span /><span className="text-[14px] text-white/60">At least</span><span className="text-[14px] text-white/60">At most</span>
        {RANGES.map((range) => <Between key={range} range={range} frame={view.frame} bounds={view.bounds[range]} change={change} view={view} />)}
      </div>
      <div className="mt-1 border-t border-white/10 px-5 py-2">
        {SWITCHES.map((name) => (
          <button key={name} type="button" role="switch" aria-checked={view[name]} onClick={() => change({ [name]: !view[name] })} className="group flex min-h-[50px] w-full items-center gap-4 text-left">
            <span className="min-w-0 flex-1">
              <span className="block text-[15px] font-semibold leading-tight">{TOLD[name][0]}</span>
              <span className="block text-[14px] text-white/60">{TOLD[name][1]}</span>
            </span>
            <span aria-hidden className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${view[name] ? "bg-blood" : "bg-white/20 group-hover:bg-white/30"}`}>
              <span className={`absolute left-[3px] top-[3px] size-[18px] rounded-full bg-white transition-transform ${view[name] ? "translate-x-5" : ""}`} />
            </span>
          </button>
        ))}
      </div>
      <div className="sticky bottom-0 flex gap-2.5 border-t border-white/10 bg-panel px-5 py-3.5">
        <button type="button" onClick={() => change(NONE)} disabled={!isFiltered(view)} className="h-11 rounded-[11px] border border-white/25 px-4 text-[15px] font-semibold transition-colors enabled:hover:border-accent enabled:hover:bg-[#2b070c] disabled:cursor-default disabled:opacity-40">Clear</button>
        <button type="button" onClick={onClose} className="h-11 flex-1 rounded-[11px] bg-blood px-4 text-[15px] font-semibold tabular-nums transition-colors hover:bg-[#e02a35]">Show {fits} {fits === 1 ? "coin" : "coins"}</button>
      </div>
    </>
  );
}

export const NONE: Partial<View> = { pads: [], bounds: {}, links: false, clean: false, unique: false };

/** One range. What is typed counts a moment after the last key. */
function Between({ range, frame, bounds, change, view }: { range: Range; frame: Frame; bounds: Bounds | undefined; change: Props["change"]; view: View }) {
  const [least, most] = bounds ?? [null, null];
  const all = useRef(view.bounds);
  all.current = view.bounds;
  const put = (side: 0 | 1, n: number | null) => {
    const next: [number | null, number | null] = [all.current[range]?.[0] ?? null, all.current[range]?.[1] ?? null];
    next[side] = n;
    const { [range]: _, ...others } = all.current;
    change({ bounds: next[0] === null && next[1] === null ? others : { ...others, [range]: next } });
  };
  return (
    <>
      <span className="text-[15px] font-semibold">{NAMES[range]}{TIMED.includes(range) && <span className="ml-1.5 font-normal text-white/55">{frame}</span>}</span>
      <Bound name={`${NAMES[range]}, at least`} range={range} n={least} hint={SHAPE[range][0]} onPut={(n) => put(0, n)} />
      <Bound name={`${NAMES[range]}, at most`} range={range} n={most} hint={SHAPE[range][1]} onPut={(n) => put(1, n)} />
    </>
  );
}

function Bound({ name, range, n, hint, onPut }: { name: string; range: Range; n: number | null; hint: string; onPut: (n: number | null) => void }) {
  const [text, setText] = useState(toText(n, range));
  const sent = useRef(n);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const wrong = text.trim() !== "" && toNumber(text, range) === null;
  // Taken off elsewhere, by a chip or by Clear.
  useEffect(() => {
    if (n === sent.current) return;
    sent.current = n;
    setText(toText(n, range));
  }, [n, range]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const type = (next: string) => {
    setText(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const value = toNumber(next, range);
      if (value === sent.current) return;
      sent.current = value;
      onPut(value);
    }, 300);
  };
  return <input value={text} onChange={(event) => type(event.target.value)} placeholder={hint} aria-label={name} aria-invalid={wrong || undefined} inputMode={range === "age" ? "text" : "decimal"} autoComplete="off" spellCheck={false} className={`h-10 w-full rounded-[9px] border bg-well px-3 text-[15px] tabular-nums outline-none transition-colors placeholder:text-white/35 ${wrong ? "border-down" : "border-white/15 focus:border-white/60"}`} />;
}

/** What is set, each to be taken off. */
export function Chips({ view, change }: Omit<Props, "fits">) {
  const chips: [key: string, text: string, off: () => void][] = view.pads.map((pad) => [pad, PAD_NAMES[pad], () => change({ pads: view.pads.filter((one) => one !== pad) })]);
  for (const range of RANGES) {
    const bounds = view.bounds[range];
    if (!bounds) continue;
    const [least, most] = bounds;
    const { [range]: _, ...others } = view.bounds;
    const name = `${NAMES[range]}${TIMED.includes(range) ? ` ${view.frame}` : ""}`;
    const text = least !== null && most !== null ? `${shown(least, range)} to ${shown(most, range)}` : least !== null ? `at least ${shown(least, range)}` : `at most ${shown(most!, range)}`;
    chips.push([range, `${name} ${text}`, () => change({ bounds: others })]);
  }
  for (const name of SWITCHES) if (view[name]) chips.push([name, TOLD[name][0], () => change({ [name]: false })]);
  if (!chips.length) return null;
  return (
    <ul aria-label="Filters that are set" className="mt-3 flex flex-wrap gap-2">
      {chips.map(([key, text, off]) => (
        <li key={key}>
          <button type="button" onClick={off} aria-label={`Take off: ${text}`} className="group flex h-[34px] items-center gap-2 rounded-[9px] border border-accent/40 bg-[#2b070c] pl-3 pr-2 text-[14px] font-medium tabular-nums transition-colors hover:border-accent hover:bg-[#450b13]">
            {text} <X size={14} weight="bold" className="text-accent group-hover:text-white" />
          </button>
        </li>
      ))}
      {chips.length > 1 && <li><button type="button" onClick={() => change(NONE)} className="h-[34px] rounded-[9px] px-2.5 text-[14px] font-semibold text-white/65 transition-colors hover:text-white">Clear all</button></li>}
    </ul>
  );
}
