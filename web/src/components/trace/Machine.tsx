"use client";

import { useInView } from "motion/react";
import Link from "next/link";
import { type RefObject, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { Pixels } from "@/components/Pixels";
import type { Call, Trace } from "@/lib/calls";
import { count } from "@/lib/format";
import type { Step } from "@/lib/machine";
import { bag, relicArt } from "@/lib/relics";
import { look } from "./seek";

/** How high an instruction is, and how many stand over the marked one while it goes down by itself. */
const [ROW, OVER] = [34, 5];
/** One sees at least so many of them, and at most so many. With this many the bag of blood has room beside them. */
const [LEAST, MOST, ROOMY] = [15, 26, 21];
/** No browser scrolls further than this. A longer run goes past faster. */
const TALLEST = 12_000_000;
const TICK = 120;
/** So much is read before the place that is asked for, and of so many calls the beginning at once. */
const [EARLY, CALLS] = [30, 20];
const GONE = { changed: "Its accounts have changed. The rest cannot run again.", away: "Our node does not answer right now." };

/** The marked instruction, the first one in sight, and whether it still goes on by itself. */
export type Place = { n: number; first: number; plays: boolean };
/** Goes to an instruction, and on from there. */
export const from = (n: number): Place => ({ n, first: Math.max(n - OVER, 0), plays: true });

/** Beside the list of calls as many instructions as end where that ends, and under it, on a narrow screen, only a few. */
function useFit(card: RefObject<HTMLElement | null>, box: RefObject<HTMLElement | null>, beside: RefObject<HTMLElement | null>) {
  const [size, setSize] = useState({ fit: LEAST, row: ROW });
  useLayoutEffect(() => {
    const [mine, list, other] = [card.current!, box.current!, beside.current!];
    const eye = new ResizeObserver(() => {
      const free = mine.offsetLeft > other.offsetLeft ? other.offsetHeight - (mine.offsetHeight - list.offsetHeight) : 0;
      const fit = Math.max(Math.min(Math.floor(free / ROW), MOST), LEAST);
      const row = Math.max(Math.min(free / fit, ROW + 3), ROW);
      setSize((old) => (old.fit === fit && Math.abs(old.row - row) < 0.05 ? old : { fit, row }));
    });
    eye.observe(other);
    return () => eye.disconnect();
  }, [beside, box, card]);
  return size;
}

/** The instructions that are read so far. Those that come into sight are asked for, and once somebody has `met` the list also
 *  where every call begins: in some minutes the accounts may be others, and then it is too late. */
function useTape(trace: Trace, first: number, fit: number, met: boolean) {
  const run = trace.run!;
  const [tape] = useState(() => new Map(run.steps.map((step) => [step.n, step])));
  const [, grown] = useReducer((times: number) => times + 1, 0);
  const [trouble, setTrouble] = useState<keyof typeof GONE | null>(null);
  const end = Math.min(first + fit + 60, run.total);
  let gap = first;
  while (gap < end && tape.has(gap)) gap++;
  const want = gap < end && !trouble ? gap : null;
  useEffect(() => {
    if (want === null) return;
    const stop = new AbortController();
    // Who scrolls does not stop at all that he passes.
    const wait = setTimeout(async () => {
      const found = await look(trace, Math.max(want - EARLY, 0), stop.signal);
      if (stop.signal.aborted) return;
      if (found === "changed") return setTrouble(found);
      if (found === "away") {
        setTrouble(found);
        return void setTimeout(() => setTrouble(null), 4_000);
      }
      for (const step of found) tape.set(step.n, step);
      grown();
    }, 110);
    return () => {
      clearTimeout(wait);
      stop.abort();
    };
  }, [tape, trace, want]);
  useEffect(() => {
    if (!met) return;
    const stop = new AbortController();
    void (async () => {
      for (const start of run.starts.slice(0, CALLS)) {
        if (!start || tape.has(start.n)) continue;
        const found = await look(trace, Math.max(start.n - EARLY, 0), stop.signal);
        if (stop.signal.aborted || typeof found === "string") return;
        for (const step of found) tape.set(step.n, step);
      }
    })();
    return () => stop.abort();
  }, [met, run, tape, trace]);
  return { tape, trouble: first + fit > gap ? trouble : null };
}

/** Every instruction of the run, one under the other, and what the registers held after the marked one. It goes down by itself
 *  until somebody takes it over. */
export function Machine({ trace, call, place, move, card, beside }: { trace: Trace; call: Call; place: Place; move: (next: (place: Place) => Place) => void; card: RefObject<HTMLElement | null>; beside: RefObject<HTMLElement | null> }) {
  const { total, starts } = trace.run!;
  const { n, plays } = place;
  const box = useRef<HTMLDivElement>(null);
  const { fit, row } = useFit(card, box, beside);
  const most = Math.max(total - fit, 0);
  const first = Math.min(place.first, most);
  const seen = useInView(box);
  const { tape, trouble } = useTape(trace, first, fit, useInView(box, { once: true }));
  const [held, setHeld] = useState(false);
  const set = useRef(0);
  const [view, tall] = [Math.min(fit, total) * row, Math.min(total * row, TALLEST)];

  useEffect(() => {
    if (!plays || !seen || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const tick = setInterval(() => move((now) => (tape.has(now.n + 1) ? from(now.n + 1) : now)), TICK);
    return () => clearInterval(tick);
  }, [move, plays, seen, tape]);

  useLayoutEffect(() => {
    if (!box.current || !most) return;
    const top = (first / most) * (tall - view);
    if (Math.abs(top - box.current.scrollTop) >= 1) box.current.scrollTop = top;
    set.current = box.current.scrollTop;
  }, [first, held, most, tall, view]);

  // The page would not get past a list this long. It only scrolls after a click in it, until the next one beside it.
  useEffect(() => {
    if (!held) return;
    const leave = (event: PointerEvent) => !box.current?.contains(event.target as Node) && setHeld(false);
    document.addEventListener("pointerdown", leave);
    return () => document.removeEventListener("pointerdown", leave);
  }, [held]);

  const step = tape.get(n);
  const before = tape.get(n - 1);
  const go = (to: number) => {
    const next = Math.max(Math.min(to, total - 1), 0);
    move(() => ({ n: next, first: next < first ? next : next >= first + fit ? next - fit + 1 : first, plays: false }));
  };

  return (
    <section ref={card} className="card min-w-0 scroll-mt-20 overflow-hidden">
      <header className="flex items-center gap-4 p-5 sm:px-7">
        <Pixels art={relicArt(call.name, call.did)} className="size-12 shrink-0" />
        <div className="min-w-0 flex-1">
          <h2 className="flex flex-wrap items-baseline gap-x-3 font-display text-[26px] leading-[1.15]">
            {call.name} {call.asked && <code className="truncate font-mono text-[17px] text-[#ffdac8]">{call.asked}</code>}
          </h2>
          <Link href={`/explorer/address/${call.program}`} prefetch={false} className="mt-1 block break-all font-mono text-[15px] leading-snug text-white/65 transition-colors hover:text-white">{call.program}</Link>
        </div>
      </header>

      <div className="grid border-t border-white/10 sm:grid-cols-[minmax(0,1fr)_260px]">
        <div
          ref={box}
          tabIndex={0}
          role="group"
          aria-label="Instructions"
          onPointerDown={() => setHeld(true)}
          onScroll={({ currentTarget: { scrollTop } }) => {
            if (Math.abs(scrollTop - set.current) < 1) return;
            set.current = scrollTop;
            move((now) => ({ ...now, first: Math.round((scrollTop / (tall - view)) * most), plays: false }));
          }}
          onKeyDown={(event) => {
            const by = { ArrowDown: 1, ArrowUp: -1, PageDown: fit, PageUp: -fit }[event.key];
            if (!by) return;
            event.preventDefault();
            go(n + by);
          }}
          className={`relative outline-none focus-visible:shadow-[inset_0_0_0_2px_#e0303a] [scrollbar-color:#6e1021_transparent] ${held ? "overflow-y-auto overscroll-contain" : "overflow-y-hidden"}`}
          style={{ height: view }}
        >
          <div style={{ height: tall }}>
            <ol className="sticky top-0 overflow-hidden font-mono text-[15px]" style={{ height: view }}>
              {Array.from({ length: Math.min(fit, total) }, (_, i) => first + i).map((k) => <Line key={k} step={tape.get(k)} marked={k === n} high={row} onClick={() => go(k)} />)}
            </ol>
          </div>
        </div>
        <Registers step={step} before={before} roomy={fit >= ROOMY} part={step ? step.left / Math.max(...starts.map((start) => start?.before ?? 1)) : 0} />
      </div>
      <p className="figures flex items-baseline justify-between gap-4 border-t border-white/10 px-5 py-4 text-[17px] text-white/65 sm:px-7">
        {trouble ? <span role="status" className="font-sans font-normal text-accent">{GONE[trouble]}</span> : <span><b className="text-[22px] text-white max-sm:block">{count(n + 1)}</b> of {count(total)} instructions</span>}
        {step && !trouble && <span><b className="text-[22px] text-white max-sm:block">{count(step.left)}</b> units left</span>}
      </p>
    </section>
  );
}

function Line({ step, marked, high, onClick }: { step: Step | undefined; marked: boolean; high: number; onClick: () => void }) {
  const [, act, rest] = /^(\S+)(.*)$/.exec(step?.code ?? "") ?? [];
  return (
    <li onClick={onClick} style={{ height: high }} className={`grid cursor-pointer grid-cols-[4rem_minmax(0,1fr)_auto] items-center gap-x-4 whitespace-pre pl-4 pr-5 sm:pl-6 ${marked ? "bg-blood text-white" : "hover:bg-white/[0.06]"}`}>
      <span className={`text-right ${marked ? "text-white" : "text-white/50"}`}>{step?.pc}</span>
      {step ? <span className="truncate"><b className={marked ? "" : "text-[#ff6f68]"}>{act}</b><span className={marked ? "" : "text-[#ffdac8]"}>{rest}</span></span> : <span className="h-2 w-2/5 bg-white/10" />}
      <span className={`max-xl:hidden ${marked ? "text-white" : "text-white/50"}`}>{step && count(step.left)}</span>
    </li>
  );
}

/** r0 to r10 after an instruction, with those lit that it has changed, the memory that it touched, and how much blood is left. */
function Registers({ step, before, roomy, part }: { step: Step | undefined; before: Step | undefined; roomy: boolean; part: number }) {
  return (
    <div className="relative flex flex-col border-white/10 py-3 font-mono text-[15px] max-sm:border-t sm:border-l">
      <dl>
        {Array.from({ length: 11 }, (_, i) => {
          const value = step?.regs[i];
          const fresh = before !== undefined && value !== undefined && before.regs[i] !== value;
          return (
            <div key={i} className={`grid h-[32px] grid-cols-[2.6rem_1fr] items-center px-5 ${fresh ? "bg-blood/40 text-white" : "text-[#ffdac8]"}`}>
              <dt className={fresh ? "" : "text-white/50"}>r{i}</dt>
              <dd>{value}</dd>
            </div>
          );
        })}
        <div className="mt-3 min-h-[92px] border-t border-white/10 px-5 pt-3 leading-[26px]">
          {step?.memory && (
            <>
              <dt className="text-white/50">{step.memory.way === "read" ? "read" : "wrote"} {step.memory.size} {step.memory.size === 1 ? "byte" : "bytes"}</dt>
              <dd className="text-[#ffdac8]">at {step.memory.at}</dd>
              <dd className="text-[#ffdac8]">{step.memory.value}</dd>
            </>
          )}
        </div>
      </dl>
      <Pixels art={bag(part)} className={`max-sm:absolute max-sm:right-5 max-sm:top-8 max-sm:w-20 ${roomy ? "m-auto sm:w-[144px]" : "sm:hidden"}`} />
    </div>
  );
}
