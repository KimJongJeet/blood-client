"use client";

import { useState } from "react";
import { LOCKED, root } from "@/lib/curve";
import { whole } from "@/lib/docs/pool";
import { count } from "@/lib/format";
import { Vein } from "../../Controls";
import { Figure } from "../../Figure";

/** The most each slider goes to, and how large that is in the picture. */
const [A_MAX, B_MAX] = [1_000, 60_000];
const [WIDE, HIGH] = [292, 212];
const [WIDTH, FLOOR] = [640, 236];

/** The first deposit as a rectangle, and the square of the same area. Its side is the number of shares. */
export function Square() {
  const [a, setA] = useState(900);
  const [b, setB] = useState(24_000);
  const shares = root(BigInt(a) * 10n ** 9n * BigInt(b) * 10n ** 6n);
  const [w, h] = [(a / A_MAX) * WIDE, (b / B_MAX) * HIGH];
  const side = Math.sqrt(w * h);
  const right = 372;
  const body = { fill: "url(#body)", stroke: "#ff7f79", strokeWidth: 2 };
  return (
    <Figure
      label="A rectangle as wide as the SOL and as high as the USDC of a first deposit, and a square of the same area beside it. The side of the square is the number of shares."
      caption={
        <>
          Twice of both tokens gives twice the shares, whatever the price. {whole(LOCKED)} shares are locked for good, so a pool can never be emptied, and nobody can push up the price of a share while there is next to nothing in it.
        </>
      }
    >
      <svg aria-hidden viewBox={`0 0 ${WIDTH} ${FLOOR + 4}`} className="block w-full">
        <defs>
          <linearGradient id="body" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="#b51522" />
            <stop offset="1" stopColor="#5a0911" />
          </linearGradient>
        </defs>
        <path d={`M0 ${FLOOR}H${WIDTH}`} stroke="rgba(255,255,255,0.28)" strokeWidth={1.5} />
        <rect x={1} y={FLOOR - h} width={w} height={h} rx={5} {...body} />
        <rect x={right} y={FLOOR - side} width={side} height={side} rx={5} {...body} />
        <path d={`M${WIDE + 24} ${FLOOR - 58}h30m-30 14h30`} stroke="#fff" strokeWidth={5} strokeLinecap="round" opacity={0.8} />
      </svg>
      <div className="mt-4 grid grid-cols-[58.1%_minmax(0,1fr)] text-[17px] font-semibold">
        <span>
          {count(a)} SOL × {count(b)} USDC
        </span>
        <span>{(Number(shares) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 2 })} shares a side</span>
      </div>
      <div className="mt-5 grid gap-x-8 gap-y-1 border-t border-white/10 pt-4 sm:grid-cols-2">
        <label className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-4 text-[17px]">
          SOL
          <Vein label="SOL in the first deposit" value={a} min={50} max={A_MAX} onChange={setA} text={`${count(a)} SOL`} />
        </label>
        <label className="grid grid-cols-[64px_minmax(0,1fr)] items-center gap-4 text-[17px]">
          USDC
          <Vein label="USDC in the first deposit" value={b} min={2_000} max={B_MAX} onChange={setB} text={`${count(b)} USDC`} />
        </label>
      </div>
      <dl className="mt-4 grid gap-x-6 gap-y-2.5 font-mono text-[15.5px] leading-snug sm:grid-cols-[auto_minmax(0,1fr)]">
        <dt className="text-white/60">√(a · b)</dt>
        <dd className="text-[#ffc9a8] [overflow-wrap:anywhere]">√({count(a)}·10⁹ × {count(b)}·10⁶) = {whole(shares)}</dd>
        <dt className="text-white/60">yours</dt>
        <dd className="text-[#ffc9a8]">{whole(shares)} − {whole(LOCKED)} = {whole(shares - LOCKED)}</dd>
      </dl>
    </Figure>
  );
}
