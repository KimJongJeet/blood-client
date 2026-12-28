"use client";

import { useState } from "react";

export type Entry = readonly [hash: string, kinds: string];

const KINDS = [
  { name: "legacy", colour: "#8f8f95" },
  { name: "v0", colour: "#ffb3ae" },
  { name: "v1", colour: "#d3202b" },
];

/** All entries of a block on the thread of hashes that runs through them, the tick at its end. */
export function Entries({ entries, tick }: { entries: readonly Entry[]; tick: string }) {
  const all = [...entries, [tick, ""] as const];
  const [on, setOn] = useState(all.length - 1);
  const [hash, kinds] = all[on];
  const named = [...kinds].map((kind) => KINDS[Number(kind)].name);
  return (
    <figure aria-label={`${entries.length} entries and a tick on one chain of hashes`} className="card overflow-hidden">
      <div className="p-4 sm:p-6">
        <Thread all={all} on={on} onPick={setOn} columns={22} width={696} className="max-md:hidden" />
        <Thread all={all} on={on} onPick={setOn} columns={13} width={343} className="md:hidden" />
        <div className="mt-6 grid gap-x-8 gap-y-3 border-t border-white/10 pt-5 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
          <p className="min-h-[52px] text-[17px] leading-[1.5]">
            <span className="font-semibold">{kinds ? `Entry ${on + 1}` : "The tick"}</span>
            <span className="text-white/70">{kinds ? `, ${named.length === 1 ? `one ${named[0]} transaction` : `${named.length} transactions: ${named.join(", ")}`}` : ": no transactions, only a hash of the one before"}</span>
            <span className="block font-mono text-[16px] text-[#ffc9a8]">{hash}…</span>
          </p>
          <ul className="flex flex-wrap gap-x-5 gap-y-2 text-[16px] text-white/80">
            {[...KINDS, { name: "tick", colour: "#ffffff" }].map(({ name, colour }) => (
              <li key={name} className="flex items-center gap-2"><span className="size-3.5 rounded-full" style={{ background: colour }} /> {name}</li>
            ))}
          </ul>
        </div>
      </div>
    </figure>
  );
}

function Thread({ all, on, onPick, columns, width, className }: { all: readonly Entry[]; on: number; onPick: (at: number) => void; columns: number; width: number; className: string }) {
  const pitch = width / columns;
  const rows = Math.ceil(all.length / columns);
  const r = pitch * 0.36;
  const spot = (i: number): [number, number] => {
    const row = Math.floor(i / columns);
    const column = row % 2 ? columns - 1 - (i % columns) : i % columns;
    return [(column + 0.5) * pitch, (row + 0.5) * pitch];
  };
  let line = "";
  for (let row = 0; row < rows; row++) {
    const [first, last] = [spot(row * columns), spot(Math.min(all.length, (row + 1) * columns) - 1)];
    line += `${row ? "L" : "M"}${first[0]} ${first[1]}L${last[0]} ${last[1]}`;
  }
  return (
    <svg aria-hidden viewBox={`0 0 ${width} ${rows * pitch}`} className={`block w-full ${className}`}>
      <path d={line} fill="none" stroke="#5c0f17" strokeWidth={pitch * 0.2} strokeLinejoin="round" strokeLinecap="round" />
      {all.map(([, kinds], i) => {
        const [x, y] = spot(i);
        return (
          <g key={i} className="cursor-pointer" onPointerEnter={(event) => event.pointerType === "mouse" && onPick(i)} onClick={() => onPick(i)}>
            <rect x={x - pitch / 2} y={y - pitch / 2} width={pitch} height={pitch} fill="transparent" />
            {kinds.length < 2 ? (
              <circle cx={x} cy={y} r={r} fill={kinds ? KINDS[Number(kinds)].colour : "#ffffff"} />
            ) : (
              [...kinds].map((kind, k) => {
                const angle = (k / kinds.length) * 2 * Math.PI - Math.PI / 2;
                return <circle key={k} cx={+(x + Math.cos(angle) * r * 0.52).toFixed(2)} cy={+(y + Math.sin(angle) * r * 0.52).toFixed(2)} r={+(r * 0.56).toFixed(2)} fill={KINDS[Number(kind)].colour} stroke="#0b0b0c" strokeWidth={1.2} />;
              })
            )}
            {on === i && <circle cx={x} cy={y} r={r + 3} fill="none" stroke="#ffffff" strokeWidth={2.5} />}
          </g>
        );
      })}
    </svg>
  );
}
