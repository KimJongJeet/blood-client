"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pixels } from "@/components/Pixels";
import { type Line, type Trace, together } from "@/lib/calls";
import { count } from "@/lib/format";
import { callAt } from "@/lib/machine";
import { relicArt } from "@/lib/relics";
import { Log } from "./Log";
import { from, Machine, type Place } from "./Machine";

/** What ran: the calls at the left, every instruction and what the programs wrote at the right. Calls and instructions are
 *  always at the same place of the run. `asked` is a call that somebody chose in the picture. */
export function Inside({ trace, asked }: { trace: Trace; asked: { call: number } | null }) {
  const { sig, run, calls, ok, logs } = trace;
  const lines = useMemo(() => together(calls), [calls]);
  // Of one that failed the end is worth seeing.
  const [place, setPlace] = useState<Place>(() => from(run && ok === false ? Math.max(run.total - 24, 0) : 0));
  const [list, machine, rows] = [useRef<HTMLElement>(null), useRef<HTMLElement>(null), useRef<HTMLOListElement>(null)];
  const here = run ? callAt(run.starts, place.n) : -1;
  const most = Math.max(...lines.map(({ units }) => units ?? 0), 1);

  const jump = useCallback((call: number) => {
    const start = run?.starts[call];
    if (start) setPlace(from(start.n));
  }, [run]);

  useEffect(() => {
    if (!asked) return;
    jump(asked.call);
    machine.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [asked, jump]);

  // In a long list the call that runs stays in sight.
  useEffect(() => {
    const [box, row] = [rows.current!, rows.current!.querySelector<HTMLElement>("[aria-current]")?.parentElement];
    if (row && (row.offsetTop < box.scrollTop || row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight)) box.scrollTop = row.offsetTop - box.clientHeight / 3;
  }, [here]);

  return (
    <div className={`mt-5 grid items-start gap-5 ${run ? "lg:grid-cols-[minmax(0,420px)_minmax(0,1fr)]" : ""}`}>
      <section ref={list} className="card min-w-0 overflow-hidden">
        <div className="p-5 sm:px-7">
          <h2 className="font-display text-[28px] leading-[1.13]">Step by step</h2>
          <Link href={`/explorer/tx/${sig}`} prefetch={false} className="mt-2 block break-all font-mono text-[15px] leading-[1.45] text-white/65 transition-colors hover:text-white">{sig}</Link>
        </div>
        <ol ref={rows} className="relative max-h-[880px] overflow-y-auto [scrollbar-color:#6e1021_transparent] [scrollbar-width:thin]">
          {lines.map((line) => (
            <li key={line.at} className="border-t border-white/10">
              <Row
                line={line}
                part={(line.units ?? 0) / most}
                here={here >= line.at && here < line.at + line.times}
                onClick={run?.starts[line.at] ? () => {
                  jump(line.at);
                  machine.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                } : undefined}
              />
            </li>
          ))}
        </ol>
      </section>
      {run && here >= 0 && <Machine trace={trace} call={calls[here]} place={place} move={setPlace} card={machine} beside={list} />}
      {logs.length > 0 && <Log lines={logs} />}
    </div>
  );
}

/** A call with the name that its instruction has in the program. The blood behind it is what it used of the most. */
function Row({ line: { name, asked, did, units, deep, failed, times }, part, here, onClick }: { line: Line; part: number; here: boolean; onClick?: () => void }) {
  return (
    <button type="button" disabled={!onClick} aria-current={here || undefined} onClick={onClick} className={`relative block w-full text-left transition-colors ${here ? "bg-blood/25" : "enabled:hover:bg-white/[0.05]"}`}>
      <span aria-hidden className={`absolute bottom-0 left-0 h-1 ${failed ? "bg-white/40" : "bg-blood"}`} style={{ width: `${part * 100}%` }} />
      <span className="grid min-h-[68px] grid-cols-[40px_minmax(0,1fr)_auto] items-center gap-x-4 px-5 py-2 sm:px-7" style={{ marginLeft: deep * 18 }}>
        <Pixels art={relicArt(name, did)} className="size-10" />
        <span className="min-w-0">
          <span className="block truncate text-[18px] font-semibold leading-snug">{name}{times > 1 && <span className="ml-2 text-white/65">×{times}</span>}</span>
          <span className={`block truncate leading-snug ${failed ? "text-[16px] text-accent" : asked ? "font-mono text-[15px] text-[#ffdac8]" : "text-[16px] text-white/65"}`}>{failed ? `${asked ?? ""} failed`.trim() : (asked ?? did)}</span>
        </span>
        <span className="figures text-right text-[18px]">{units !== null && count(units)}</span>
      </span>
    </button>
  );
}
