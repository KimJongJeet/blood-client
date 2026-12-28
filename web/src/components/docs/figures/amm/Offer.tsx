"use client";

import { useState } from "react";
import { stake } from "@/lib/curve";
import { BOOKS, SOL, USDC, whole } from "@/lib/docs/pool";
import { count } from "@/lib/format";
import { nice, percent, toNumber } from "@/lib/token";
import { Vein } from "../../Controls";
import { Figure } from "../../Figure";

/** The longest bar stands for this part of the pool. */
const SCALE = 0.102;

/** What somebody offers for a later deposit, both tokens measured as parts of what the pool has. The shorter one decides. */
export function Offer() {
  const [a, setA] = useState(20);
  const [b, setB] = useState(900);
  const done = stake(BigInt(a) * 10n ** 9n, BigInt(b) * 10n ** 6n, BOOKS)!;
  const rows = [
    { name: "SOL", offered: a, taken: toNumber(done.a, SOL.decimals), has: toNumber(BOOKS.a.has, SOL.decimals), set: setA, min: 1, max: 50 },
    { name: "USDC", offered: b, taken: toNumber(done.b, USDC.decimals), has: toNumber(BOOKS.b.has, USDC.decimals), set: setB, min: 60, max: 2_900 },
  ];
  const part = rows[0].taken / rows[0].has;
  const decides = rows.reduce((x, y) => (x.offered / x.has < y.offered / y.has ? x : y)).name;
  return (
    <Figure
      label="Two bars show what is offered of each token as a part of what the pool has. Both are cut at the shorter one."
      caption="Both amounts are the most you are ready to give. The program works out the shares they allow, then takes only what those shares cost. The rest never leaves your wallet."
    >
      <div className="relative grid gap-6">
        {rows.map(({ name, offered, taken, has, set, min, max }) => (
          <div key={name}>
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4 text-[17px]">
              <span className="font-semibold">
                {count(offered)} {name} offered
              </span>
              <span className="text-white/70">{percent(offered / has)} of the pool&apos;s</span>
            </div>
            <div className="relative h-12">
              <span className="absolute inset-y-0 left-0 rounded-[9px] border-2 border-dashed border-white/35 bg-white/[0.04]" style={{ width: `${(offered / has / SCALE) * 100}%` }} />
              <span className="absolute inset-y-0 left-0 rounded-[9px] bg-blood" style={{ width: `${(part / SCALE) * 100}%` }} />
              <span className="absolute inset-y-0 left-3 flex items-center whitespace-nowrap text-[16px] font-semibold">{nice(taken)} taken</span>
            </div>
            <Vein label={`${name} offered`} value={offered} min={min} max={max} onChange={set} text={`${count(offered)} ${name}`} />
          </div>
        ))}
      </div>
      <p className="mt-3 border-t border-white/10 pt-4 text-[17px] leading-relaxed text-white/80">
        {decides} decides: {percent(part)} of the pool, so {whole(done.shares)} new shares on top of {whole(BOOKS.shares)}.
      </p>
    </Figure>
  );
}
