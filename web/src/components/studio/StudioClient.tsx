"use client";

import { DownloadSimple, Play } from "@phosphor-icons/react";
import { motion } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Figures } from "@/components/Figures";
import { Fold } from "@/components/Fold";
import { Panorama } from "@/components/Panorama";
import { Pixels } from "@/components/Pixels";
import { type Ask, type Brew, brew, written } from "@/lib/brew";
import { count } from "@/lib/format";
import { Laboratory, VESSELS } from "@/lib/laboratory";
import { Editor, Said } from "./Editor";
import { BLOOD, POISON } from "./pictures";
import { spoiled, type Vial, VIALS } from "./vials";

/** The site's way to the compiler gives up after 45 seconds itself. */
const PATIENCE = 60_000;

const asker = (signal: AbortSignal): Ask => async (action, body) => {
  try {
    const response = await fetch(`/api/studio/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(PATIENCE)]) });
    return { status: response.status, data: await response.json() };
  } catch {
    return { status: 503, data: {} };
  }
};

export function StudioClient() {
  const [lab] = useState(() => new Laboratory());
  const [vial, setVial] = useState<{ of: Vial; black: boolean }>({ of: VIALS[0], black: false });
  const [source, setSource] = useState(VIALS[0].source);
  const [brewed, setBrewed] = useState<Brew | null>(null);
  const [busy, setBusy] = useState(false);
  const [full, setFull] = useState(false);
  const turn = useRef<AbortController | null>(null);
  const bench = useRef<HTMLDivElement>(null);

  /** What an older program left: its answer, its blood, and a run that is still on its way. */
  const clear = useCallback(() => {
    turn.current?.abort();
    turn.current = null;
    lab.empty();
    setBrewed(null);
    setBusy(false);
    setFull(false);
  }, [lab]);

  const run = useCallback(async (program: string, inputs: Vial["inputs"], quiet = false) => {
    clear();
    const mine = new AbortController();
    turn.current = mine;
    setBusy(true);
    const result = await brew(program, inputs, asker(mine.signal), (step, how) => mine.signal.aborted || lab.tell(step, how));
    if (mine.signal.aborted) return;
    setBusy(false);
    if (!(quiet && result.trouble)) setBrewed(result);
  }, [clear, lab]);

  useEffect(() => {
    lab.brim = () => setFull(true);
    // The first program runs by itself, so that one sees at once what happens here.
    const first = setTimeout(() => void run(VIALS[0].source, VIALS[0].inputs, true), 600);
    return () => {
      clearTimeout(first);
      turn.current?.abort();
    };
  }, [lab, run]);

  /** On a phone the vessels may be out of sight by then. */
  const start = (program: string, inputs: Vial["inputs"]) => {
    bench.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    void run(program, inputs);
  };

  const take = (of: Vial, black: boolean) => {
    const program = black ? spoiled(of) : of.source;
    setVial({ of, black });
    setSource(program);
    start(program, of.inputs);
  };

  const { built, units, logs = [], refusal, trouble } = brewed ?? {};
  const wrote = written(source, logs);
  const said = trouble ?? refusal?.says;

  return (
    <>
      <Panorama
        title="Blood Studio"
        lead="Write a Solana program and watch it run."
        show={lab}
        high="lg:h-[clamp(640px,calc(100svh-112px),880px)] lg:grid-rows-[minmax(0,1fr)] lg:grid-cols-[minmax(0,1fr)_500px]! xl:grid-cols-[minmax(0,1fr)_620px]!"
        over={
          <>
            <div ref={bench} className="absolute inset-0 scroll-mb-4 scroll-mt-20" />
            {["Check", "Compile", "Run"].map((name, i) => (
              <p key={name} className="absolute bottom-0 -translate-x-1/2 text-[17px] font-semibold sm:text-[20px]" style={{ left: `${VESSELS[i] * 100}%` }}>{name}</p>
            ))}
            {full && units !== undefined && (
              <motion.p initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} className="figures absolute bottom-[58px] whitespace-nowrap text-center text-[26px] sm:bottom-[84px] sm:text-[36px] lg:bottom-[104px] lg:text-[52px]" style={{ left: `${VESSELS[2] * 100}%`, x: "-50%" }}>
                {count(units)}
                <span className="mt-1.5 block font-sans text-[16px] font-semibold tracking-normal max-sm:hidden">compute units</span>
              </motion.p>
            )}
          </>
        }
        card={
          <div className="flex min-w-0 flex-col max-lg:mt-6">
            <Shelf chosen={vial} onTake={take} />
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-b-[18px] border border-t-0 border-white/15 bg-[#0a0506]/95">
              <Editor source={source} onChange={(next) => { clear(); setSource(next); }} onRun={() => start(source, vial.of.inputs)} wrong={refusal?.line ? { line: refusal.line, says: refusal.says } : null} />
              <div className="flex items-center justify-end gap-4 border-t border-white/10 p-3 pl-5">
                <p role="status" className={`min-w-0 flex-1 text-[17px] leading-snug text-accent ${refusal?.line ? "sr-only" : ""}`}>{said && <Said text={said} />}</p>
                <button type="button" disabled={busy || !source.trim()} onClick={() => start(source, vial.of.inputs)} className="flex h-[52px] shrink-0 items-center gap-2.5 rounded-[12px] bg-blood px-8 text-[19px] font-bold text-white transition-opacity active:translate-y-px disabled:opacity-55">
                  <Play size={18} weight="fill" /> Run
                </button>
              </div>
            </div>
          </div>
        }
      />

      {built && <Figures className="mt-5 sm:hidden" items={[...(units === undefined ? [] : [[count(units), "compute units"] as [string, string]]), [count(built.bytes), "bytes"]]} />}

      {wrote.length > 0 && (
        <section className="card mt-5 p-5 sm:p-8">
          <h2 className="font-display text-[28px] leading-[1.13]">What it wrote</h2>
          <dl className="mt-3">
            {wrote.map(([name, value], i) => (
              <div key={i} className="flex flex-wrap items-baseline justify-between gap-x-6 border-t border-white/10 py-3.5 first:border-t-0">
                {name && <dt className="text-[19px] text-white/75">{name}</dt>}
                <dd className="figures min-w-0 break-words text-[26px] sm:text-[32px]">{value}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}

      {(built || refusal) && (
        <Fold name={built ? "What the compiler made" : "What the compiler said"}>
          {refusal && <Listing name="Its answer" text={refusal.raw} />}
          {built && (
            <>
              <Listing name="Solana code" text={built.asm} />
              <Listing name="LLVM code" text={built.ir} />
              {logs.length > 0 && <Listing name="Log" text={logs.join("\n")} />}
              <a download={`${vial.of.id}.so`} href={`data:application/octet-stream;base64,${built.so}`} className="mt-6 inline-flex h-12 items-center gap-2.5 rounded-[12px] border border-white/20 px-5 text-[17px] font-semibold transition-colors hover:border-accent">
                <DownloadSimple size={20} weight="bold" /> Program file, {count(built.bytes)} bytes
              </a>
            </>
          )}
        </Fold>
      )}
    </>
  );
}

/** The programs as vials that one takes down. Beside each stands a black one: the same with a fault in it. */
function Shelf({ chosen, onTake }: { chosen: { of: Vial; black: boolean }; onTake: (of: Vial, black: boolean) => void }) {
  return (
    <div role="group" aria-label="Programs" className="grid grid-cols-3 sm:grid-cols-6">
      {VIALS.map((of, i) => (
        <div key={of.id} className="flex flex-col">
          <div className="flex h-[74px] items-end justify-center">
            {[false, true].map((black) => {
              if (black && !of.black) return null;
              const down = chosen.of === of && chosen.black === black;
              const name = black ? of.black!.name : of.name;
              return (
                <button key={name} type="button" aria-label={name} aria-pressed={down} title={name} onClick={() => onTake(of, black)} className={`transition-transform duration-200 hover:-translate-y-1.5 ${down ? "-translate-y-2.5" : ""}`}>
                  <Pixels art={black ? POISON : BLOOD} className="h-16 w-12" />
                </button>
              );
            })}
          </div>
          <p className={`flex h-10 items-center justify-center border-t-4 border-[#951627] bg-[#1a070b] text-[17px] font-semibold ${i === 0 ? "sm:rounded-tl-[4px]" : ""} ${chosen.of === of ? "text-white" : "text-white/70"}`}>{of.name}</p>
        </div>
      ))}
    </div>
  );
}

function Listing({ name, text }: { name: string; text: string }) {
  return (
    <section className="mt-7 first:mt-0">
      <h3 className="text-[20px] font-semibold">{name}</h3>
      <pre className="mt-3 max-h-[420px] overflow-auto whitespace-pre font-mono text-[15px] leading-[1.6] text-white/80">{text}</pre>
    </section>
  );
}
