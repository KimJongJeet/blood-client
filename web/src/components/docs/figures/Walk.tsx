"use client";

import { useRef } from "react";
import { useTurn } from "@/lib/docs/use-turn";

type Props = { roots: readonly string[]; fills: readonly number[]; tail: string };

/** The way through a block from its first set to its last: what one names is the root of the one before. */
export function Walk(props: Props) {
  const place = useRef<HTMLElement>(null);
  const [step] = useTurn(place, props.roots.length + 1, 420, 3600);
  return (
    <figure ref={place} aria-label="Thirteen sets from the first to the last. Each names the root of the set before it." className="card overflow-hidden">
      <div className="p-4 sm:p-6">
        <Chain {...props} step={step} wide className="max-md:hidden" />
        <Chain {...props} step={step} className="md:hidden" />
      </div>
      <figcaption className="border-t border-white/10 px-4 py-4 text-[16px] leading-relaxed text-white/65 sm:px-6">
        <span className="max-md:hidden">The bars are the data in each set, on one scale. </span>What a set names is the root of the one before it. The first names the last of the parent.
      </figcaption>
    </figure>
  );
}

function Chain({ roots, fills, tail, step, wide, className }: Props & { step: number; wide?: boolean; className: string }) {
  const row = wide ? 39 : 37;
  const w = wide ? 696 : 343;
  const x = wide ? { label: 0, root: 372, from: 580, to: 462, names: 592 } : { label: 0, root: 62, from: 246, to: 150, names: 256 };
  const rows = [{ name: "Parent", root: tail, fill: 0, names: "" }, ...roots.map((root, set) => ({ name: `Set ${set}`, root, fill: fills[set], names: set ? roots[set - 1] : tail }))];
  const most = Math.max(...fills);
  const top = 34;
  return (
    <svg aria-hidden viewBox={`0 0 ${w} ${top + rows.length * row}`} className={`block w-full ${className}`}>
      <g fill="rgb(255 255 255 / 0.6)" className="text-[15.5px]">
        <text x={x.root} y={14}>root</text>
        <text x={x.names} y={14}>names</text>
      </g>
      {rows.map(({ name, root, fill, names }, i) => {
        const y = top + (i + 0.5) * row;
        const before = y - row;
        const lit = i <= step;
        return (
          <g key={name} className="transition-opacity duration-300" opacity={lit ? 1 : 0.28}>
            <text x={x.label} y={y + 5.5} fill="#ffffff" className="text-[16.5px] font-semibold">{wide || name === "Parent" ? name : name.replace("Set ", "")}</text>
            {wide && fill > 0 && (
              <>
                <rect x={76} y={y - 11} width={270} height={22} rx={11} fill="rgb(255 255 255 / 0.07)" />
                <rect x={76} y={y - 11} width={Math.max(8, (fill / most) * 270)} height={22} rx={Math.min(11, Math.max(4, (fill / most) * 135))} fill={lit ? "#c11d28" : "#55555c"} className="transition-[fill] duration-300" />
              </>
            )}
            <text x={x.root} y={y + 5.5} fill={lit ? "#ff7f79" : "#ffffff"} className="font-mono text-[16.5px]">{root.slice(0, 8)}</text>
            {names && (
              <>
                <text x={x.names} y={y + 5.5} fill="#ffffff" className="font-mono text-[16.5px]">{names.slice(0, 8)}</text>
                <path d={`M${x.from} ${y}C${x.from - 60} ${y} ${x.to + 62} ${before} ${x.to + 3} ${before}`} fill="none" stroke={lit ? "#d3202b" : "#55555c"} strokeWidth={2.5} strokeLinecap="round" className="transition-[stroke] duration-300" />
                <path d={`M${x.to + 11} ${before - 6}L${x.to + 2} ${before}L${x.to + 11} ${before + 6}`} fill="none" stroke={lit ? "#d3202b" : "#55555c"} strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round" className="transition-[stroke] duration-300" />
              </>
            )}
          </g>
        );
      })}
    </svg>
  );
}
