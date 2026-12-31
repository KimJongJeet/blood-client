"use client";

import { Globe, TelegramLogo, XLogo } from "@phosphor-icons/react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { CROSS, LEVERS } from "@/lib/glyphs";
import { PADS } from "@/lib/launch";
import { FRAMES } from "@/lib/market";
import { SolMark, UsdcMark, VenueMark } from "../icons/BrandIcons";
import { Pixels } from "../Pixels";
import { KEY, LIT, RED } from "../swap/Key";
import { inWords, TOLD, toNumber, toText } from "./bounds";
import { useMedia } from "./clock";
import { howMany, isFiltered, NONE, PAD_NAMES, PAIRS, type Range, RANGES, type Switch, SWITCHES, type View } from "./view";

/** The fields, in the two columns that they stand in. */
const GROUPS: readonly (readonly [name: string, ranges: readonly Range[]])[][] = [
  [["Coin", ["age", "cap", "liquidity", "curve"]], ["Holders", ["holders", "top", "snipers", "dev"]]],
  [["Trades", ["change", "volume", "txs", "buys", "sells", "traders"]], ["Creator", ["coins", "bonds"]]],
];
const NAMES: Record<Switch, string> = { links: "Any link", site: "Website", x: "X", telegram: "Telegram", unique: "No copies", calm: "No mayhem" };
const HINTS: Partial<Record<Switch, string>> = { unique: "Of one ticker only the largest coin stays", calm: "None that pump.fun's own bot trades" };

type Props = { view: View; change: (patch: Partial<View>) => void; /** How many coins fit. */ fits: number };

/** The button, and behind it what a coin has to be like: a board on a desk, a sheet on a phone. */
export function Filters({ view, change, fits }: Props) {
  const [open, setOpen] = useState(false);
  const wide = useMedia("(min-width: 1024px)");
  const calm = useReducedMotion();
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const set = howMany(view);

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
    <div ref={box} className="relative shrink-0 px-0.5">
      <button ref={button} type="button" onClick={() => setOpen(!open)} aria-expanded={open} className={`${KEY} h-10 px-3 text-[23px] ${open || set ? LIT : "text-white/90 hover:text-white"}`}>
        <Pixels art={LEVERS} className="size-[22px] shrink-0" /> Filters
        {set > 0 && <span className="grid h-[22px] min-w-[22px] place-items-center bg-[#fff4ec] px-1 text-[21px] leading-none text-[#6e1021]">{set}</span>}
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
              className="z-50 drop-shadow-[0_24px_40px_rgba(0,0,0,0.85)] max-lg:fixed max-lg:inset-x-0 max-lg:bottom-0 lg:absolute lg:right-0.5 lg:top-[calc(100%+12px)] lg:w-[536px]"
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
  const flip = <T,>(all: readonly T[], on: readonly T[], one: T) => all.filter((entry) => (entry === one ? !on.includes(one) : on.includes(entry)));
  const lever = (name: Switch, sign?: ReactNode) => (
    <Chip key={name} on={view[name]} title={HINTS[name] ?? (sign ? NAMES[name] : undefined)} label={sign ? NAMES[name] : undefined} onClick={() => change({ [name]: !view[name] })}>{sign ?? NAMES[name]}</Chip>
  );
  return (
    <div className="pixel-box relative overflow-y-auto overscroll-contain px-4 [scrollbar-width:none] max-lg:max-h-[88dvh]">
      <span aria-hidden className="runs absolute inset-x-1.5 top-0" />
      <div className="flex items-center justify-between pt-6 lg:hidden">
        <h2 className="font-pixel text-[28px] leading-none">Filters</h2>
        <button type="button" onClick={onClose} aria-label="Close" className={`${KEY} size-10`}><Pixels art={CROSS} className="size-[18px]" /></button>
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-4 lg:gap-x-1.5 lg:pt-7">
        <div role="group" aria-label="Launchpad" className="flex gap-2 lg:gap-1.5">
          {PADS.map((pad) => <Chip key={pad} on={view.pads.includes(pad)} title={`Made on ${pad}`} onClick={() => change({ pads: flip(PADS, view.pads, pad) })}><VenueMark launchpad={pad} size={15} /> {PAD_NAMES[pad]}</Chip>)}
        </div>
        <span aria-hidden className="mx-1 h-6 w-0.5 bg-[#4d0d1a] max-lg:hidden" />
        <div role="group" aria-label="Traded against" className="flex gap-2 lg:gap-1.5">
          {PAIRS.map((pair) => (
            <Chip key={pair} on={view.pairs.includes(pair)} title={`Traded against ${pair === "Other" ? "another coin" : pair}`} onClick={() => change({ pairs: flip(PAIRS, view.pairs, pair) })}>
              {pair === "SOL" ? <SolMark size={15} /> : pair === "USDC" ? <UsdcMark size={15} /> : null} {pair}
            </Chip>
          ))}
        </div>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-x-3">
        <Words name="Name has" text={view.has} onPut={(has) => change({ has })} />
        <Words name="Name has not" text={view.lacks} onPut={(lacks) => change({ lacks })} />
      </div>

      <div className="mt-1 grid gap-x-7 lg:grid-cols-2">
        {GROUPS.map((column) => (
          <div key={column[0][0]}>
            {column.map(([name, ranges]) => (
              <div key={name} role="group" aria-label={name}>
                <div className="flex h-8 items-end justify-between pb-1 font-pixel leading-none">
                  <h3 className="text-[23px] text-accent">{name}</h3>
                  {name === "Trades" && (
                    <div role="group" aria-label="In the last" className="flex gap-1.5 text-[21px]">
                      {FRAMES.map((frame) => <button key={frame} type="button" aria-pressed={view.frame === frame} onClick={() => change({ frame })} className={`border-b-2 px-0.5 transition-colors ${view.frame === frame ? "border-blood text-white" : "border-transparent text-white/60 hover:text-white"}`}>{frame}</button>)}
                    </div>
                  )}
                </div>
                {ranges.map((range) => <Between key={range} range={range} change={change} view={view} />)}
              </div>
            ))}
          </div>
        ))}
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        {lever("links")}
        {lever("site", <Globe size={17} weight="bold" />)}
        {lever("x", <XLogo size={16} weight="bold" />)}
        {lever("telegram", <TelegramLogo size={17} weight="fill" />)}
        <span aria-hidden className="mx-1 h-6 w-0.5 bg-[#4d0d1a] max-lg:hidden" />
        {lever("unique")}
        {lever("calm")}
      </div>

      <div className="sticky bottom-0 -mx-2 mt-1 flex gap-3 bg-[#0c0507] px-2 pb-4 pt-3">
        <button type="button" onClick={() => change(NONE)} disabled={!isFiltered(view)} className={`${KEY} h-9 px-4 text-[23px] max-lg:h-11 ${isFiltered(view) ? "text-white/90 hover:text-white" : "cursor-default text-white/40 hover:[--edge:#4d0d1a]! hover:[--fill:#0c0507]!"}`}>Clear</button>
        <button type="button" onClick={onClose} className={`${KEY} ${RED} h-9 flex-1 text-[23px] max-lg:h-11`}>Show {fits} {fits === 1 ? "coin" : "coins"}</button>
      </div>
    </div>
  );
}

const Chip = ({ on, onClick, title, label, children }: { on: boolean; onClick: () => void; title?: string; label?: string; children: ReactNode }) => (
  <button type="button" aria-pressed={on} aria-label={label} title={title} onClick={onClick} className={`${KEY} h-7 px-1.5 text-[20px] max-lg:h-9 max-lg:px-2.5 max-lg:text-[22px] lg:gap-1 ${on ? LIT : "text-white/85 hover:text-white"}`}>{children}</button>
);

/** What a field looks like: one that is filled in is lit. */
const field = (filled: boolean) => `pixel-box w-full min-w-0 font-pixel leading-none outline-none transition-colors placeholder:text-white/45 focus:[--edge:#ff8470]! ${filled ? "text-white [--edge:#bf1c2b] [--fill:#340a14]" : "text-white [--fill:#160a0d]"}`;

/** What is typed counts a moment after the last key. */
function useTyped<T>(value: T, toText: (value: T) => string, read: (text: string) => T, onPut: (value: T) => void) {
  const [text, setText] = useState(() => toText(value));
  const sent = useRef(value);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const say = useRef(toText);
  say.current = toText;
  // Taken off elsewhere, by a chip or by Clear.
  useEffect(() => {
    if (value === sent.current) return;
    sent.current = value;
    setText(say.current(value));
  }, [value]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const type = (next: string) => {
    setText(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const value = read(next);
      if (value === sent.current) return;
      sent.current = value;
      onPut(value);
    }, 300);
  };
  return [text, type] as const;
}

function Words({ name, text: value, onPut }: { name: string; text: string; onPut: (text: string) => void }) {
  const [text, type] = useTyped(value, (one) => one, (one) => one.trim(), onPut);
  return <input value={text} onChange={(event) => type(event.target.value)} placeholder={`${name}...`} aria-label={`${name}, words with commas between them`} autoComplete="off" spellCheck={false} className={`${field(!!text)} h-7 px-2.5 text-[21px] max-lg:h-9 max-lg:text-[22px]`} />;
}

/** One range. */
function Between({ range, change, view }: { range: Range; change: Props["change"]; view: View }) {
  const [least, most] = view.bounds[range] ?? [null, null];
  const all = useRef(view.bounds);
  all.current = view.bounds;
  const put = (side: 0 | 1, n: number | null) => {
    const next: [number | null, number | null] = [all.current[range]?.[0] ?? null, all.current[range]?.[1] ?? null];
    next[side] = n;
    const { [range]: _, ...others } = all.current;
    change({ bounds: next[0] === null && next[1] === null ? others : { ...others, [range]: next } });
  };
  const [name] = TOLD[range];
  return (
    <div className="grid h-[31px] grid-cols-[minmax(0,1fr)_60px_60px] items-center gap-x-2 max-lg:h-[44px] max-lg:grid-cols-[minmax(0,1fr)_92px_92px]">
      <span className={`truncate font-pixel text-[21px] leading-none max-lg:text-[23px] ${least === null && most === null ? "text-white/80" : "text-white"}`}>{name}</span>
      <Bound name={`${name}, at least`} range={range} n={least} hint="min" onPut={(n) => put(0, n)} />
      <Bound name={`${name}, at most`} range={range} n={most} hint="max" onPut={(n) => put(1, n)} />
    </div>
  );
}

function Bound({ name, range, n, hint, onPut }: { name: string; range: Range; n: number | null; hint: string; onPut: (n: number | null) => void }) {
  const [text, type] = useTyped(n, (one) => toText(one, range), (one) => toNumber(one, range), onPut);
  const wrong = text.trim() !== "" && toNumber(text, range) === null;
  return <input value={text} onChange={(event) => type(event.target.value)} placeholder={hint} aria-label={name} aria-invalid={wrong || undefined} title={range === "age" ? "30s, 5m, 2h or 1d" : undefined} inputMode={range === "age" || range === "change" ? "text" : "decimal"} autoComplete="off" spellCheck={false} className={`${field(!!text)} h-6 px-1 text-center text-[21px] max-lg:h-9 max-lg:text-[23px] ${wrong ? "[--edge:#ff8470]!" : ""}`} />;
}

/** What is set, each to be taken off. */
export function Chips({ view, change }: Omit<Props, "fits">) {
  const chips: [key: string, text: string, off: () => void][] = [
    ...view.pads.map((pad): [string, string, () => void] => [pad, PAD_NAMES[pad], () => change({ pads: view.pads.filter((one) => one !== pad) })]),
    ...view.pairs.map((pair): [string, string, () => void] => [pair, `Against ${pair === "Other" ? "another coin" : pair}`, () => change({ pairs: view.pairs.filter((one) => one !== pair) })]),
  ];
  if (view.has) chips.push(["has", `Name has ${view.has}`, () => change({ has: "" })]);
  if (view.lacks) chips.push(["lacks", `Name has not ${view.lacks}`, () => change({ lacks: "" })]);
  for (const range of RANGES) {
    const { [range]: bounds, ...others } = view.bounds;
    if (bounds) chips.push([range, inWords(range, view), () => change({ bounds: others })]);
  }
  for (const name of SWITCHES) if (view[name]) chips.push([name, NAMES[name], () => change({ [name]: false })]);
  if (!chips.length) return null;
  return (
    <ul aria-label="Filters that are set" className="mt-3.5 flex flex-wrap gap-2.5 px-0.5">
      {chips.map(([key, text, off]) => (
        <li key={key} className="min-w-0">
          <button type="button" onClick={off} aria-label={`Take off: ${text}`} className={`${KEY} h-7 max-w-full px-2.5 text-[21px] text-white [--edge:#951627] [--fill:#20070d] hover:[--edge:#ff8470]! hover:[--fill:#6e1021]!`}>
            <span className="truncate">{text}</span> <Pixels art={CROSS} className="size-[11px] shrink-0" />
          </button>
        </li>
      ))}
      {chips.length > 1 && <li><button type="button" onClick={() => change(NONE)} className="h-7 px-1.5 font-pixel text-[21px] leading-none text-white/70 transition-colors hover:text-white">Clear all</button></li>}
    </ul>
  );
}
