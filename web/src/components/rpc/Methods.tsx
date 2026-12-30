"use client";

import { Fragment, memo, type ReactNode } from "react";
import { GROUPS, METHODS } from "@/lib/methods";
import { INK } from "@/lib/pixels";
import veins from "./veins.module.css";

/** Where a method stands: nobody has asked it, it is asked right now, it has answered, or it did not. */
export type Mark = { state: "asked" | "full" | "refused"; inside: number | null };

/** The place in `METHODS` of the first one of every group. */
export const FIRST = GROUPS.map((_, g) => GROUPS.slice(0, g).reduce((sum, [, methods]) => sum + methods.length, 0));

/** A small picture, drawn as in `lib/art.ts`, for the style of an element. */
function picture(art: string): string {
  const rows = art.trim().split("\n").map((row) => row.trim());
  const dots = rows.flatMap((row, y) => [...row.matchAll(/([0-9a-d])\1*/g)].map(({ 0: run, 1: ink, index }) => `<path fill="${INK[parseInt(ink, 16)]}" d="M${index} ${y}h${run.length}v1h-${run.length}z"/>`));
  return `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${rows[0].length} ${rows.length}" shape-rendering="crispEdges">${dots.join("")}</svg>`)}")`;
}

const DROP = `
....8....
....8....
...898...
...898...
..88988..
..8a988..
.8a98888.
.8a98888.
8aa988888
8a9888887
889888887
.8888877.`;

const EMPTY = `
....3....
....3....
...323...
...323...
..32223..
..32223..
.3222223.
.3222223.
322222223
322222223
322222223
.3333333.`;

const VEIN = `
...313...
...313...
..313....
..313....
..313....
...313...
...313...
....313..
....313..
....3133.
...313.3.
...313...
...313...
...313...
...313...`;

/** All that the rows are painted with. */
const PAINT = {
  "--full": picture(DROP),
  "--empty": picture(EMPTY),
  "--vein": picture(VEIN),
  "--blood": picture(VEIN.replace(/313/g, "687").replace(/3/g, "6")),
  "--light": picture(VEIN.split("\n").map((row, i) => row.replace(/313/, i % 15 > 3 && i % 15 < 7 ? ".b." : "...").replace(/3/g, ".")).join("\n")),
} as React.CSSProperties;

/** A long name goes on in the next line at one of its capitals. */
export const Name = ({ of }: { of: string }) => of.split(/(?=[A-Z_])/).map((part, i) => <Fragment key={i}>{i > 0 && <wbr />}{part}</Fragment>);

export const inMs = (ms: number) => (ms < 0.01 ? "< 0.01 ms" : `${ms < 10 ? ms.toFixed(2) : Math.round(ms)} ms`);

const Row = memo(function Row({ i, mark, chosen, open, onPick }: { i: number; mark: Mark | undefined; chosen: boolean; open: boolean | undefined; onPick: (i: number) => void }) {
  return (
    <button
      type="button"
      data-method={METHODS[i].name}
      aria-pressed={open === undefined ? chosen : undefined}
      aria-expanded={open}
      onClick={() => onPick(i)}
      className={`relative flex min-h-[45px] w-full items-center gap-3 rounded-[10px] pr-3 text-left text-[17px] font-semibold leading-[1.15] lg:text-[16px] transition-colors ${chosen ? "bg-white/10 text-white" : "text-white/85 hover:bg-white/6 hover:text-white"}`}
    >
      <span className={`${veins.drop} shrink-0`} data-state={mark?.state} />
      <span className="min-w-0 flex-1"><Name of={METHODS[i].name} /></span>
      {mark?.state === "full" && mark.inside !== null && <span className="shrink-0 whitespace-nowrap font-medium tabular-nums text-bone">{inMs(mark.inside)}</span>}
      {mark?.state === "refused" && <span className="shrink-0 font-medium text-accent">no answer</span>}
    </button>
  );
});

/** Names one below the other on a piece of vein. It comes from above and goes on below, unless it `starts` or `ends` here. */
function Run({ rows, marks, chosen, starts, ends, onward, open, onPick }: { rows: number[]; marks: Record<number, Mark>; chosen: number; starts: boolean; ends: boolean; onward: boolean; open: boolean | undefined; onPick: (i: number) => void }) {
  const last = rows.findLastIndex((i) => marks[i]);
  const deep = onward ? "100%" : last < 0 ? "0px" : `calc(var(--row) * ${last + (starts ? 1 : 0.5)})`;
  const place = { top: starts ? "calc(var(--row) / -2)" : 0, bottom: ends ? "calc(var(--row) / 2)" : 0 };
  return (
    <ul className="relative">
      <li aria-hidden className={veins.vein} style={place} />
      <li aria-hidden className={veins.blood} style={{ ...place, "--deep": deep } as React.CSSProperties}>{deep !== "0px" && <span className={veins.light} />}</li>
      {rows.map((i) => (
        <li key={i}><Row i={i} mark={marks[i]} chosen={i === chosen} open={open === undefined ? undefined : open && i === chosen} onPick={onPick} /></li>
      ))}
    </ul>
  );
}

/** One group: its name, and its methods on their vein. `only` are those that fit what somebody looks for. On a phone `under`
 *  opens below the chosen one. */
export function Group({ g, marks, chosen, only, onPick, under, className = "" }: { g: number; marks: Record<number, Mark>; chosen: number; only: Set<number> | null; onPick: (i: number) => void; under?: ReactNode; className?: string }) {
  const [name, methods] = GROUPS[g];
  const rows = methods.map((_, n) => FIRST[g] + n).filter((i) => !only || only.has(i));
  if (!rows.length) return null;
  const cut = under && rows.includes(chosen) ? rows.indexOf(chosen) + 1 : rows.length;
  const rest = rows.slice(cut);
  const common = { marks, chosen, onPick, open: under === undefined ? undefined : !!under };
  return (
    <section aria-label={name} className={className}>
      <h3 className={`mb-6 pl-[39px] font-display text-[24px] leading-none ${only ? "" : "max-lg:sr-only"}`}>{name}</h3>
      <div className={veins.group} style={PAINT}>
        <Run {...common} rows={rows.slice(0, cut)} starts ends={!rest.length} onward={rest.some((i) => marks[i])} />
        {cut < rows.length || under ? under : null}
        {rest.length > 0 && <Run {...common} rows={rest} starts={false} ends onward={false} />}
      </div>
    </section>
  );
}
