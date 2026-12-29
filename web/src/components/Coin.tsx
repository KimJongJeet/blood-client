"use client";

import NumberFlow, { type Format } from "@number-flow/react";
import { ArrowRight, ArrowUpRight, Check, Copy } from "@phosphor-icons/react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { toClipboard } from "@/lib/clipboard";
import { buyAt, type Coin, useCoin } from "@/lib/coin";
import { short } from "@/lib/format";
import { usePixels } from "@/lib/use-pixels";
import { bloodBag } from "./bank/bag";
import { ButtonLink } from "./Button";
import { Mark } from "./Mark";
import { Way } from "./Way";

// The coin, wherever the site shows it. Nothing here draws anything until the coin is launched.

const WHOLE: Format = { style: "currency", currency: "USD", maximumFractionDigits: 0 };
const BRIEF: Format = { style: "currency", currency: "USD", notation: "compact", maximumSignificantDigits: 3 };
const OPEN = [0.16, 1, 0.3, 1] as const;

const ticker = ({ symbol }: Coin) => `$${symbol.replace(/^\$/, "")}`;

/** In the header. When room is short the figure goes first, then the picture, and a long symbol is cut. */
export function CoinChip() {
  const coin = useCoin();
  if (!coin) return null;
  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.5 }} className="min-w-0">
      <Way
        href={`/screener/${coin.mint}`}
        aria-label={`Trade ${ticker(coin)} on Blood Screener`}
        className="flex h-11 min-w-0 items-center gap-2 whitespace-nowrap rounded-[10px] border border-white/20 bg-panel px-2.5 text-[16px] font-semibold max-[374px]:px-2 xl:px-3 transition-colors hover:border-accent/60 hover:bg-blood/20"
      >
        <Picture src={coin.image} className="size-7 rounded-full max-[410px]:hidden" />
        <span className="truncate">{ticker(coin)}</span>
        {coin.cap > 0 && <span className="tabular-nums text-accent max-md:hidden xl:max-[85rem]:hidden"><NumberFlow value={coin.cap} locales="en-US" format={BRIEF} /></span>}
      </Way>
    </motion.div>
  );
}

/** On the front page, under the first panel. It opens when the coin is launched. */
export function CoinBand() {
  const coin = useCoin();
  const calm = useReducedMotion();
  if (!coin) return null;
  return (
    <motion.section aria-label={coin.name} initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} transition={{ duration: calm ? 0 : 0.8, ease: OPEN }} className="overflow-hidden">
      <div className="card mt-6 overflow-hidden">
        <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-5 gap-y-5 bg-[radial-gradient(120%_160%_at_0%_30%,rgba(122,14,30,0.5),transparent_62%)] p-5 sm:gap-x-9 sm:px-10 sm:py-7 lg:grid-cols-[auto_minmax(0,1fr)_auto_auto] lg:gap-y-0">
          <Bag coin={coin} className="row-span-2 w-[112px] sm:w-[132px]" />
          <h2 className="self-end font-display text-[28px] leading-[1.13] [overflow-wrap:anywhere] sm:text-[34px]">
            {coin.name} <span className="font-semibold text-white/55">{ticker(coin)}</span>
          </h2>
          <div className="self-start lg:col-start-3 lg:min-w-[176px] lg:row-span-2 lg:row-start-1 lg:self-center">
            <p className="text-[16px] font-medium text-white/70">Market cap</p>
            <p className="figures mt-2 text-[34px] sm:text-[40px]">{coin.cap > 0 ? <NumberFlow value={coin.cap} locales="en-US" format={WHOLE} /> : "…"}</p>
            <p className="mt-2 min-h-6 text-[16px] tabular-nums text-white/70">{level(coin)}</p>
          </div>
          <p className="col-span-2 max-w-[52ch] text-[17px] leading-relaxed text-white/70 lg:col-span-1 lg:mt-3 lg:self-start">
            Every creator fee buys the coin back.{" "}
            <Way href="/bank" className="group inline-flex items-center gap-1.5 whitespace-nowrap font-semibold text-accent transition-colors hover:text-white">
              See the blood bank <ArrowRight size={18} weight="bold" className="transition-transform group-hover:translate-x-1" />
            </Way>
          </p>
          <ButtonLink href={`/screener/${coin.mint}`} after={ArrowRight} className="col-span-2 sm:w-fit lg:col-span-1 lg:col-start-4 lg:row-span-2 lg:row-start-1">Trade at 0% fee</ButtonLink>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-4 border-t border-white/10 bg-white/[0.045] px-5 sm:px-10">
          <Address mint={coin.mint} whole className="py-2" />
          <a
            href={buyAt(coin.mint)}
            target="_blank"
            rel="noreferrer"
            aria-label={`${ticker(coin)} on pump.fun`}
            className="inline-flex min-h-11 shrink-0 items-center gap-1 py-2 text-[14px] font-medium text-white/55 transition-colors hover:text-white"
          >
            pump.fun <ArrowUpRight size={14} weight="bold" aria-hidden />
          </a>
        </div>
      </div>
    </motion.section>
  );
}

/** In the footer. */
export function CoinAddress() {
  const coin = useCoin();
  if (!coin) return null;
  return (
    <div className="mt-4">
      <p className="text-[17px] font-semibold">{ticker(coin)}</p>
      <Address mint={coin.mint} />
    </div>
  );
}

function level({ stage, progress }: Coin): string {
  if (stage === "pool") return "The curve is full";
  return progress === null ? "" : `${Math.floor(progress * 100)}% of the curve is full`;
}

/** The coin's address. A click copies it and says so. */
function Address({ mint, whole = false, className = "" }: { mint: string; whole?: boolean; className?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    if (!(await toClipboard(mint))) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2000);
  };

  return (
    <button type="button" onClick={copy} aria-label={`Copy the address ${mint}`} className={`group/copy flex min-h-11 items-center gap-4 text-[16px] text-white/75 transition-colors hover:text-white ${className}`}>
      <span className="font-mono">
        <span className={whole ? "max-sm:hidden" : "hidden"}>{mint}</span>
        <span className={whole ? "sm:hidden" : ""}>{short(mint, 8)}</span>
      </span>
      <span className={`flex items-center gap-1.5 font-semibold ${copied ? "text-accent" : "text-white"}`}>
        {copied ? <Check size={18} weight="bold" /> : <Copy size={18} weight="bold" />}
        <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
      </span>
    </button>
  );
}

/** The coin's picture as soon as it has loaded, our mark before that and when there is none. */
function Picture({ src, className }: { src: string | null; className: string }) {
  const [shown, setShown] = useState<string | null>(null);
  return (
    <span aria-hidden className={`relative block shrink-0 overflow-hidden ${className}`}>
      {shown ? <img referrerPolicy="no-referrer" src={shown} alt="" className="size-full object-cover" /> : <span className="grid size-full place-items-center bg-black"><Mark className="h-[88%]" /></span>}
      {src && src !== shown && <img referrerPolicy="no-referrer" src={src} alt="" onLoad={() => setShown(src)} className="absolute left-0 top-0 size-px opacity-0" />}
    </span>
  );
}

/** A blood bag with the coin's picture for a label. The blood stands as high as the bonding curve is full. */
function Bag({ coin, className = "" }: { coin: Coin; className?: string }) {
  const calm = useReducedMotion();
  const share = coin.stage === "pool" ? 1 : (coin.progress ?? 0);
  const shown = useRef(0);
  const canvas = usePixels((width) => (width < 130 ? 3 : 4), 20, (field, seconds) => {
    shown.current = calm ? share : shown.current + (share - shown.current) * 0.07;
    const w = (field.width - 2) | 1;
    bloodBag(field, { x: (field.width - w) >> 1, y: 2, w, h: field.height - 7 }, 0, { share: shown.current, seconds: calm ? 0 : seconds, bare: true });
  });
  return (
    <div className={`relative aspect-[3/4] ${className}`} role="img" aria-label={level(coin) || "The bonding curve"}>
      <canvas ref={canvas} className="absolute left-0 top-0 [image-rendering:pixelated]" />
      <Picture src={coin.image} className="!absolute left-1/2 top-[50%] aspect-square w-[54%] -translate-x-1/2 -translate-y-1/2 border-4 border-[#fff4ec] bg-[#fff4ec]" />
    </div>
  );
}
