"use client";

import NumberFlow, { type Format } from "@number-flow/react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { count, short } from "@/lib/format";
import { type Box, Panorama as Night } from "@/lib/panorama";
import { polled } from "@/lib/polled";
import type { Rerun, Run } from "@/lib/rerun";
import { Tally } from "@/lib/tally";
import { usePixels } from "@/lib/use-pixels";
import { Belt } from "./Belt";
import { Figures } from "./Figures";
import { SolMark } from "./icons/BrandIcons";
import { Mark } from "./Mark";

const EVERY_MS = 1_000;
/** Rows that can be seen, and how high each of them is. */
const ROWS = 5;
/** Blocks that came while nobody looked are not played one by one. */
const MOST_WAITING = 8;
const TENTH: Format = { minimumFractionDigits: 1, maximumFractionDigits: 1 };
const COLUMNS = "grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-x-3 px-4 sm:px-7 lg:gap-x-5";
/** With a time for each block there is one column more. */
const WIDE = ["lg:grid-cols-[7.5rem_minmax(0,1fr)_auto_minmax(0,1fr)]", "lg:grid-cols-[7.5rem_minmax(0,1fr)_auto_minmax(0,1fr)_4.2rem]"] as const;

/** `silent` says that nobody has answered yet, though somebody was asked. */
type Heard = { run: Run | null; silent: boolean };

const heard = polled<Heard>(EVERY_MS, { run: null, silent: false }, async () => {
  try {
    const answer = await fetch("/api/replay/state", { signal: AbortSignal.timeout(4_000) });
    if (!answer.ok) throw new Error("The replay does not answer");
    const run = (await answer.json()) as Run;
    return () => ({ run, silent: false });
  } catch (error) {
    heard.set("now", (had) => (had.run || had.silent ? had : { run: null, silent: true }));
    throw error;
  }
});

/** The last blocks, newest first. Those of one answer come down one after the other, and none while the pointer is on them. */
function useRows(run: Run | null, held: React.RefObject<boolean>): Rerun[] {
  const [rows, setRows] = useState<Rerun[]>([]);
  const waiting = useRef<Rerun[]>([]);
  const newest = useRef(0);
  const before = useRef(0);

  useEffect(() => {
    if (!run) return;
    const broke = run.inARow < before.current;
    before.current = run.inARow;
    if (broke) [waiting.current, newest.current] = [[], 0];
    const came = run.last.filter(([slot]) => slot > newest.current);
    if (!came.length) return broke ? setRows([]) : undefined;
    const first = !newest.current;
    newest.current = came[came.length - 1][0];
    if (first) return setRows([...came].reverse().slice(0, ROWS + 1));
    waiting.current = [...waiting.current, ...came].slice(-MOST_WAITING);
  }, [run]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const next = () => {
      const one = held.current ? undefined : waiting.current.shift();
      if (one) setRows((had) => [one, ...had].slice(0, ROWS + 1));
      timer = setTimeout(next, waiting.current.length > 5 ? 130 : 210);
    };
    next();
    return () => clearTimeout(timer);
  }, [held]);

  return rows;
}

/** How many blocks in a row our engine has run once more with the chain's own bank hash, and the last of them, hash beside hash. */
export function Unbroken() {
  const { run, silent } = heard.use("now");
  const held = useRef(false);
  const rows = useRows(run, held);
  const [tally] = useState(() => new Tally());
  useEffect(() => {
    tally.calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (run) tally.reach(run.inARow);
  }, [run, tally]);

  const timed = rows.some(([, , , ms]) => ms !== null);
  const columns = `${COLUMNS} ${WIDE[timed ? 1 : 0]}`;
  const figures: [ReactNode, string][] = run
    ? [
        ...(run.meanMs ? [[<NumberFlow key="mean" value={run.meanMs} format={TENTH} suffix=" ms" locales="en-US" />, "for a block, on average"] as [ReactNode, string]] : []),
        ...(run.accounts ? [[<NumberFlow key="accounts" value={run.accounts} locales="en-US" />, "accounts in memory"] as [ReactNode, string]] : []),
        ...(run.layers ? [[<NumberFlow key="layers" value={run.layers} locales="en-US" />, "validators' snapshots matched"] as [ReactNode, string]] : []),
      ]
    : [];

  return (
    <>
      <Sky tally={tally} run={run} silent={silent} />
      {rows.length > 0 && (
        <section aria-label="The last blocks" className="card mt-5 overflow-hidden" style={{ "--rows": Math.min(rows.length, ROWS) } as React.CSSProperties} onPointerEnter={(event) => (held.current = event.pointerType === "mouse")} onPointerLeave={() => (held.current = false)}>
          <div className={`${columns} h-[52px] bg-white/[0.045] text-[16px] text-white/75 sm:text-[17px]`}>
            <span className="max-lg:hidden">Slot</span>
            <span className="flex items-center gap-2.5 whitespace-nowrap"><Mark className="h-[24px]" /> Blood Client<span className="-ml-1 text-white/55 max-lg:hidden">bank hash</span></span>
            <span className="invisible font-pixel text-[26px]" aria-hidden>=</span>
            <span className="flex items-center gap-2.5 whitespace-nowrap"><SolMark className="size-[22px]" /> Solana<span className="-ml-1 text-white/55 max-lg:hidden">bank hash</span></span>
            {timed && <span className="text-right max-lg:hidden">Time</span>}
          </div>
          <Belt top={rows[0][0]} lasts={170} className="h-[calc(var(--rows)*80px)] lg:h-[calc(var(--rows)*56px)]">
            {rows.map(([slot, ours, chains, ms], i) => (
              <li key={slot} className={`${columns} h-20 content-center gap-y-1.5 border-t border-white/10 lg:h-14 ${i === 0 ? "animate-fresh" : ""}`}>
                <span className="text-[17px] font-semibold tabular-nums max-lg:col-span-2 lg:text-[18px]">{count(slot)}</span>
                {ms !== null && <span className="text-right text-[17px] tabular-nums text-white/75 max-lg:col-start-3 max-lg:row-start-1 lg:order-last">{Math.round(ms)} ms</span>}
                <Hash of={ours} />
                <span className="font-pixel text-[26px] leading-none text-accent" aria-label="the same as">=</span>
                <Hash of={chains} />
              </li>
            ))}
          </Belt>
        </section>
      )}
      {figures.length > 0 && <Figures items={figures} />}
    </>
  );
}

const Hash = ({ of }: { of: string }) => (
  <span className="truncate font-mono text-[15px] text-white/90" title={of}>
    <span className="lg:hidden" aria-hidden>{short(of, 6)}</span>
    <span className="max-lg:sr-only">{of}</span>
  </span>
);

/** The night with the figures in it, which are painted, and the words under them. */
function Sky({ tally, run, silent }: { tally: Tally; run: Run | null; silent: boolean }) {
  const night = useRef<Night>(null);
  night.current ??= new Night();
  const frame = useRef<HTMLElement>(null);
  const figures = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const canvas = usePixels((width) => (width < 640 ? 2 : width < 900 ? 3 : 4), 30, (field, seconds, size) => {
    if (!night.current!.fits(field, tally)) {
      const panel = frame.current!.getBoundingClientRect();
      const box = (element: HTMLElement): Box => {
        const { left, top, right, bottom } = element.getBoundingClientRect();
        return { left: Math.round((left - panel.left) / size), top: Math.round((top - panel.top) / size), right: Math.round((right - panel.left) / size), bottom: Math.round((bottom - panel.top) / size) };
      };
      const [room, also] = [box(figures.current!), box(words.current!)];
      // Nothing may drip into the figures either.
      night.current!.build(field, tally, { words: { ...room, top: room.top - 1, bottom: also.bottom }, also, room, phone: matchMedia("(width < 40rem)").matches });
    }
    night.current!.paint(field, seconds, tally);
  });
  const longest = run?.longest && run.longest > run.inARow ? run.longest : null;
  // The words are as wide as their font makes them.
  useEffect(() => {
    [tally.silent, tally.stale] = [silent, true];
    void document.fonts.ready.then(() => (tally.stale = true));
  }, [tally, silent, longest === null]);

  return (
    <header ref={frame} className="relative overflow-hidden rounded-[22px] bg-black">
      <canvas ref={canvas} aria-hidden className="absolute left-0 top-0 [image-rendering:pixelated]" />
      {/* On a low screen the figures are a size smaller, so that the last blocks can be seen under them. */}
      <div className="relative pb-[72px] pt-11 sm:px-9 sm:pb-[84px] sm:pt-12 lg:px-[52px] lg:[@media(height<860px)]:pb-[74px] lg:[@media(height<860px)]:pt-9">
        <div ref={figures} className="mx-1.5 h-[98px] sm:mx-0 sm:h-[160px] lg:h-[242px] lg:[@media(height<860px)]:h-[190px]" />
        <div ref={words} className="mt-2 w-fit max-sm:mx-5 sm:max-w-[66%]">
          <h1 className="text-balance font-display text-[clamp(2rem,4vw,3.1rem)] leading-[1.05]">
            {silent ? "Replay" : <>{run && <span className="sr-only">{count(run.inARow)} </span>}blocks in a row</>}
          </h1>
          <p className="mt-2 text-pretty text-[18px] leading-[1.45] text-white/90 sm:text-[21px]">{silent ? "Every block of Solana, run from scratch in Blood." : "Each one run from scratch in Blood. Same bank hash as Solana."}{longest && ` The longest run was ${count(longest)}.`}</p>
        </div>
      </div>
    </header>
  );
}
