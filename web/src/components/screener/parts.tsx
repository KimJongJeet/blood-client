"use client";

import { Check, Copy } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { DROP } from "@/lib/art";
import { toClipboard } from "@/lib/clipboard";
import { INK } from "@/lib/pixels";
import { Pixels } from "../Pixels";
import { useAge } from "./clock";

/** Forty bars side by side, a pixel wide each, and how tall they get. */
const [WIDE, TALL] = [40, 11];

/** How many transactions named the coin, three seconds to a bar. A bar grows by a pixel each time their number doubles. */
export function Beats({ bars, className }: { bars: string; className: string }) {
  const paths = ["", "", "", ""];
  const all = bars ? bars.split(",").map(Number).slice(-WIDE) : [];
  all.forEach((n, i) => {
    if (!n) return;
    const [x, tall] = [WIDE - all.length + i, Math.min(Math.ceil(Math.log2(n + 1)), TALL - 1)];
    // Dark at the foot, bright on top.
    for (let y = 0; y < tall; y++) paths[y === tall - 1 ? 3 : Math.min(y >> 1, 2)] += `M${x} ${TALL - 2 - y}h1v1h-1z`;
  });
  return (
    <svg viewBox={`0 0 ${WIDE} ${TALL}`} shapeRendering="crispEdges" aria-hidden className={className}>
      <path d={`M0 ${TALL - 1}h${WIDE}v1h-${WIDE}z`} fill={INK[3]} />
      {paths.map((path, i) => path && <path key={i} d={path} fill={INK[[6, 7, 8, 10][i]]} />)}
    </svg>
  );
}

/** Pixels along the curve. */
const ALONG = 20;

/** How far a coin is on its curve: a vein that fills with blood, three CSS pixels to a pixel. */
export function Vein({ share, className = "" }: { share: number; className?: string }) {
  const full = Math.min(Math.max(Math.round((share / 100) * ALONG), share > 0 ? 1 : 0), ALONG);
  return (
    <svg viewBox={`0 0 ${ALONG} 2`} shapeRendering="crispEdges" aria-hidden className={`h-[6px] w-[60px] ${className}`}>
      <path d={`M0 0h${ALONG}v2h-${ALONG}z`} fill={INK[3]} />
      {full > 0 && <path d={`M0 0h${full}v1h-${full}z`} fill={INK[9]} />}
      {full > 0 && <path d={`M0 1h${full}v1h-${full}z`} fill={INK[7]} />}
      {full > 0 && <path d={`M${full - 1} 0h1v2h-1z`} fill={INK[share >= 100 ? 9 : 11]} />}
    </svg>
  );
}

export function Age({ made, className }: { made: number | null; className?: string }) {
  return <span className={made === null ? "text-white/30" : className}>{useAge(made)}</span>;
}

/** The colour of a change. What is written as nothing has none. */
export const tone = (n: number | null) => (n === null ? "text-white/30" : n >= 0.005 ? "text-up" : n <= -0.005 ? "text-down" : "text-white/40");

const [ROSE, FELL] = ["#46c988", "#f0454f"];

/** A figure that lights up for a moment when it changes, in the colour of its direction. */
export function Figure({ n, text, className = "" }: { n: number | null; text: string; className?: string }) {
  const spot = useRef<HTMLSpanElement>(null);
  const last = useRef(n);
  useEffect(() => {
    const before = last.current;
    last.current = n;
    if (before === null || n === null || n === before || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const color = n > before ? ROSE : FELL;
    spot.current?.animate([{ color, offset: 0 }, { color, offset: 0.45 }], { duration: 1100, easing: "ease-out" });
  }, [n]);
  return <span ref={spot} className={n === null ? "text-white/30" : className}>{text}</span>;
}

/** Seconds until a missing picture is asked for again. pump.fun may not have the one of a coin that is seconds old. */
const AGAIN = [2, 4, 8, 16];

/** The coin's picture, and a drop as long as there is none. */
export function Face({ mint, icon, ours, className = "size-9" }: { mint: string; icon: string | null; ours: boolean; className?: string }) {
  const [tries, setTries] = useState(0);
  const [there, setThere] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  // pump.fun has the picture of a new coin long before anybody else.
  const source = ours && !(tries && icon) ? `https://images.pump.fun/coin-image/${mint}?variant=86x86` : icon;
  const again = () => {
    if (ours && tries < AGAIN.length) timer.current = setTimeout(() => setTries(tries + 1), icon ? 0 : AGAIN[tries] * 1000);
  };
  return (
    <span aria-hidden className={`relative grid shrink-0 place-items-center overflow-hidden rounded-[8px] bg-well ${className}`}>
      {!there && <Pixels art={DROP} className="h-2/3 w-1/2" />}
      {source && <img key={`${tries} ${source}`} src={source} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onLoad={() => setThere(true)} onError={again} className={`absolute inset-0 size-full object-cover ${there ? "" : "opacity-0"}`} />}
    </span>
  );
}

/** Copies an address and says so. */
export function CopyMint({ mint, className = "" }: { mint: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    if (!(await toClipboard(mint))) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };
  return (
    <button type="button" onClick={copy} title={copied ? "Copied" : "Copy the address"} aria-label={copied ? "Copied" : `Copy the address ${mint}`} className={`relative z-10 grid place-items-center transition-colors ${copied ? "text-up" : "text-white/45 hover:text-white"} ${className}`}>
      {copied ? <Check size={14} weight="bold" /> : <Copy size={14} weight="bold" />}
    </button>
  );
}
