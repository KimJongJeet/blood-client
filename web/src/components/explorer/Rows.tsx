"use client";

import { Check, Copy } from "@phosphor-icons/react";
import { motion } from "motion/react";
import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { TerminalOriginMark } from "@/components/icons/TerminalIcons";
import { Face } from "@/components/Picture";
import { Pixels } from "@/components/Pixels";
import { DROP } from "@/lib/art";
import { toClipboard } from "@/lib/clipboard";
import type { ExplorerTxSummary } from "@/lib/explorer-read";
import { coinName, did, sol } from "@/lib/explorer-words";
import { count, short } from "@/lib/format";
import { age, dollars } from "@/lib/money";

// What the pages of the explorer have in common: one list, one kind of row, and one table of what proves that it is real.

/** How a time is written where it has to be exact. */
export const TIME: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false };

type Done = Pick<ExplorerTxSummary, "kind" | "status">;
export const tint = ({ kind, status }: Done) => (status === "failed" || kind === "sell" ? "text-down" : kind === "buy" ? "text-up" : kind === "create" ? "text-[#ffd0a8]" : "text-white/75");

type Answer<T> = { data: T | null; gone: string | null; skipped: boolean };
const NONE = { data: null, skipped: false };

/** Asks one of our own routes, and asks again while it has a bad moment. `gone` is what it says when it has nothing. */
export function useRead<T>(path: string): Answer<T> {
  const [answer, setAnswer] = useState<Answer<T>>({ ...NONE, gone: null });
  useEffect(() => {
    const stop = new AbortController();
    let later: ReturnType<typeof setTimeout>;
    const ask = async (turn: number) => {
      const response = await fetch(path, { cache: "no-store", signal: stop.signal }).catch(() => null);
      const body = await response?.json().catch(() => null);
      if (stop.signal.aborted) return;
      if (response?.ok && body) return setAnswer({ data: body as T, gone: null, skipped: false });
      if (response?.status === 404 || response?.status === 400) return setAnswer({ data: null, gone: body?.error ?? "There is nothing here.", skipped: body?.skipped === true });
      if (turn > 1) setAnswer({ ...NONE, gone: "There is no answer right now." });
      if (turn < 8) later = setTimeout(() => void ask(turn + 1), turn < 2 ? 1_500 : 6_000);
    };
    void ask(0);
    return () => {
      stop.abort();
      clearTimeout(later);
    };
  }, [path]);
  return answer;
}

/** A row that comes in softly, one after the other. */
export const Row = ({ at, children }: { at: number; children: ReactNode }) => (
  <motion.li initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.35, delay: Math.min(at, 12) * 0.04 }}>{children}</motion.li>
);

/** Opens the rest of a list. Without `left` nobody knows how long it is. */
export const More = ({ left, open, busy = false, className = "" }: { left?: number; open: () => void; busy?: boolean; className?: string }) => (
  <button type="button" onClick={open} disabled={busy} className={`h-10 rounded-[10px] border border-white/20 px-4 text-[15px] font-semibold transition-colors hover:border-accent disabled:opacity-50 ${className}`}>Show {left === undefined ? "" : `${count(left)} `}more</button>
);

export type Column<T> = [name: string, look: string, cell: (one: T) => ReactNode];

/** Thin rows, each of them a link as a whole, and above them what stands where. A column says itself on which screens it has room. */
export function Table<T>({ columns, rows, to, id }: { columns: Column<T>[]; rows: T[]; to: (one: T) => string; id: (one: T, at: number) => string }) {
  return (
    <>
      <div className="flex h-10 items-center gap-4 border-b border-white/[0.08] text-[14px] text-white/50 max-sm:hidden">{columns.map(([name, look]) => <span key={name} className={`${look} font-sans! font-normal! text-white/50!`}>{name}</span>)}</div>
      <ul className="divide-y divide-white/[0.08]">
        {rows.map((one, i) => (
          <Row key={id(one, i)} at={i}>
            <Link href={to(one)} prefetch={false} className="flex h-[54px] items-center gap-4 text-[15px] tabular-nums transition-colors hover:text-accent sm:h-[44px]">{columns.map(([name, look, cell]) => <span key={name} className={look}>{cell(one)}</span>)}</Link>
          </Row>
        ))}
      </ul>
    </>
  );
}

/** What is known of it in numbers, side by side in one thin line, each with what it is worth or made of. */
export function Strip({ items, className = "mt-4" }: { items: [value: ReactNode, label: string, more?: ReactNode][]; className?: string }) {
  return (
    <dl className={`card grid grid-cols-2 gap-px overflow-hidden bg-white/10 sm:grid-cols-3 lg:auto-cols-fr lg:grid-flow-col lg:grid-cols-none ${className}`}>
      {items.map(([value, label, more], i) => (
        <div key={label} className={`bg-panel px-5 py-3 ${items.length % 2 && i === items.length - 1 ? "max-sm:col-span-2" : ""}`}>
          <dt className="truncate text-[14px] text-white/55">{label}</dt>
          <dd className="flex min-h-[26px] items-baseline gap-2"><span className="figures text-[19px]">{value}</span>{more && <span className="truncate text-[14px] tabular-nums text-white/55">{more}</span>}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The first of a list as long as nobody wants all of it, and how many are `left`. For one or two more nobody has to ask. */
export function useFirst<T>(all: T[], many = 8): { shown: T[]; left: number; open: () => void } {
  const [open, setOpen] = useState(false);
  const shown = open || all.length <= many + 2 ? all : all.slice(0, many);
  return { shown, left: all.length - shown.length, open: () => setOpen(true) };
}

/** The one list of a page. It is as high as `rows` rows from the start, so that nothing below it moves, and `more` opens the rest. */
export function List({ title, rows, high = 46, children, empty, more, after }: { title: string; rows: number; high?: number; children?: ReactNode; empty?: string | false | null; more?: { left: number; open: () => void }; after?: ReactNode }) {
  return (
    <section className="card px-5 pb-1.5 pt-4">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <h2 className="font-display text-[20px] leading-[1.13]">{title}</h2>
        {after}
      </div>
      <ul className="mt-2 divide-y divide-white/[0.08]" style={{ minHeight: rows * high }}>
        {children}
        {empty && <li className="py-4 text-[15px] text-white/60">{empty}</li>}
      </ul>
      {more && more.left > 0 && <More {...more} className="my-2.5" />}
    </section>
  );
}

const LINE = "flex h-[54px] items-center gap-4 text-[15px] transition-colors hover:text-accent sm:h-[45px]";

/** One transaction: what it was, who made it, how much it moved, and when. */
export function TxRow({ tx, at, now, who = true }: { tx: ExplorerTxSummary; at: number; now?: number; who?: boolean }) {
  const name = coinName(tx) ?? (tx.kind === "other" ? "a program" : "SOL");
  return (
    <Row at={at}>
      <Link href={`/explorer/tx/${tx.sig}`} prefetch={false} className={LINE}>
        {tx.mint ? <Face mint={tx.mint} className="size-7 rounded-[7px]" /> : <Pixels art={DROP} className="h-7 w-7 shrink-0" />}
        <span className="min-w-0 flex-1">
          <span className="block truncate"><span className={tint(tx)}>{did(tx)}</span> <span className="font-semibold">{name}</span></span>
          <span className="block font-mono text-[14px] leading-tight text-white/55 sm:hidden">{short(tx.sig, 6)}</span>
        </span>
        <span className="w-[160px] font-mono text-[14px] text-white/60 max-sm:hidden">{short(tx.sig, 8)}</span>
        {who && (
          <span className="flex w-[150px] items-center gap-2 truncate text-white/60 max-sm:hidden">
            {tx.signer ? short(tx.signer, 4) : ""}
            <TerminalOriginMark origin={tx.origin} masked={tx.masked} maskKind={tx.maskKind} size={20} disableTooltip />
          </span>
        )}
        <span className="w-[116px] text-right tabular-nums text-white/60 max-lg:hidden">{tx.units ? `${count(tx.units)} CU` : ""}</span>
        <span className="min-w-[86px] text-right font-semibold tabular-nums">{tx.usd ? dollars(tx.usd) : tx.sol ? `${sol(tx.sol)} SOL` : ""}</span>
        {now !== undefined && <span className="w-11 text-right tabular-nums text-white/60 max-sm:hidden">{tx.at && now - tx.at >= 2_000 ? age((now - tx.at) / 1000) : "now"}</span>}
      </Link>
    </Row>
  );
}

/** A hash, a signature or an address, whole, with a button that copies it. */
export function Hash({ value, href, note, brief = false }: { value: string; href?: string; note?: ReactNode; /** On a phone only both ends of it. */ brief?: boolean }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    if (!(await toClipboard(value))) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };
  const text = brief ? <><span className="sm:hidden">{short(value, 7)}</span><span className="max-sm:hidden">{value}</span></> : value;
  return (
    <span className="flex min-w-0 flex-wrap gap-x-1.5 max-sm:flex-col sm:items-center">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 break-all font-mono text-[14px] leading-[1.45]">
          {href ? <Link href={href} prefetch={false} className="transition-colors hover:text-accent">{text}</Link> : text}
        </span>
        <button type="button" onClick={copy} aria-label={copied ? "Copied" : "Copy"} className={`grid size-8 shrink-0 place-items-center rounded-[8px] transition-colors ${copied ? "text-up" : "text-white/55 hover:text-white"}`}>
          {copied ? <Check size={16} weight="bold" /> : <Copy size={16} weight="bold" />}
        </button>
      </span>
      {note && <span className="text-white/65 sm:shrink-0">{note}</span>}
    </span>
  );
}

/** What proves that it is real, a line for each. One without a value is left out. With `two` they stand in two columns, but one that is `wide`. On a phone one that is "long" has a line of its own. */
export function Facts({ items, two = false, className = "mt-4" }: { items: [label: string, value: ReactNode, wide?: boolean | "long"][]; two?: boolean; className?: string }) {
  return (
    <dl className={`card overflow-hidden px-5 text-[15px] ${two ? "lg:grid lg:grid-cols-2 lg:gap-x-10" : ""} ${className}`}>
      {items.filter(([, value]) => value).map(([label, value, wide]) => { const stacked = wide || !two; return (
        <div key={label} className={`-mb-px grid min-h-[42px] content-center items-center gap-x-4 border-b border-white/[0.08] py-1 ${stacked ? "max-sm:py-2" : "max-sm:grid-cols-[112px_minmax(0,1fr)]"} ${two ? "sm:grid-cols-[118px_minmax(0,1fr)]" : "sm:grid-cols-[132px_minmax(0,1fr)]"} ${wide === true ? "lg:col-span-2" : ""}`}>
          <dt className="text-white/55">{label}</dt>
          <dd className="min-w-0 tabular-nums">{value}</dd>
        </div>
      ); })}
    </dl>
  );
}
