"use client";

import { ArrowUpRight, Rows, X } from "@phosphor-icons/react";
import { useLayoutEffect, useRef, useState } from "react";
import { elsewhere } from "@/lib/block";
import type { Picture } from "@/lib/forensics/judge";
import type { Aim } from "@/lib/forensics/paint";
import { tell } from "@/lib/forensics/words";

/** So many reasons fit into a card. */
const MOST = 4;

/** A small card beside what the pointer is on: why it is there, in words. Once it is pinned it leads to the proof. */
export function Says({ aim, picture, symbol, at, width, height, pinned, onClose, onRow }: { aim: NonNullable<Aim>; picture: Picture; symbol: string; at: { x: number; y: number; r: number } | null; width: number; height: number; pinned: boolean; onClose: () => void; onRow?: (wallet: string) => void }) {
  const card = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ wide: 0, high: 0 });
  const told = tell(aim, picture, symbol);
  useLayoutEffect(() => {
    const node = card.current;
    if (node && (node.offsetWidth !== size.wide || node.offsetHeight !== size.high)) setSize({ wide: node.offsetWidth, high: node.offsetHeight });
  });
  if (!told || !at) return null;
  // Beside it if there is room, or else above or below it.
  const right = at.x + at.r + 12;
  const left = at.x - at.r - 12 - size.wide;
  const beside = right + size.wide <= width - 6 || left >= 6;
  const x = beside ? (right + size.wide <= width - 6 ? right : left) : Math.min(Math.max(at.x - size.wide / 2, 6), width - size.wide - 6);
  const y = beside ? at.y - size.high / 2 : at.y + at.r + 12 + size.high <= height - 6 ? at.y + at.r + 12 : at.y - at.r - 12 - size.high;
  return (
    <div
      ref={card}
      style={{ left: Math.max(x, 6), top: Math.min(Math.max(y, 6), Math.max(height - size.high - 6, 6)), maxWidth: Math.min(width - 12, 288), visibility: size.wide ? "visible" : "hidden" }}
      className={`absolute z-10 w-max rounded-[10px] border border-white/15 bg-[#161618] px-3 py-2.5 text-[13px] leading-[1.4] shadow-[0_10px_30px_rgb(0_0_0/0.55)] ${pinned ? "" : "pointer-events-none"}`}
    >
      <div className="flex min-h-[22px] items-center gap-2">
        {told.group && <Tag group={told.group} />}
        <span className={`font-semibold text-white ${told.address ? "font-mono" : ""}`}>{told.title}</span>
        {told.mark && <span className="text-[12px] font-semibold text-accent">{told.mark}</span>}
        {pinned && (
          <span className="-mr-1.5 ml-auto flex">
            {told.address && onRow && picture.bubbles.some(({ address }) => address === told.address) && (
              <button type="button" onClick={() => onRow(told.address!)} title="Show it among the holders" aria-label="Show it among the holders" className={BUTTON}>
                <Rows size={15} weight="bold" />
              </button>
            )}
            {told.address && (
              <a href={elsewhere("address", told.address)} target="_blank" rel="noreferrer" title="Open the wallet" aria-label="Open the wallet" className={BUTTON}>
                <ArrowUpRight size={15} weight="bold" />
              </a>
            )}
            <button type="button" onClick={onClose} aria-label="Close" className={BUTTON}>
              <X size={15} weight="bold" />
            </button>
          </span>
        )}
      </div>
      {told.figures.length > 0 && (
        <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3">
          {told.figures.map(([name, value]) => (
            <div key={name} className="contents">
              <dt className="text-white/55">{name}</dt>
              <dd className="text-right font-semibold tabular-nums text-white">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      {told.reasons.slice(0, pinned ? 12 : MOST).map(({ says, signature }, i) => (
        <p key={i} className={`text-pretty text-white/80 ${i || told.figures.length ? "mt-1.5 border-t border-white/10 pt-1.5" : "mt-0.5"}`}>
          {says}
          {pinned && signature && (
            <a href={elsewhere("tx", signature)} target="_blank" rel="noreferrer" className="ml-1.5 inline-flex items-center gap-0.5 whitespace-nowrap font-semibold text-accent hover:text-white">
              Transaction
              <ArrowUpRight size={12} weight="bold" aria-hidden />
            </a>
          )}
        </p>
      ))}
      {!pinned && told.reasons.length > MOST && <p className="mt-1.5 text-white/55">and {told.reasons.length - MOST} more</p>}
    </div>
  );
}

const BUTTON = "grid size-[26px] place-items-center rounded-[7px] text-white/60 transition-colors hover:bg-white/10 hover:text-white";

/** The number of a group in its colour, as it stands on the map. */
export const Tag = ({ group, className = "" }: { group: { name: string; colour: string }; className?: string }) => (
  <span style={{ background: group.colour }} className={`grid h-[18px] min-w-[18px] shrink-0 place-items-center px-1 text-[12px] font-bold leading-none text-ink ${className}`}>
    {group.name.replace(/^\D+/, "")}
  </span>
);
