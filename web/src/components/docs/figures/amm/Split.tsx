"use client";

import { useState } from "react";
import { trade } from "@/lib/curve";
import { amount, FEE, SOL, USDC } from "@/lib/docs/pool";
import { type Tone, TONES } from "@/lib/docs/tone";
import { percent } from "@/lib/token";
import { Vein } from "../../Controls";
import { Figure } from "../../Figure";

/** Fees to choose from, in hundredths of a percent. A pool can take any whole number from 1 to 1,000. */
const FEES = [1, 5, 10, 25, 30, 50, 100, 200, 300, 500, 1_000];
const PAID = 10_000_000_000n;

/** Ten SOL paid into the pool, and their fee under the glass. */
export function Split() {
  const [at, setAt] = useState(FEES.indexOf(FEE));
  const fee = FEES[at];
  const done = trade(PAID, BigInt(SOL.has), BigInt(USDC.has), fee)!;
  const house = done.fee / 4n;
  const slice = `max(${fee / 100}%, 5px)`;
  const parts: [name: string, tone: Tone, value: bigint, share: string][] = [
    ["Moves along the curve", "seal", PAID - done.fee, percent(1 - fee / 10_000)],
    ["Stays with the shares", "key", done.fee - house, percent((fee / 10_000) * 0.75)],
    ["Goes to the house", "time", house, percent((fee / 10_000) * 0.25)],
  ];
  return (
    <Figure
      label="Ten SOL are paid. The fee is cut off first, a quarter of it goes to the house and the rest stays in the pool."
      caption="The part that stays makes every share worth a little more. Nobody has to claim it: whoever takes out liquidity takes it along."
    >
      <p className="mb-2.5 flex flex-wrap items-baseline justify-between gap-x-4 text-[17px]">
        <span className="font-semibold">10 SOL are paid</span>
        <span className="text-white/70">Fee {percent(fee / 10_000)}</span>
      </p>
      <div className="flex h-16 gap-0.5">
        <span className="rounded-l-[11px]" style={{ flex: "1 1 0px", background: TONES.seal.fill }} />
        <span className="shrink-0 overflow-hidden rounded-r-[5px] transition-[width] duration-300" style={{ width: slice, background: `linear-gradient(to right, ${TONES.key.fill} 75%, ${TONES.time.fill} 75%)` }} />
      </div>
      <div aria-hidden className="relative h-14">
        <span className="absolute inset-0 bg-white/[0.07] transition-[clip-path] duration-300" style={{ clipPath: `polygon(calc(100% - ${slice}) 0, 100% 0, 100% 100%, 0 100%)` }} />
      </div>
      <div className="flex h-16 gap-0.5">
        <span className="grid place-items-center rounded-l-[11px] font-display text-[24px]" style={{ flex: "3 1 0px", background: TONES.key.fill, color: TONES.key.ink }}>
          3/4
        </span>
        <span className="grid place-items-center rounded-r-[11px] font-display text-[24px]" style={{ flex: "1 1 0px", background: TONES.time.fill, color: TONES.time.ink }}>
          1/4
        </span>
      </div>
      <Vein label="Fee of the pool" value={at} max={FEES.length - 1} onChange={setAt} text={percent(fee / 10_000)} />
      <dl className="mt-2 grid gap-3 border-t border-white/10 pt-4">
        {parts.map(([name, tone, value, share]) => (
          <div key={name} className="flex flex-wrap items-baseline gap-x-3 text-[17px]">
            <span className="size-3.5 shrink-0 rounded-[4px]" style={{ background: TONES[tone].fill }} />
            <dt className="text-white/80">{name}</dt>
            <dd className="ml-auto font-semibold tabular-nums">{amount(value, SOL.decimals)} SOL</dd>
            <dd className="w-[76px] text-right tabular-nums text-white/60 max-sm:hidden">{share}</dd>
          </div>
        ))}
        <div className="flex flex-wrap items-baseline gap-x-3 border-t border-white/10 pt-3 text-[17px]">
          <dt className="text-white/80">Comes out on the other side</dt>
          <dd className="ml-auto font-semibold tabular-nums">{amount(done.out, USDC.decimals)} USDC</dd>
        </div>
      </dl>
    </Figure>
  );
}
