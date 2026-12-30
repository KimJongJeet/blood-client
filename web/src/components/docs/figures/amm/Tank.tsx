"use client";

import { ArrowsOutCardinal } from "@phosphor-icons/react";
import { useRef } from "react";
import { trade } from "@/lib/curve";
import { brief, nice, percent, type PoolSide, toNumber } from "@/lib/token";
import { Blood } from "@/components/Glass";

// A pool as a body of blood: as wide as it has of the first token, as high as it has of the second one. A swap changes
// its shape and never its area, so its corner runs along the curve x · y = k.

/** Where the corner stands when nobody swaps, as parts of the picture's width and height. */
const X = 0.4;
const Y = 0.42;
/** How far a swap can be tried: down to this part of the first token, up to this many times of it. */
const LEAST = 0.48;
const MOST = 2.2;

const CURVE = Array.from({ length: 81 }, (_, i) => {
  const at = 0.43 * (2.5 / 0.43) ** (i / 80);
  return `${i ? "L" : "M"}${(at * X * 1000).toFixed(1)} ${(1000 - (Y / at) * 1000).toFixed(1)}`;
}).join("");

type Side = Pick<PoolSide, "symbol" | "decimals" | "has">;

/** `at` is how much of the first token is in it, 1 being what is there now. */
export function Tank({ a, b, fee, at, onAt }: { a: Side; b: Side; fee: number; at: number; onAt: (at: number) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const calm = at === 1;
  const point = (event: React.PointerEvent) => {
    const { left, width } = box.current!.getBoundingClientRect();
    onAt(Math.min(Math.max((event.clientX - left) / width / X, LEAST), MOST));
  };
  const [hasA, hasB] = [toNumber(a.has, a.decimals), toNumber(b.has, b.decimals)];
  const move = "transition-[width,height,left,bottom] ease-out";
  const pace = { transitionDuration: calm ? "600ms" : "60ms" };

  return (
    <div>
      <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-3">
        <Measure upright share={Y / at} pace={pace}>{brief(hasB / at)} {b.symbol}</Measure>
        <div ref={box} onPointerMove={point} onPointerDown={point} onPointerLeave={() => onAt(1)} className="relative h-[clamp(250px,34vw,400px)] cursor-ew-resize touch-pan-y overflow-hidden rounded-[14px] border border-white/12 bg-[linear-gradient(rgba(255,255,255,0.05)_1px,transparent_1px),linear-gradient(90deg,rgba(255,255,255,0.05)_1px,transparent_1px)] bg-[size:40px_40px]">
          <span aria-hidden className={`absolute bottom-0 left-0 block overflow-hidden ${move}`} style={{ width: `${X * at * 100}%`, height: `calc(${(Y / at) * 100}% + 9px)`, ...pace }}><Blood share={1} rest={3} /></span>
          <svg viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden className="absolute inset-0 size-full">
            <path d={CURVE} fill="none" stroke="rgba(255,255,255,0.55)" strokeWidth="2" strokeDasharray="6 6" vectorEffect="non-scaling-stroke" />
          </svg>
          <span aria-hidden className={`absolute grid size-9 -translate-x-1/2 translate-y-1/2 place-items-center rounded-full border-[3px] border-[#0b0b0c] bg-white text-[#8f0f1a] ${move}`} style={{ left: `${X * at * 100}%`, bottom: `${(Y / at) * 100}%`, ...pace }}>
            <ArrowsOutCardinal size={19} weight="bold" />
          </span>
          <p className="pointer-events-none absolute right-4 top-3.5 font-mono text-[17px] text-white/85">x · y = k</p>
        </div>
        <span />
        <Measure share={X * at} pace={pace}>{brief(hasA * at)} {a.symbol}</Measure>
      </div>
      <label className="mt-5 grid gap-3 sm:grid-cols-[auto_minmax(0,1fr)] sm:items-center sm:gap-6">
        <span className="text-[17px] font-semibold">Try a swap</span>
        <input type="range" min={LEAST} max={MOST} step={0.01} value={at} onChange={(event) => onAt(Number(event.target.value))} aria-valuetext={says(a, b, fee, at)} className="slide" />
      </label>
      <p className="mt-2 min-h-[54px] text-[17px] leading-relaxed text-white/75 sm:min-h-[27px]">{says(a, b, fee, at)}</p>
    </div>
  );
}

/** What the swap costs that moves the corner there. */
function says(a: Side, b: Side, fee: number, at: number): string {
  if (Math.abs(at - 1) < 0.005) return "Move the corner: the blood changes its shape, never its area.";
  const [from, to, times] = at > 1 ? [a, b, at] : [b, a, 1 / at];
  const amount = BigInt(Math.round(Number(from.has) * (times - 1)));
  const done = trade(amount, BigInt(from.has), BigInt(to.has), fee);
  if (!done) return "";
  // Dearer or cheaper: what one token of the kind that is bought costs now, against before.
  const dearer = ((Number(from.has) + Number(amount)) / (Number(to.has) - Number(done.out))) / (Number(from.has) / Number(to.has)) - 1;
  return `Pay ${nice(toNumber(amount, from.decimals))} ${from.symbol}, get ${nice(toNumber(done.out, to.decimals))} ${to.symbol}. ${to.symbol} is ${percent(dearer)} dearer after that.`;
}

/** A length with its amount on it, as on a drawing. */
function Measure({ share, upright = false, pace, children }: { share: number; upright?: boolean; pace: React.CSSProperties; children: React.ReactNode }) {
  const text = "absolute whitespace-nowrap text-[15px] font-semibold tabular-nums sm:text-[16px]";
  if (upright) {
    return (
      <span className="relative w-7">
        <span className="absolute bottom-0 left-1/2 w-px bg-white/45 transition-[height] ease-out before:absolute before:-left-1.5 before:top-0 before:h-px before:w-3.5 before:bg-white/60 after:absolute after:-left-1.5 after:bottom-0 after:h-px after:w-3.5 after:bg-white/60" style={{ height: `${share * 100}%`, ...pace }}>
          <span className={`${text} left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 -rotate-90 bg-panel px-2`}>{children}</span>
        </span>
      </span>
    );
  }
  return (
    <span className="relative h-7">
      <span className="absolute left-0 top-1/2 h-px bg-white/45 transition-[width] ease-out before:absolute before:-top-1.5 before:left-0 before:h-3.5 before:w-px before:bg-white/60 after:absolute after:-top-1.5 after:right-0 after:h-3.5 after:w-px after:bg-white/60" style={{ width: `${share * 100}%`, ...pace }}>
        <span className={`${text} left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 bg-panel px-2`}>{children}</span>
      </span>
    </span>
  );
}
