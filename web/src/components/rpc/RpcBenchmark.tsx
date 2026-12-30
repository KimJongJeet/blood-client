"use client";

import NumberFlow from "@number-flow/react";
import { useEffect, useRef, useState } from "react";
import { type BenchmarkRowResult, COMPETITOR_PRESETS, type CompetitorPreset, computeBenchmarkSummary, runRpcBenchmark, validateCustomRpcUrl } from "@/lib/rpc-benchmark";
import { DOT, TUBE, Tubes } from "@/lib/tubes";
import { usePixels } from "@/lib/use-pixels";

const OTHERS: [key: CompetitorPreset, name: string][] = [["publicnode", "PublicNode"], ["solana", "Solana"], ["custom", "Yours"]];

/** Our RPC against another one: both get the same questions at the same moment, from the visitor's own browser. */
export function RpcBenchmark() {
  const [tubes] = useState(() => new Tubes());
  const [other, setOther] = useState<CompetitorPreset>("publicnode");
  const [url, setUrl] = useState("");
  const [rows, setRows] = useState<BenchmarkRowResult[]>([]);
  const [state, setState] = useState<"rest" | "runs" | "done">("rest");
  const [problem, setProblem] = useState<string | null>(null);
  const run = useRef<AbortController | null>(null);
  const lanes = [useRef<HTMLDivElement>(null), useRef<HTMLDivElement>(null)];
  const canvas = usePixels(DOT, 20, (field, seconds) => tubes.paint(field, seconds, lanes.map(({ current }) => Math.round((current?.offsetTop ?? 0) / DOT))));

  useEffect(() => () => run.current?.abort(), []);

  const clear = () => {
    run.current?.abort();
    tubes.goals = [0, 0];
    setRows([]);
    setState("rest");
    setProblem(null);
  };
  const start = async () => {
    clear();
    const asked = other === "custom" ? validateCustomRpcUrl(url) : { ok: true as const, url: COMPETITOR_PRESETS[other].url };
    if (!asked.ok) return setProblem(asked.reason);
    const mine = new AbortController();
    run.current = mine;
    setState("runs");
    const done: BenchmarkRowResult[] = [];
    await runRpcBenchmark({
      competitorUrl: asked.url,
      signal: mine.signal,
      onRow: (row, index, total) => {
        done.push(row);
        const { bloodAvgMs, sharedCount, peerSharedAvgMs } = computeBenchmarkSummary(done);
        const best = Math.min(bloodAvgMs ?? Infinity, sharedCount ? peerSharedAvgMs! : Infinity);
        const far = (index + 1) / total;
        tubes.goals = [bloodAvgMs ? (best / bloodAvgMs) * far : 0, sharedCount ? (best / peerSharedAvgMs!) * far : 0];
        setRows([...done]);
      },
    });
    if (mine.signal.aborted) return;
    setState("done");
    if (!computeBenchmarkSummary(done).sharedCount) setProblem(`${other === "custom" ? "It" : OTHERS.find(([key]) => key === other)![1]} does not answer a browser.`);
  };

  const { bloodAvgMs, peerSharedAvgMs, sharedCount, bloodOkCount, peerOkCount, totalCount } = computeBenchmarkSummary(rows);
  const times = [bloodAvgMs, sharedCount ? peerSharedAvgMs : null];
  const answered = [bloodOkCount, peerOkCount];
  const names = ["Blood", OTHERS.find(([key]) => key === other)![1]];

  return (
    <section id="speed-test" className="card mt-5 scroll-mt-24 p-5 sm:p-8">
      <div className="flex flex-wrap items-center justify-between gap-x-8 gap-y-4">
        <h2 className="font-display text-[28px] leading-[1.13]">How fast?</h2>
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Against">
          {OTHERS.map(([key, name]) => (
            <button key={key} type="button" aria-pressed={other === key} onClick={() => { clear(); setOther(key); }} className={`h-11 rounded-[11px] px-4 text-[17px] font-semibold transition-colors ${other === key ? "bg-white/15 text-white" : "text-white/65 hover:text-white"}`}>{name}</button>
          ))}
          <button type="button" onClick={() => void start()} disabled={state === "runs"} className="ml-1 h-11 rounded-[11px] bg-blood px-6 text-[17px] font-[650] text-white transition-opacity disabled:opacity-50">Race</button>
        </div>
      </div>
      {other === "custom" && <input value={url} onChange={(event) => setUrl(event.target.value)} onKeyDown={(event) => event.key === "Enter" && void start()} placeholder="https://" aria-label="Address of your RPC" spellCheck={false} autoComplete="off" className="mt-4 h-[54px] w-full rounded-[13px] border border-white/20 bg-black/75 px-4 text-[17px] outline-none placeholder:text-white/50 focus:border-white/45" />}
      <div className="relative mt-6">
        <canvas ref={canvas} aria-hidden className="absolute left-0 top-0 [image-rendering:pixelated]" />
        {names.map((name, i) => (
          <div key={i} className={i ? "mt-7" : ""}>
            <div className="relative flex min-h-[52px] items-end justify-between gap-4 pb-3">
              <span className="text-[19px] font-semibold">{name}{state === "done" && <span className="ml-3 font-normal text-white/60">{answered[i]} of {totalCount} answered</span>}</span>
              <span className="figures text-[clamp(2rem,4vw,3rem)]">{times[i] !== null && <NumberFlow value={times[i]!} suffix=" ms" locales="en-US" />}</span>
            </div>
            <div ref={lanes[i]} style={{ height: TUBE.high * DOT }} />
          </div>
        ))}
      </div>
      {problem && <p role="alert" className="mt-5 text-[17px] text-accent">{problem}</p>}
    </section>
  );
}
