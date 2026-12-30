"use client";

import NumberFlow from "@number-flow/react";
import { ArrowRight } from "@phosphor-icons/react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Curtain } from "@/lib/curtain";
import { count, short } from "@/lib/format";
import { usePixels } from "@/lib/use-pixels";

type Drip = { signature: string; slot: number | null; bloodArrivedMs: number; competitorArrivedMs: number; deltaMs: number };

const ROWS = 8;
const COLUMNS = "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 md:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)_minmax(0,0.8fr)_minmax(0,0.8fr)_minmax(0,0.8fr)]";
const clock = (ms: number) => `${(ms / 1000).toFixed(3)} s`;

/** Every transaction of the race: a drip for each, and below them what the clock said. `since` is when the race began. */
export function Drips({ list, most, since, other }: { list: Drip[]; most: number; since: number; other: string }) {
  const router = useRouter();
  const [curtain] = useState(() => new Curtain(most));
  const [over, setOver] = useState<number | null>(null);
  const [all, setAll] = useState(false);
  const canvas = usePixels((width) => (width < 480 ? 2 : 4), 20, (field, seconds) => curtain.paint(field, seconds));
  useEffect(() => {
    curtain.leads = list.map(({ deltaMs }) => deltaMs);
  }, [curtain, list]);

  const best = list.reduce((top, { deltaMs }, i) => (deltaMs > list[top].deltaMs ? i : top), 0);
  const shown = list[over ?? best] ?? list[best];
  const light = (i: number | null) => setOver((curtain.over = i));
  const point = (event: React.PointerEvent<HTMLElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    const size = width < 480 ? 2 : 4;
    light(curtain.at(Math.floor((event.clientX - left) / size), Math.floor(width / size)));
  };

  return (
    <section className="card mt-5 p-5 sm:p-8">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
        <h2 className="font-display text-[28px] leading-[1.13]">Drop by drop</h2>
        <Link href={`/explorer/tx/${shown.signature}`} prefetch={false} className="flex items-center gap-4 font-mono text-[16px] text-white/80 transition-colors hover:text-white">
          {short(shown.signature, 6)} <ArrowRight size={19} weight="bold" />
          <span className="figures min-w-[5.2ch] text-right text-[clamp(1.9rem,3.4vw,2.6rem)] text-white"><NumberFlow value={Math.round(shown.deltaMs)} suffix=" ms" locales="en-US" /></span>
        </Link>
      </div>
      <div aria-hidden onPointerMove={point} onPointerDown={point} onPointerLeave={(event) => event.pointerType === "mouse" && light(null)} onClick={(event) => (event.nativeEvent as PointerEvent).pointerType === "mouse" && over !== null && router.push(`/explorer/tx/${shown.signature}`)} className="relative mt-5 h-[220px] cursor-pointer touch-pan-y sm:h-[260px]">
        <canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" />
      </div>

      <div className={`${COLUMNS} mt-6 h-11 border-b border-white/15 text-[16px] text-white/60`}>
        <span>Transaction</span>
        <span className="max-md:hidden">Block</span>
        <span className="text-right max-md:hidden">Ours</span>
        <span className="truncate text-right max-md:hidden">{other}</span>
        <span className="text-right">Lead</span>
      </div>
      <ul className="divide-y divide-white/10" style={{ minHeight: ROWS * 53 }}>
        {list.map((one, i) => ({ ...one, i })).reverse().slice(0, all ? undefined : ROWS).map(({ signature, slot, bloodArrivedMs, competitorArrivedMs, deltaMs, i }) => (
          <li key={signature}>
            <Link href={`/explorer/tx/${signature}`} prefetch={false} onPointerEnter={() => light(i)} onPointerLeave={() => light(null)} className={`${COLUMNS} h-[52px] text-[17px] tabular-nums transition-colors hover:text-accent`}>
              <span className="truncate font-mono text-[16px]"><span className="lg:hidden">{short(signature, 6)}</span><span className="max-lg:hidden">{short(signature, 14)}</span></span>
              <span className="max-md:hidden">{slot ? count(slot) : ""}</span>
              <span className="text-right max-md:hidden">{clock(bloodArrivedMs - since)}</span>
              <span className="text-right max-md:hidden">{clock(competitorArrivedMs - since)}</span>
              <span className={`text-right font-semibold ${deltaMs < 0 ? "text-white/60" : ""}`}>{count(Math.round(deltaMs))} ms</span>
            </Link>
          </li>
        ))}
      </ul>
      {!all && list.length === most && <button type="button" onClick={() => setAll(true)} className="mt-5 h-[46px] rounded-[11px] border border-white/25 px-[18px] text-[17px] font-semibold transition-colors hover:border-accent">Show {most - ROWS} more</button>}
    </section>
  );
}
