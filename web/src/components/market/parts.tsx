"use client";

import { ArrowUpRight, Check, Copy } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { DROP } from "@/lib/art";
import { elsewhere } from "@/lib/block";
import { toClipboard } from "@/lib/clipboard";
import { count, short } from "@/lib/format";
import { amount, percent, price } from "@/lib/money";
import { Pixels } from "../Pixels";

// Small things that several parts of a coin's page are made of.

/** Only links that lead to a web page. They come from strangers. */
export const safe = (url: string | null | undefined) => (url && /^https?:\/\/[^\s"'<>]+$/i.test(url) ? url : null);

/** A number of things: every digit as long as there is room for them. */
export const many = (n: number | null | undefined) => (n == null ? "-" : n < 100_000 ? count(n) : amount(n));

/** A change in percent: green for a rise, red for a fall. */
export function Change({ of, className = "" }: { of: number | null | undefined; className?: string }) {
  const flat = of != null && Math.abs(of) < 0.005;
  return <span className={`tabular-nums ${of == null ? "text-white/40" : flat ? "text-white/70" : of > 0 ? "text-up" : "text-down"} ${className}`}>{flat ? "0%" : percent(of)}</span>;
}

/** What is not known yet is a dash that nobody has to look at. */
export const Quiet = ({ children }: { children: string }) => (children === "-" ? <span className="text-white/35">-</span> : children);

const SMALL = "₀₁₂₃₄₅₆₇₈₉";

/** A price. The number of its zeros is set as a small digit that can be read, which the ones in the font are too tiny for. */
export function Price({ of, sign = "$" }: { of: number | null | undefined; sign?: string }) {
  const [, before, zeros, after] = /^([^₀-₉]*)([₀-₉]*)(.*)$/.exec(price(of, sign)) ?? [];
  if (!zeros) return <Quiet>{before ?? "-"}</Quiet>;
  return <>{before}<span className="relative top-[0.22em] mx-[0.06em] text-[0.72em] leading-none text-white/75">{[...zeros].map((digit) => SMALL.indexOf(digit)).join("")}</span>{after}</>;
}

/** A figure that lights up for a moment when it changes, in the colour of its change. */
export function Tick({ value, className, children }: { value: number | null | undefined; className?: string; children: React.ReactNode }) {
  const here = useRef<HTMLSpanElement>(null);
  const before = useRef(value);
  useEffect(() => {
    const old = before.current;
    before.current = value;
    if (old == null || value == null || old === value || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    here.current?.animate([{ color: value > old ? "#46c988" : "#f0454f" }, {}], { duration: 1200, easing: "ease-in" });
  }, [value]);
  return <span ref={here} className={className}>{children}</span>;
}

/** The time, second by second. */
export function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** Copies a text, and is true for a moment after that has worked. */
export function useCopy(text: string): [copied: boolean, copy: () => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    if (!(await toClipboard(text))) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };
  return [copied, () => void copy()];
}

/** The coin's picture: the first that loads, and a drop as long as there is none. */
export function Face({ sources, className }: { sources: (string | null | undefined)[]; className: string }) {
  const [broken, setBroken] = useState<string[]>([]);
  const [there, setThere] = useState<string | null>(null);
  const url = sources.find(
    (one): one is string =>
      !!one && (one.startsWith("/api/coin-image/") || one.startsWith("https://")) && !broken.includes(one),
  );
  return (
    <span aria-hidden className={`relative grid shrink-0 place-items-center overflow-hidden bg-well ${className}`}>
      {(!url || there !== url) && <Pixels art={DROP} className="h-[62%]" />}
      {url && <img key={url} src={url} alt="" referrerPolicy="no-referrer" onLoad={() => setThere(url)} onError={() => setBroken((had) => [...had, url])} className={`absolute inset-0 size-full object-cover ${there === url ? "" : "opacity-0"}`} />}
    </span>
  );
}

const TOOL = "grid size-[34px] shrink-0 place-items-center rounded-[9px] text-white/60 transition-colors hover:bg-white/10 hover:text-white";

/** An address in a line with its name: to copy, and to look up elsewhere. */
export function AddressRow({ name, address }: { name: string; address: string | null }) {
  const [copied, copy] = useCopy(address ?? "");
  return (
    <div className="flex h-[38px] items-center gap-1 text-[15px]">
      <dt className="mr-auto text-white/60">{name}</dt>
      <dd className="flex items-center">
        {address ? (
          <>
            <button type="button" onClick={copy} aria-label={copied ? "Copied" : `Copy the address of the ${name.toLowerCase()}, ${address}`} className={`flex h-[34px] items-center gap-2 rounded-[9px] px-2 transition-colors hover:bg-white/10 ${copied ? "text-accent" : "text-white/85 hover:text-white"}`}>
              <span className="font-mono text-[14px]">{short(address, 4)}</span>
              {copied ? <Check size={16} weight="bold" /> : <Copy size={16} weight="bold" />}
            </button>
            <Look at={address} />
          </>
        ) : (
          <span className="pr-3 text-white/40">-</span>
        )}
      </dd>
    </div>
  );
}

/** The way to Blood Explorer. */
export function Look({ at, kind = "address" }: { at: string; kind?: "address" | "tx" }) {
  return (
    <a
      href={elsewhere(kind, at)}
      target="_blank"
      rel="noreferrer nofollow"
      title={kind === "tx" ? "Open transaction in Blood Explorer" : "Open in Blood Explorer"}
      aria-label={kind === "tx" ? "Open transaction in Blood Explorer" : `Open ${at} in Blood Explorer`}
      className={TOOL}
    >
      <ArrowUpRight size={16} weight="bold" />
    </a>
  );
}

/** What some wallets are known for. */
const MARKS: Record<string, [name: string, says: string]> = {
  sniper: ["Sniper", "Bought in the first moment"],
  insider: ["Insider", "Is linked to the creator"],
  influencer: ["Influencer", "Belongs to somebody whom many follow"],
  topPnl: ["Top trader", "Has made the most with this coin"],
};
export function Marks({ of, className = "" }: { of: string[] | undefined; className?: string }) {
  return of?.map((mark) => MARKS[mark] && <span key={mark} title={MARKS[mark][1]} className={`shrink-0 whitespace-nowrap font-mono text-[12px] font-semibold tracking-tight text-white/55 ${className}`}>{MARKS[mark][0]}</span>);
}

/** A wallet by its name or its address. A click shows what it has traded. */
export function Wallet({ address, name, who, creator, onPick }: { address: string; name: string | null; who?: string | null; creator: boolean; onPick: (address: string) => void }) {
  return (
    <>
      <button type="button" onClick={() => onPick(address)} aria-label={`Show trades by ${name ?? address}`} className={`h-[34px] min-w-0 truncate rounded-[8px] text-left transition-colors hover:text-white hover:underline focus-visible:-outline-offset-2 ${name ? "font-semibold" : "font-mono text-[14px] text-white/85"}`}>
        {name ?? short(address, 4)}
      </button>
      {creator && <CreatorMark />}
      {who && <span className="min-w-0 truncate text-[14px] text-white/60 max-md:hidden">{who}</span>}
    </>
  );
}

/** Marks what the wallet that made the coin does (bare crimson monospace, zero pill chrome). */
export const CreatorMark = () => <span className="font-mono text-[12.5px] font-semibold tracking-tight text-accent">Creator</span>;
