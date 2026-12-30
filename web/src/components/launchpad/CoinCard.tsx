"use client";

import Link from "next/link";
import { memo, useState } from "react";
import { DROP } from "@/lib/art";
import { BURN_SIGN, HOLDERS_SIGN, PAD } from "@/lib/art-launchpad";
import { plain } from "@/lib/format";
import type { PadCoin } from "@/lib/launchpad-read";
import { dollars, percent } from "@/lib/money";
import { usePixels } from "@/lib/use-pixels";
import { Vat } from "@/lib/vat";
import { Face, Picture } from "../Picture";
import { Pixels } from "../Pixels";

/** Corners in two steps, three CSS pixels each. */
const [NEAR, FAR] = ["calc(100% - 3px)", "calc(100% - 6px)"];
const CUT = { clipPath: `polygon(0 6px, 3px 6px, 3px 3px, 6px 3px, 6px 0, ${FAR} 0, ${FAR} 3px, ${NEAR} 3px, ${NEAR} 6px, 100% 6px, 100% ${FAR}, ${NEAR} ${FAR}, ${NEAR} ${NEAR}, ${FAR} ${NEAR}, ${FAR} 100%, 6px 100%, 6px ${NEAR}, 3px ${NEAR}, 3px ${FAR}, 0 ${FAR})` };

/** What a vessel is made of, so that an empty place is exactly as large: the picture and two lines. */
const VESSEL = "relative isolate flex flex-col p-2.5 sm:p-3";
const LINE = "flex items-baseline justify-between gap-1.5 whitespace-nowrap px-0.5 sm:gap-2.5";
const FIRST = `${LINE} mt-2.5 h-[25px] text-[16px] leading-[25px] sm:text-[21px]`;
const SECOND = `${LINE} mt-0.5 h-[22px] text-[15px] leading-[22px] sm:text-[16px]`;

/** Stands where a coin has no picture: the drop of every coin without one, in the darkest inks. */
const DROPLET = <Pixels art={DROP.replace(/[789a]/g, (ink) => ({ 7: "2", 8: "3", 9: "4", a: "5" })[ink]!)} className="absolute inset-0 m-auto h-[38%]" />;

/** What the coin trades against, in the corner of its picture, and a sign if its fees do not go to whoever made it. */
const SIGN = { creator: null, holders: [HOLDERS_SIGN, "Its fees go to the holders"], burn: [BURN_SIGN, "Its fees buy and burn a coin"] } as const;
const Corner = ({ pair, fees }: Pick<PadCoin, "pair" | "fees">) => {
  const sign = SIGN[fees];
  return (
    <span style={{ clipPath: "polygon(6px 0, 100% 0, 100% 100%, 0 100%, 0 6px, 3px 6px, 3px 3px, 6px 3px)" }} className="absolute bottom-0 right-0 flex items-center gap-1.5 bg-[#12050a] p-1.5 pl-2 pt-2">
      {sign && <span role="img" aria-label={sign[1]} title={sign[1]}><Pixels art={sign[0]} className="size-[18px] sm:size-[27px]" /></span>}
      <Face mint={pair} className="size-[22px] rounded-full sm:size-7" />
    </span>
  );
};

function Blood({ share, near }: { share: number; near: boolean }) {
  const [vat] = useState(() => new Vat());
  const canvas = usePixels((width) => (width < 190 ? 2 : 3), 14, (field, seconds) => vat.paint(field, seconds, share, near));
  return <canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" />;
}

/** A coin as a vessel: the blood in it stands as high as its curve is full, and a full one glows and runs over. */
export const CoinCard = memo(function CoinCard({ coin: { mint, pair, fees, name, symbol, cap, change, curve, bonded } }: { coin: PadCoin }) {
  const [near, setNear] = useState(false);
  return (
    <Link
      href={`/screener/${mint}`}
      prefetch={false}
      onPointerEnter={() => setNear(true)}
      onPointerLeave={() => setNear(false)}
      onFocus={() => setNear(true)}
      onBlur={() => setNear(false)}
      className={`pixel-box group ${VESSEL} ${bonded ? "[--edge:#df2f34]" : ""}`}
    >
      {bonded && <span aria-hidden className="absolute inset-0 -z-20 shadow-[0_0_42px_4px_rgba(223,47,52,0.42)]" />}
      <span aria-hidden className="absolute inset-0 -z-10 overflow-hidden"><Blood share={curve / 100} near={near} /></span>
      <span aria-hidden className="absolute inset-x-1.5 top-full h-[15px] overflow-hidden">
        <span className={`runs block transition-transform duration-500 ease-out group-hover:-translate-y-[3px] group-focus-visible:-translate-y-[3px] ${bonded ? "-translate-y-[9px]" : "-translate-y-full"}`} />
      </span>
      <span style={CUT} className="relative block bg-[#12050a] p-[3px]">
        <span style={CUT} className="block"><Picture mint={mint} className="aspect-square w-full bg-[#080405]">{DROPLET}</Picture></span>
        <Corner pair={pair} fees={fees} />
      </span>
      <span className={FIRST}>
        <span className="min-w-0 truncate font-display">${plain(symbol.replace(/^\$/, ""), 16)}</span>
        <span className="figures">{dollars(cap)}</span>
      </span>
      <span className={SECOND}>
        <span className="min-w-0 truncate text-white/80">{plain(name, 40)}</span>
        {change !== null && <span className={`figures ${change < 0 ? "text-[#ffa49f]" : "text-[#6fe3a8]"}`}>{percent(change)}</span>}
      </span>
    </Link>
  );
});

/** The launch pad of the next coin, as large as a vessel, with its corners marked on the ground. */
const CORNERS = ["left-0 top-0 border-l-[3px] border-t-[3px]", "right-0 top-0 border-r-[3px] border-t-[3px]", "bottom-0 left-0 border-b-[3px] border-l-[3px]", "bottom-0 right-0 border-b-[3px] border-r-[3px]"];
export const Empty = ({ className = "" }: { className?: string }) => (
  <li aria-hidden className={`${VESSEL} ${className}`}>
    <span className="block aspect-square w-full" />
    <span className={FIRST} />
    <span className={SECOND} />
    {CORNERS.map((corner) => <span key={corner} className={`absolute size-6 border-[#5a0f1c] ${corner}`} />)}
    <Pixels art={PAD} className="absolute inset-0 m-auto w-[84px] sm:w-[126px]" />
  </li>
);
