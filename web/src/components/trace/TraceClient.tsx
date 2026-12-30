"use client";

import { CaretDown, Play } from "@phosphor-icons/react";
import { AnimatePresence, motion } from "motion/react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Figures } from "@/components/Figures";
import { Fold } from "@/components/Fold";
import { Panorama } from "@/components/Panorama";
import { Pixels } from "@/components/Pixels";
import { DROP } from "@/lib/art";
import { type Trace, together } from "@/lib/calls";
import { Catacombs, type Sign } from "@/lib/catacombs";
import type { ExplorerTxSummary } from "@/lib/explorer-read";
import { sol } from "@/lib/explorer-words";
import { count, plain, short } from "@/lib/format";
import { relicArt, SKULL } from "@/lib/relics";
import { fallen, isSignature, newest, pick, seek } from "./seek";

const TROUBLE = { missing: "Our node does not have this one.", away: "Our node does not answer right now.", wrong: "That is not a transaction." };
const PICK = "group flex h-11 items-center gap-2.5 whitespace-nowrap text-[17px] font-semibold text-white/85 transition-colors hover:text-white";
const HANGS = "transition-transform duration-200 group-hover:translate-y-1";

export function TraceClient({ sig: first }: { sig?: string }) {
  const [cellar] = useState(() => new Catacombs());
  const [text, setText] = useState(first ?? "");
  const [trace, setTrace] = useState<Trace | null>(null);
  const [trouble, setTrouble] = useState<keyof typeof TROUBLE | null>(null);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<ExplorerTxSummary[]>([]);
  const [signs, setSigns] = useState<Sign[]>([]);
  const turn = useRef<AbortController | null>(null);
  const room = useRef<HTMLDivElement>(null);

  const show = useCallback((found: Trace | keyof typeof TROUBLE) => {
    const good = typeof found === "string" ? null : found;
    setBusy(false);
    setSigns([]);
    setTrace(good);
    setTrouble(typeof found === "string" ? found : null);
    cellar.dig(good?.calls ?? [], good?.ok !== false);
  }, [cellar]);

  /** Whatever was asked for before does not count any more. */
  const begin = useCallback(() => {
    turn.current?.abort();
    turn.current = new AbortController();
    setBusy(true);
    return turn.current.signal;
  }, []);

  const run = useCallback(async (sig: string) => {
    const signal = begin();
    const found = isSignature(sig) ? await seek(sig, signal) : "wrong";
    if (signal.aborted) return;
    show(found);
    if (found !== "wrong") history.replaceState(null, "", `/trace/${sig}`);
  }, [begin, show]);

  useEffect(() => {
    cellar.signs = setSigns;
    const mine = (turn.current = new AbortController());
    if (first) void run(first);
    void newest(new AbortController().signal).then(async (txs) => {
      setFresh(txs.filter(({ symbol }, i) => txs.findIndex((other) => other.symbol === symbol) === i).slice(0, 2));
      if (first) return;
      // The larger ones have more to show.
      const found = await pick(txs.filter(({ units }) => units && units > 80_000 && units < 400_000).map(({ sig }) => sig), mine.signal);
      if (found && !mine.signal.aborted) show(found);
    });
    return () => turn.current?.abort();
  }, [cellar, first, run, show]);

  const take = (sig: string) => {
    setText(sig);
    void run(sig);
  };
  const fall = async () => {
    const signal = begin();
    const found = await pick(await fallen(), signal);
    if (signal.aborted) return;
    if (!found) return show("away");
    setText(found.sig);
    show(found);
    history.replaceState(null, "", `/trace/${found.sig}`);
  };

  return (
    <>
      <Panorama
        title="Trace"
        lead="Paste a transaction and watch it run again."
        show={cellar}
        pace={30}
        high="lg:min-h-[720px]"
        over={<div ref={room} className="absolute inset-0">{signs.map((sign, i) => <Name key={`${trace?.sig}${i}`} sign={sign} room={room.current?.clientWidth ?? 0} />)}</div>}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            // Without another one in the field the same runs once more.
            const asked = text.trim();
            if (trace && (!asked || asked === trace.sig)) cellar.dig(trace.calls, trace.ok !== false);
            else void run(asked);
          }}
          className="flex h-[58px] w-full items-center gap-2 rounded-[14px] border border-white/25 bg-black/80 pl-4 pr-1.5 transition-colors focus-within:border-white/55 lg:w-[26rem]"
        >
          <input value={text} onChange={(event) => setText(event.target.value)} onFocus={(event) => event.target.select()} placeholder="Transaction signature" aria-label="Transaction signature" spellCheck={false} autoComplete="off" className="h-full w-0 flex-1 text-ellipsis bg-transparent text-[17px] outline-none placeholder:text-white/50" />
          <button type="submit" disabled={busy || !(text.trim() || trace)} className="flex h-[46px] shrink-0 items-center gap-2 rounded-[10px] bg-blood px-5 text-[17px] font-bold text-white transition-opacity active:translate-y-px disabled:opacity-55">
            <Play size={17} weight="fill" /> Run
          </button>
        </form>
        <div className="mt-3 flex h-11 w-0 items-center gap-x-5">
          {fresh.map(({ sig, kind, symbol }, i) => (
            <button key={sig} type="button" onClick={() => take(sig)} className={`${PICK} ${i ? "max-sm:hidden" : ""}`}>
              <Pixels art={DROP} className={`h-6 ${HANGS}`} /> {kind === "buy" ? "Buy" : "Sell"} {plain(symbol!, 10)}
            </button>
          ))}
          {fresh.length > 0 && <button type="button" onClick={() => void fall()} className={PICK}><Pixels art={SKULL} className={`h-6 ${HANGS}`} /> Failed</button>}
        </div>
        <p role="status" className="mt-1 min-h-7 max-w-[26rem] text-[17px] leading-snug text-accent">
          {trouble ? TROUBLE[trouble] : trace && (trace.again ? trace.reason : "Its accounts have changed since, so it cannot run again.")}
        </p>
      </Panorama>

      {trace && (
        <>
          <Figures items={[...(trace.units === null ? [] : [[count(trace.units), "compute units"] as [string, string]]), [count(trace.calls.length), trace.calls.length === 1 ? "call" : "calls"], ...(trace.fee === null ? [] : [[sol(trace.fee / 1e9), "SOL fee"] as [string, string]])]} />
          <Steps key={trace.sig} trace={trace} />
          {trace.logs.length > 0 && (
            <Fold name="Log">
              <pre className="max-h-[520px] overflow-auto whitespace-pre font-mono text-[15px] leading-[1.6] text-white/80">{trace.logs.join("\n")}</pre>
            </Fold>
          )}
        </>
      )}
    </>
  );
}

/** The name of a chamber appears once the drop is in it. Where there is no room for it the pointer brings it. */
function Name({ sign: { left, top, wide, high, name, units, failed, at }, room }: { sign: Sign; room: number }) {
  if (at < 0) return null;
  return (
    <motion.p title={units === null ? name : `${name}, ${count(units)} units`} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: at, duration: 0.3 }} className={`absolute flex justify-center whitespace-nowrap text-[16px] font-semibold leading-none [text-shadow:0_0_6px_#000,0_0_3px_#000] ${failed ? "text-accent" : "text-white"}`} style={{ left: `${left * 100}%`, top: `${top * 100}%`, width: `${wide * 100}%`, height: `${high * 100}%` }}>
      {name.length * 8.6 + 14 < wide * room && name}
    </motion.p>
  );
}

type Step = ReturnType<typeof together>[number];

/** What the transaction itself called, one after the other. A click shows what each of them called. */
function Steps({ trace: { sig, calls } }: { trace: Trace }) {
  const [open, setOpen] = useState<number | null>(null);
  const steps = together(calls);
  const most = Math.max(...steps.map(({ units }) => units ?? 0), 1);
  return (
    <section className="card mt-5 overflow-hidden">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 p-5 pb-4 sm:px-8 sm:pt-7">
        <h2 className="font-display text-[28px] leading-[1.13]">Step by step</h2>
        <Link href={`/explorer/tx/${sig}`} prefetch={false} className="text-[17px] font-semibold text-accent transition-colors hover:text-white">{short(sig)}</Link>
      </div>
      <ol>
        {steps.map((step, i) => {
          if (step.deep) return null;
          const next = steps.findIndex(({ deep }, k) => k > i && deep === 0);
          const inside = steps.slice(i + 1, next < 0 ? steps.length : next);
          return (
            <li key={i} className="border-t border-white/10">
              <button type="button" disabled={!inside.length} aria-expanded={inside.length ? open === i : undefined} onClick={() => setOpen(open === i ? null : i)} className="block w-full px-5 text-left transition-colors enabled:hover:bg-blood/12 sm:px-8">
                <Row step={step} most={most} more={inside.length > 0} open={open === i} />
              </button>
              <AnimatePresence initial={false}>
                {open === i && (
                  <motion.ol initial={{ height: 0 }} animate={{ height: "auto" }} exit={{ height: 0 }} transition={{ duration: 0.25 }} className="overflow-hidden bg-black/40">
                    {inside.map((one, k) => <li key={k} className="border-t border-white/[0.07] px-5 sm:px-8"><Row step={one} most={most} /></li>)}
                  </motion.ol>
                )}
              </AnimatePresence>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function Row({ step: { name, did, units, deep, failed, times }, most, more, open }: { step: Step; most: number; more?: boolean; open?: boolean }) {
  return (
    <span className="grid min-h-[76px] grid-cols-[44px_minmax(0,1fr)_auto_18px] items-center gap-x-4 sm:grid-cols-[44px_minmax(0,1fr)_minmax(0,1fr)_90px_18px] sm:gap-x-6" style={{ paddingLeft: deep * 22 }}>
      <Pixels art={relicArt(name, did)} className="size-10" />
      <span className="min-w-0 py-3">
        <span className="block truncate text-[19px] font-semibold">{name}{times > 1 && <span className="ml-2 text-white/65">×{times}</span>}</span>
        <span className={`block truncate text-[17px] ${failed ? "text-accent" : "text-white/65"}`}>{failed ? "Failed" : did}</span>
      </span>
      <span className="h-3 max-sm:hidden" aria-hidden>
        {units !== null && <span className={`block h-full ${failed ? "bg-white/30" : "bg-blood"}`} style={{ width: `${Math.max((units / most) * 100, 0.6)}%` }} />}
      </span>
      <span className="figures text-right text-[19px]">{units !== null && count(units)}</span>
      {more ? <CaretDown size={18} weight="bold" className={`text-white/60 transition-transform duration-200 ${open ? "rotate-180" : ""}`} /> : <span />}
    </span>
  );
}
