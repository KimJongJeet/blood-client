"use client";

import { useState } from "react";

type Node = { level: number; at: number; x: number; hash: string };

/** The tree that gives a block its name. `levels` begins with the leaves; the last leaf is not a set. */
export function IdTree({ levels, id }: { levels: readonly (readonly string[])[]; id: string }) {
  const [on, setOn] = useState<[level: number, at: number]>([levels.length - 1, 0]);
  const [level, at] = on;
  const name =
    level === 0
      ? at === levels[0].length - 1 ? "The last leaf, which ties in the parent" : `Root of set ${at}`
      : level === levels.length - 1 ? "The block id, before base58" : `Branch ${at + 1} of level ${level}${levels[level - 1].length <= at * 2 + 1 ? ", joined out of one hash twice" : ""}`;
  return (
    <figure aria-label={`A tree over ${levels[0].length} leaves whose root is the block id`} className="card overflow-hidden">
      <div className="p-4 sm:p-6">
        <Tree levels={levels} on={on} onPick={setOn} wide className="max-md:hidden" />
        <Tree levels={levels} on={on} onPick={setOn} className="md:hidden" />
        <p className="mt-5 min-h-[76px] text-[17px] leading-[1.5]">
          <span className="font-semibold">{name}</span>
          <span className="mt-0.5 block font-mono text-[16px] text-[#ffc9a8] [overflow-wrap:anywhere]">{levels[level][at]}</span>
        </p>
      </div>
      <figcaption className="border-t border-white/10 px-4 py-4 text-[16px] leading-relaxed text-white/65 sm:px-6">
        In base58 the id reads <span className="font-mono text-accent [overflow-wrap:anywhere]">{id}</span>
      </figcaption>
    </figure>
  );
}

function Tree({ levels, on, onPick, wide, className }: { levels: readonly (readonly string[])[]; on: readonly [number, number]; onPick: (on: [number, number]) => void; wide?: boolean; className: string }) {
  const [w, h] = wide ? [696, 330] : [343, 300];
  const y = (level: number) => h - 24 - (level * (h - 52)) / (levels.length - 1);
  const rows: Node[][] = [];
  levels.forEach((hashes, level) => {
    rows.push(hashes.map((hash, i) => ({ level, at: i, hash, x: level === 0 ? ((i + 0.5) * w) / hashes.length : (rows[level - 1][2 * i].x + (rows[level - 1][2 * i + 1] ?? rows[level - 1][2 * i]).x) / 2 })));
  });
  /** What the chosen one covers. */
  const under = ({ level, at }: Node) => on[0] >= level && at >> (on[0] - level) === on[1];
  return (
    <svg aria-hidden viewBox={`0 0 ${w} ${h}`} className={`block w-full ${className}`}>
      {rows.slice(1).flatMap((row) =>
        row.flatMap((node) => {
          const [left, right] = [rows[node.level - 1][2 * node.at], rows[node.level - 1][2 * node.at + 1]];
          const line = (child: Node, shift: number) => (
            <path key={`${child.level}-${child.at}-${shift}`} d={`M${child.x + shift} ${y(child.level)}L${node.x + shift} ${y(node.level)}`} stroke={under(child) && on[0] > child.level ? "#d3202b" : "rgb(255 255 255 / 0.25)"} strokeWidth={under(child) && on[0] > child.level ? 4 : 2} className="transition-[stroke] duration-200" />
          );
          return right ? [line(left, 0), line(right, 0)] : [line(left, -5), line(left, 5)];
        }),
      )}
      {rows.flat().map((node) => {
        const chosen = node.level === on[0] && node.at === on[1];
        const [bw, bh] = wide ? (node.level === 0 ? [45, 30] : [90, 34]) : node.level === 0 ? [20, 20] : node.level === levels.length - 1 ? [92, 36] : [30, 26];
        const digits = wide ? (node.level === 0 ? 4 : 8) : node.level === levels.length - 1 ? 8 : 0;
        const last = node.level === 0 && node.at === levels[0].length - 1;
        return (
          <g key={`${node.level}-${node.at}`} className="cursor-pointer" onPointerEnter={(event) => event.pointerType === "mouse" && onPick([node.level, node.at])} onClick={() => onPick([node.level, node.at])}>
            <circle cx={node.x} cy={y(node.level)} r={wide ? 0 : 20} fill="transparent" />
            <rect x={node.x - bw / 2} y={y(node.level) - bh / 2} width={bw} height={bh} rx={wide ? 9 : 8} fill={under(node) ? "#a81722" : last ? "#ffc9a8" : "#1c1c1f"} stroke={chosen ? "#ffffff" : under(node) ? "#ff5a55" : "rgb(255 255 255 / 0.3)"} strokeWidth={chosen ? 2.5 : 1.5} className="transition-[fill,stroke] duration-200" />
            {digits > 0 && <text x={node.x} y={y(node.level) + 5} textAnchor="middle" fill={last && !under(node) ? "#1f0f06" : "#ffffff"} className="font-mono text-[15px]">{node.hash.slice(0, digits)}</text>}
          </g>
        );
      })}
    </svg>
  );
}
