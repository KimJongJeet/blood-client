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

/** Opens the rest of a list. */
export const More = ({ left, open, className = "" }: { left: number; open: () => void; className?: string }) => (
  <button type="button" onClick={open} className={`h-[46px] rounded-[11px] border border-white/25 px-[18px] text-[17px] font-semibold transition-colors hover:border-accent ${className}`}>Show {count(left)} more</button>
);

/** The first of a list as long as nobody wants all of it, and how many are `left`. For one or two more nobody has to ask. */
export function useFirst<T>(all: T[], many = 8): { shown: T[]; left: number; open: () => void } {
  const [open, setOpen] = useState(false);
  const shown = open || all.length <= many + 2 ? all : all.slice(0, many);
  return { shown, left: all.length - shown.length, open: () => setOpen(true) };
}

/** The one list of a page. It is as high as `rows` rows from the start, so that nothing below it moves, and `more` opens the rest. */
export function List({ title, rows, children, empty, more, after }: { title: string; rows: number; children?: ReactNode; empty?: string | false | null; more?: { left: number; open: () => void }; after?: ReactNode }) {
  return (
    <section className="card p-5 sm:p-8">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <h2 className="font-display text-[28px] leading-[1.13]">{title}</h2>
        {after}
      </div>
      <ul className="mt-4 divide-y divide-white/10" style={{ minHeight: rows * 64 }}>
        {children}
        {empty && <li className="py-5 text-[17px] text-white/65">{empty}</li>}
      </ul>
      {more && more.left > 0 && <More {...more} className="mt-5" />}
    </section>
  );
}

const LINE = "flex h-[63px] items-center gap-4 text-[17px] transition-colors hover:text-accent";

/** One transaction: what it was, who made it, how much it moved, and when. */
export function TxRow({ tx, at, now, who = true }: { tx: ExplorerTxSummary; at: number; now?: number; who?: boolean }) {
  const name = coinName(tx) ?? (tx.kind === "other" ? "a program" : "SOL");
  return (
    <Row at={at}>
      <Link href={`/explorer/tx/${tx.sig}`} prefetch={false} className={LINE}>
        {tx.mint ? <Face mint={tx.mint} className="size-10 rounded-[9px]" /> : <Pixels art={DROP} className="h-9 w-10 shrink-0" />}
        <span className="min-w-0 flex-1">
          <span className="block truncate"><span className={tint(tx)}>{did(tx)}</span> <span className="font-semibold">{name}</span></span>
          <span className="block font-mono text-[15px] leading-tight text-white/55 sm:hidden">{short(tx.sig, 6)}</span>
        </span>
        <span className="w-[178px] font-mono text-[15px] text-white/60 max-sm:hidden">{short(tx.sig, 8)}</span>
        {who && (
          <span className="flex w-[160px] items-center gap-2.5 truncate text-white/60 max-sm:hidden">
            {tx.signer ? short(tx.signer, 4) : ""}
            <TerminalOriginMark origin={tx.origin} masked={tx.masked} maskKind={tx.maskKind} size={20} disableTooltip />
          </span>
        )}
        <span className="w-[124px] text-right tabular-nums text-white/60 max-lg:hidden">{tx.units ? `${count(tx.units)} CU` : ""}</span>
        <span className="figures min-w-[86px] text-right text-[19px]">{tx.usd ? dollars(tx.usd) : tx.sol ? `${sol(tx.sol)} SOL` : ""}</span>
        {now !== undefined && <span className="w-11 text-right tabular-nums text-white/60 max-sm:hidden">{tx.at && now - tx.at >= 2_000 ? age((now - tx.at) / 1000) : "now"}</span>}
      </Link>
    </Row>
  );
}

/** A hash, a signature or an address, whole, with a button that copies it. */
export function Hash({ value, href, note }: { value: string; href?: string; note?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    if (!(await toClipboard(value))) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 1500);
  };
  return (
    <span className="flex min-w-0 gap-x-1.5 max-sm:flex-col sm:items-center">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 break-all font-mono text-[15px] leading-[1.45] sm:text-[16px]">
          {href ? <Link href={href} prefetch={false} className="transition-colors hover:text-accent">{value}</Link> : value}
        </span>
        <button type="button" onClick={copy} aria-label={copied ? "Copied" : "Copy"} className={`grid size-9 shrink-0 place-items-center rounded-[9px] transition-colors ${copied ? "text-up" : "text-white/55 hover:text-white"}`}>
          {copied ? <Check size={18} weight="bold" /> : <Copy size={18} weight="bold" />}
        </button>
      </span>
      {note && <span className="text-white/65 sm:shrink-0">{note}</span>}
    </span>
  );
}

/** What proves that it is real, a line for each. One without a value is left out. */
export function Facts({ items, className = "mt-5" }: { items: [label: string, value: ReactNode][]; className?: string }) {
  return (
    <dl className={`card divide-y divide-white/10 px-5 py-2 text-[17px] sm:px-8 sm:py-3.5 ${className}`}>
      {items.filter(([, value]) => value).map(([label, value]) => (
        <div key={label} className="grid min-h-[58px] content-center items-center gap-x-8 gap-y-0.5 py-2.5 sm:grid-cols-[170px_minmax(0,1fr)]">
          <dt className="text-white/65">{label}</dt>
          <dd className="min-w-0 tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
