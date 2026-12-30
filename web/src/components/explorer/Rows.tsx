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
import { short } from "@/lib/format";
import { age, dollars } from "@/lib/money";

// What the pages of the explorer have in common: one list, one kind of row, and one table of what only few want to know.

type Done = Pick<ExplorerTxSummary, "kind" | "status">;
export const tint = ({ kind, status }: Done) => (status === "failed" || kind === "sell" ? "text-down" : kind === "buy" ? "text-up" : kind === "create" ? "text-[#ffd0a8]" : "text-white/75");

/** Asks one of our own routes. `gone` is what it says when it has nothing. */
export function useRead<T>(path: string): { data: T | null; gone: string | null; skipped: boolean } {
  const [answer, setAnswer] = useState<{ data: T | null; gone: string | null; skipped: boolean }>({ data: null, gone: null, skipped: false });
  useEffect(() => {
    const stop = new AbortController();
    fetch(path, { cache: "no-store", signal: stop.signal })
      .then(async (response) => {
        const body = await response.json().catch(() => null);
        if (stop.signal.aborted) return;
        setAnswer(response.ok && body ? { data: body as T, gone: null, skipped: false } : { data: null, gone: response.status === 404 && body?.error ? body.error : "There is no answer right now.", skipped: body?.skipped === true });
      })
      .catch(() => stop.signal.aborted || setAnswer({ data: null, gone: "There is no answer right now.", skipped: false }));
    return () => stop.abort();
  }, [path]);
  return answer;
}

/** A row that comes in softly, one after the other. */
export const Row = ({ at, children }: { at: number; children: ReactNode }) => (
  <motion.li initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.35, delay: Math.min(at, 12) * 0.04 }}>{children}</motion.li>
);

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
      {more && more.left > 0 && (
        <button type="button" onClick={more.open} className="mt-5 h-[46px] rounded-[11px] border border-white/25 px-[18px] text-[17px] font-semibold transition-colors hover:border-accent">Show {more.left} more</button>
      )}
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
        <span className="min-w-0 flex-1 truncate">
          <span className={tint(tx)}>{did(tx)}</span> <span className="font-semibold">{name}</span>
        </span>
        {who && (
          <span className="flex w-[160px] items-center gap-2.5 truncate text-white/60 max-sm:hidden">
            {tx.signer ? short(tx.signer, 4) : ""}
            <TerminalOriginMark origin={tx.origin} masked={tx.masked} maskKind={tx.maskKind} size={20} disableTooltip />
          </span>
        )}
        <span className="figures min-w-[86px] text-right text-[19px]">{tx.usd ? dollars(tx.usd) : tx.sol ? `${sol(tx.sol)} SOL` : ""}</span>
        {now !== undefined && <span className="w-11 text-right tabular-nums text-white/60 max-sm:hidden">{tx.at && now - tx.at >= 2_000 ? age((now - tx.at) / 1000) : "now"}</span>}
      </Link>
    </Row>
  );
}

/** A long name that can be copied, and opened if it is a place. */
export function Name({ value, href, ends = 8 }: { value: string; href?: string; ends?: number }) {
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
    <span className="inline-flex min-w-0 items-center gap-1">
      {href ? <Link href={href} prefetch={false} title={value} className="truncate transition-colors hover:text-accent">{short(value, ends)}</Link> : <span title={value} className="truncate">{short(value, ends)}</span>}
      <button type="button" onClick={copy} aria-label={copied ? "Copied" : "Copy"} className={`-mr-[11px] grid size-10 shrink-0 place-items-center rounded-[9px] transition-colors ${copied ? "text-up" : "text-white/55 hover:text-white"}`}>
        {copied ? <Check size={18} weight="bold" /> : <Copy size={18} weight="bold" />}
      </button>
    </span>
  );
}

/** What only a few want to know, a line for each. One without a value is left out. */
export function Details({ items }: { items: [label: string, value: ReactNode][] }) {
  return (
    <dl className="grid gap-x-14 text-[17px] md:grid-cols-2">
      {items.filter(([, value]) => value).map(([label, value]) => (
        <div key={label} className="flex min-h-14 items-center justify-between gap-6 border-b border-white/10 py-1.5">
          <dt className="shrink-0 text-white/65">{label}</dt>
          <dd className="min-w-0 text-right tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
