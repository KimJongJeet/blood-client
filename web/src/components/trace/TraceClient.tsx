"use client";

import { Play } from "@phosphor-icons/react";
import { motion } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Figures } from "@/components/Figures";
import { Panorama } from "@/components/Panorama";
import { Pixels } from "@/components/Pixels";
import { DROP } from "@/lib/art";
import { Catacombs, type Sign } from "@/lib/catacombs";
import type { ExplorerTxSummary } from "@/lib/explorer-read";
import { sol } from "@/lib/explorer-words";
import { count, plain } from "@/lib/format";
import { SKULL } from "@/lib/relics";
import { Inside } from "./Inside";
import { fallen, type Found, isSignature, newest, pick, seek } from "./seek";

const TROUBLE = { missing: "Our node does not have this one.", away: "Our node does not answer right now.", wrong: "That is not a transaction." };
const PICK = "group flex h-11 items-center gap-2.5 whitespace-nowrap text-[17px] font-semibold text-white/85 transition-colors hover:text-white";
const HANGS = "transition-transform duration-200 group-hover:translate-y-1";

export function TraceClient({ sig: first }: { sig?: string }) {
  const [cellar] = useState(() => new Catacombs());
  const [text, setText] = useState(first ?? "");
  const [trace, setTrace] = useState<Found | null>(null);
  const [trouble, setTrouble] = useState<keyof typeof TROUBLE | null>(null);
  const [busy, setBusy] = useState(false);
  const [fresh, setFresh] = useState<ExplorerTxSummary[]>([]);
  const [signs, setSigns] = useState<Sign[]>([]);
  const [asked, setAsked] = useState<{ call: number } | null>(null);
  /** How often the button was pressed for the one that is shown. */
  const [times, setTimes] = useState(0);
  const turn = useRef<AbortController | null>(null);
  const room = useRef<HTMLDivElement>(null);

  const show = useCallback((found: Found | keyof typeof TROUBLE) => {
    const good = typeof found === "string" ? null : found;
    setBusy(false);
    setSigns([]);
    setAsked(null);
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
    const gone = new AbortController();
    void (async () => {
      for (let k = 0; k < 3 && !gone.signal.aborted; k++) {
        const txs = await newest(gone.signal);
        setFresh(txs.filter(({ symbol }, i) => txs.findIndex((other) => other.symbol === symbol) === i).slice(0, 2));
        if (first && txs.length) return;
        // The larger ones have more to show.
        const found = first ? null : await pick(txs.filter(({ units }) => units && units > 80_000 && units < 400_000).map(({ sig }) => sig), mine.signal);
        if (!first && mine.signal.aborted) return;
        if (found) return show(found);
        await new Promise((resolve) => setTimeout(resolve, 2_000));
      }
      if (!first && !mine.signal.aborted) show("away");
    })();
    return () => {
      gone.abort();
      turn.current?.abort();
    };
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
        over={<div ref={room} className="absolute inset-0">{signs.map((sign, i) => <Name key={`${trace?.sig}${times}.${i}`} sign={sign} room={room.current?.clientWidth ?? 0} onClick={trace?.run?.starts[sign.call] ? () => setAsked({ call: sign.call }) : undefined} />)}</div>}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            // Without another one in the field the same runs once more.
            const sig = text.trim();
            if (!trace || (sig && sig !== trace.sig)) return void run(sig);
            cellar.dig(trace.calls, trace.ok !== false);
            setAsked(null);
            setTimes(times + 1);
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
          {trouble ? TROUBLE[trouble] : trace && (trace.run ? trace.reason : trace.later ? TROUBLE.away : "Its accounts have changed since, so it cannot run again.")}
        </p>
      </Panorama>

      {trace && (
        <>
          <Figures items={[...(trace.units === null ? [] : [[count(trace.units), "compute units"] as [string, string]]), ...(trace.run ? [[count(trace.run.total), "instructions"] as [string, string]] : []), [count(trace.calls.length), trace.calls.length === 1 ? "call" : "calls"], ...(trace.fee === null ? [] : [[sol(trace.fee / 1e9), "SOL fee"] as [string, string]])]} />
          <Inside key={`${trace.sig}${times}`} trace={trace} asked={asked} />
        </>
      )}
    </>
  );
}

/** The name of a chamber appears once the drop is in it, and leads to what ran there. Where there is no room for it the pointer
 *  brings it. */
function Name({ sign: { left, top, wide, high, name, units, failed, at }, room, onClick }: { sign: Sign; room: number; onClick?: () => void }) {
  if (at < 0) return null;
  return (
    <motion.button type="button" disabled={!onClick} onClick={onClick} title={units === null ? name : `${name}, ${count(units)} units`} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: at, duration: 0.3 }} className={`absolute flex justify-center whitespace-nowrap text-[16px] font-semibold leading-none [text-shadow:0_0_6px_#000,0_0_3px_#000] ${failed ? "text-accent" : "text-white"}`} style={{ left: `${left * 100}%`, top: `${top * 100}%`, width: `${wide * 100}%`, height: `${high * 100}%` }}>
      {name.length * 8.6 + 14 < wide * room && name}
    </motion.button>
  );
}
