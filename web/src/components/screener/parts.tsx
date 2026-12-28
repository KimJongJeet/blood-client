"use client";

import { Check, Copy } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { DROP } from "@/lib/art";
import { toClipboard } from "@/lib/clipboard";
import { INK } from "@/lib/pixels";
import { Pixels } from "../Pixels";
import { now, useAge } from "./clock";
import type { Line } from "./lines";
import { TALL, trend, WIDE } from "./trend";

/** Bars of three seconds in two minutes. */
const BARS = 40;

/** How many transactions named the coin, three seconds to a bar. A bar grows by a pixel each time their number doubles. Where
 *  room is short the oldest ones are cut off. */
export function Beats({ bars, className }: { bars: string; className: string }) {
  const paths = ["", "", "", ""];
  const all = bars ? bars.split(",").map(Number).slice(-BARS) : [];
  all.forEach((n, i) => {
    if (!n) return;
    const [x, tall] = [BARS - all.length + i, Math.min(Math.ceil(Math.log2(n + 1)), TALL - 1)];
    // Dark at the foot, bright on top.
    for (let y = 0; y < tall; y++) paths[y === tall - 1 ? 3 : Math.min(y >> 1, 2)] += `M${x} ${TALL - 2 - y}h1v1h-1z`;
  });
  return (
    <svg viewBox={`0 0 ${BARS} ${TALL}`} preserveAspectRatio="xMaxYMax slice" shapeRendering="crispEdges" aria-hidden className={className}>
      <path d={`M0 ${TALL - 1}h${BARS}v1h-${BARS}z`} fill={INK[3]} />
      {paths.map((path, i) => path && <path key={i} d={path} fill={INK[[6, 7, 8, 10][i]]} />)}
    </svg>
  );
}

/** The way of the price over the last day in the colour of its change, and a shade of it down to the foot. */
export function Trend({ line, change, className }: { line: Line; change?: number | null; className: string }) {
  const way = trend(line, now());
  if (!way) return null;
  let [edge, shade] = ["", ""];
  way.rows.forEach((row, x) => {
    // A steep line goes on in its column until it meets the next one.
    const next = way.rows[x + 1] ?? row;
    const [low, high] = [Math.min(row, next + 1), Math.max(row, next - 1)];
    edge += `M${x} ${TALL - 1 - high}h1v${high - low + 1}h-1z`;
    if (low) shade += `M${x} ${TALL - low}h1v${low}h-1z`;
  });
  return (
    <svg viewBox={`0 0 ${WIDE} ${TALL}`} shapeRendering="crispEdges" fill="currentColor" aria-hidden className={`${tone(change ?? way.change)} ${className}`}>
      <path d={shade} opacity="0.22" />
      <path d={edge} />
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
export function Figure({ n, text, className = "" }: { n: number | null; text: React.ReactNode; className?: string }) {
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

/** A figure that changes without a sign: with all of them alight nobody sees the price move. Nothing at all steps back. */
export const Still = ({ n, text, className = "" }: { n: number | null; text: string; className?: string }) => <span className={n === null ? "text-white/30" : n === 0 ? "text-white/40" : className}>{text}</span>;

/** Seconds until pump.fun is asked again for a picture that it did not have: what it says holds for ten of them. */
const AGAIN = [10, 10, 20, 40];
const pictureOf = (mint: string) => `https://images.pump.fun/coin-image/${mint}?variant=86x86`;
/** Where the pictures were found, so that a row that comes back has its own at once. */
const found = new Map<string, string>();

/** Whether pump.fun has the picture of a coin. As long as it does not, it leads on to one that is the same for all of them, and
 *  that way is not followed. A picture that it has comes out of the browser's cache after this. */
async function has(mint: string): Promise<boolean> {
  try {
    const answer = await fetch(pictureOf(mint), { redirect: "manual", referrerPolicy: "no-referrer", priority: "low" });
    if (answer.type === "opaqueredirect") return false;
    await answer.arrayBuffer();
  } catch {
    // Where it cannot be asked, the picture has to show it.
  }
  return true;
}

let eye: IntersectionObserver | undefined;
const awaited = new WeakMap<Element, () => void>();
/** Does something as soon as an element comes near the window. */
function onSight(element: Element, act: () => void) {
  eye ??= new IntersectionObserver((seen) => {
    for (const { isIntersecting, target } of seen) {
      if (!isIntersecting) continue;
      eye!.unobserve(target);
      awaited.get(target)?.();
    }
  }, { rootMargin: "800px 0px" });
  awaited.set(element, act);
  eye.observe(element);
  return () => eye!.unobserve(element);
}

/** The coin's picture, and a drop as long as there is none. */
export function Face({ mint, icon, ours, className = "size-9" }: { mint: string; icon: string | null; ours: boolean; className?: string }) {
  const spot = useRef<HTMLSpanElement>(null);
  // pump.fun has the picture of a new coin before anybody else, but not always at once. Null until it has said so.
  const [early, setEarly] = useState<boolean | null>(null);
  const [got, setGot] = useState(() => found.get(mint) ?? null);
  const [failedIcon, setFailedIcon] = useState<string | null>(null);
  const tries = useRef(0);
  const safeIcon = icon && icon !== failedIcon ? icon : null;
  const source = ours ? (got ?? (early ? pictureOf(mint) : early === false ? safeIcon : null)) : safeIcon;
  const there = got !== null && got === source;
  const asks = ours && !early && got === null;
  useEffect(() => {
    if (!asks) return;
    let gone = false;
    let timer: ReturnType<typeof setTimeout>;
    let leave = () => {};
    const later = () => {
      if (tries.current < AGAIN.length) timer = setTimeout(ask, AGAIN[tries.current++] * 1000);
    };
    const ask = async () => {
      const yes = await has(mint);
      if (gone) return;
      setEarly(yes);
      if (!yes) later();
    };
    if (early === null) leave = onSight(spot.current!, ask);
    // It said yes, and the picture did not come.
    else later();
    return () => {
      gone = true;
      clearTimeout(timer);
      leave();
    };
  }, [asks, mint]);
  const came = () => {
    if (found.size > 3_000) found.clear();
    found.set(mint, source!);
    setGot(source);
  };
  const failed = () => {
    if (there) {
      found.delete(mint);
      setGot(null);
    }
    if (source && source === icon) {
      setFailedIcon(source);
    } else if (source !== safeIcon) {
      setEarly(false);
    }
  };
  return (
    <span ref={spot} aria-hidden className={`relative grid shrink-0 place-items-center overflow-hidden rounded-[8px] bg-well ${className}`}>
      {!there && <Pixels art={DROP} className="h-2/3 w-1/2" />}
      {source && <img key={source} src={source} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onLoad={came} onError={failed} className={`absolute inset-0 size-full object-cover ${there ? "" : "opacity-0"}`} />}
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
