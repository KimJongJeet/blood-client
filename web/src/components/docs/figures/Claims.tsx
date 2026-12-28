"use client";

import { ArrowClockwise } from "@phosphor-icons/react";
import { useRef } from "react";
import { AGREE, HELPERS } from "@/lib/docs/facts";
import { useTurn } from "@/lib/docs/use-turn";
import { Press } from "../Controls";

/** So many of the helpers are drawn. */
const DRAWN = 32;
/** Who is asked, and which first set each of them shows. */
const ASKED: { helper: number; shows: "ours" | "another" | "" }[] = [
  { helper: 2, shows: "ours" },
  { helper: 8, shows: "another" },
  { helper: 13, shows: "ours" },
  { helper: 19, shows: "" },
  { helper: 24, shows: "ours" },
  { helper: 29, shows: "" },
];
const LINES = [
  `Nobody knows yet who leads. Some of the ${HELPERS} helpers are asked for the first shreds of the block.`,
  "One shows another set. Two have nothing yet.",
  "Three show the same root with the same signature. Now the node looks for the key that signed it.",
];

type Look = { step: number; root: string };

/** How the first set of a block is believed, in three steps. */
export function Claims({ root }: { root: string }) {
  const place = useRef<HTMLElement>(null);
  const [step, go] = useTurn(place, 3, 2600, 4500);
  return (
    <figure ref={place} aria-label="Six helpers are asked for the first shreds of a block. Three have to show the same root with the same signature." className="card overflow-hidden">
      <div className="p-4 sm:p-6">
        <Ring step={step} root={root} size={[696, 372]} radius={[296, 150]} className="max-md:hidden" />
        <Ring step={step} root={root} size={[343, 372]} radius={[142, 156]} className="md:hidden" />
      </div>
      <figcaption className="flex min-h-[84px] items-center justify-between gap-5 border-t border-white/10 px-4 py-4 text-[17px] leading-relaxed text-white/75 sm:px-6">
        <span>{LINES[step]}</span>
        <Press icon={ArrowClockwise} onClick={() => go((step + 1) % 3)}>Next</Press>
      </figcaption>
    </figure>
  );
}

function Ring({ step, root, size: [w, h], radius: [rx, ry], className }: Look & { size: [number, number]; radius: [number, number]; className: string }) {
  const [cx, cy] = [w / 2, h / 2];
  const place = (helper: number) => {
    const angle = ((helper + 0.5) / DRAWN) * 2 * Math.PI;
    return [+(cx + Math.cos(angle) * rx).toFixed(2), +(cy + Math.sin(angle) * ry).toFixed(2)];
  };
  return (
    <svg aria-hidden viewBox={`0 0 ${w} ${h}`} className={`block w-full ${className}`}>
      {ASKED.map(({ helper, shows }) => {
        const [x, y] = place(helper);
        const agrees = shows === "ours";
        return (
          <line
            key={helper}
            x1={cx}
            y1={cy}
            x2={x}
            y2={y}
            strokeWidth={step === 2 && agrees ? 6 : 2.5}
            strokeDasharray={step > 0 && !shows ? "2 9" : undefined}
            strokeLinecap="round"
            className="transition-[stroke,stroke-width] duration-500"
            stroke={step === 0 ? "#d3202b" : !shows ? "rgb(255 255 255 / 0.25)" : agrees ? "#ff3f47" : "#8f8f95"}
          />
        );
      })}
      {Array.from({ length: DRAWN }, (_, helper) => {
        const asked = ASKED.find((one) => one.helper === helper);
        const [x, y] = place(helper);
        return (
          <g key={helper}>
            <circle cx={x} cy={y} r={asked ? 21 : 9} fill={!asked ? "#3b1015" : step === 0 || asked.shows === "ours" ? "#d3202b" : asked.shows ? "#55555c" : "#1c1c1f"} stroke="#0b0b0c" strokeWidth={4} className="transition-[fill] duration-500" />
            {step > 0 && asked?.shows && <text x={x} y={y + 5} textAnchor="middle" fill="#ffffff" className="font-mono text-[14px]">{asked.shows === "ours" ? root.slice(0, 4) : "c04e"}</text>}
          </g>
        );
      })}
      <rect x={cx - 92} y={cy - 42} width={184} height={84} rx={18} fill={step === 2 ? "#a81722" : "#17171a"} stroke={step === 2 ? "#ff5a55" : "rgb(255 255 255 / 0.25)"} strokeWidth={2} className="transition-[fill,stroke] duration-500" />
      <text x={cx} y={cy - 5} textAnchor="middle" fill="#ffffff" className="font-display text-[22px]">{step === 2 ? <>Root <tspan className="font-mono text-[19px] font-normal tracking-normal">{root.slice(0, 4)}…</tspan></> : "The first set?"}</text>
      <text x={cx} y={cy + 20} textAnchor="middle" fill="rgb(255 255 255 / 0.8)" className="text-[16px]">{step === 2 ? `${AGREE} of ${ASKED.length} agree` : step === 1 ? "listening" : `${ASKED.length} are asked`}</text>
    </svg>
  );
}
