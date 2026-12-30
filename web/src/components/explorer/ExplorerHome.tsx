"use client";

import NumberFlow from "@number-flow/react";
import { motion } from "motion/react";
import Link from "next/link";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Face } from "@/components/Picture";
import { Pixels } from "@/components/Pixels";
import { WAGONS } from "@/lib/art-explorer";
import { pace } from "@/lib/block";
import { type ExplorerOverviewData, type ExplorerTxSummary, keepKnown } from "@/lib/explorer-read";
import { useFeed } from "@/lib/feed";
import type { Past } from "@/lib/feed-types";
import { count, plain, short } from "@/lib/format";
import { age, dollars } from "@/lib/money";
import { ExplorerSearch } from "./ExplorerSearch";
import { Train } from "./Train";

const POLL_MS = 4_000;
const ROWS = 6;
/** What a trade has to be worth to stand in the list. */
const LEAST = 1;
const WHAT: Partial<Record<ExplorerTxSummary["kind"], string>> = { buy: "Bought", sell: "Sold", create: "Launched" };

/** What our state server and our engine know about the whole chain, asked for as long as somebody looks. */
function useOverview() {
  const [data, setData] = useState<ExplorerOverviewData | null>(null);
  const [away, setAway] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let over = false;
    const ask = async () => {
      if (!document.hidden) {
        const next = await fetch("/api/explorer/overview", { cache: "no-store", signal: AbortSignal.timeout(4_500) })
          .then((answer) => (answer.ok ? (answer.json() as Promise<ExplorerOverviewData>) : null))
          .catch(() => null);
        if (over) return;
        if (next) setData((had) => keepKnown(next, had));
        setAway(!next);
      }
      timer = setTimeout(ask, POLL_MS);
    };
    void ask();
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, []);
  return { data, away };
}

export function ExplorerHome() {
  const { past } = useFeed();
  const { data, away } = useOverview();
  const second = pace(past)?.transactions;
  const [held, setHeld] = useState(false);

  return (
    <>
      <Train>
        <ExplorerSearch />
      </Train>

      <dl className="card mt-5 grid gap-px overflow-hidden bg-white/10 md:grid-cols-2">
        <Large label="accounts on Solana" value={data?.accounts} />
        <Large label="of them hold coins" value={data?.tokenAccounts} />
        <Large label="transactions a second" value={second} />
        <Large label="trades we priced" value={data?.svmTrades} />
      </dl>

      <div className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]" onPointerEnter={() => setHeld(true)} onPointerLeave={() => setHeld(false)}>
        <Blocks past={past} held={held} />
        <Trades txs={data?.txs} held={held} away={away} />
      </div>
    </>
  );
}

function Large({ label, value }: { label: string; value: number | null | undefined }) {
  return (
    <div className="flex flex-col-reverse justify-end gap-2.5 bg-panel p-5 sm:px-8 sm:py-7">
      <dt className="text-[17px] leading-tight text-white/65 sm:text-[19px]">{label}</dt>
      <dd className="figures min-h-[1.1em] text-[clamp(2.3rem,4.9vw,4.2rem)] leading-[1.1]">{value ? <NumberFlow value={Math.round(value)} locales="en-US" /> : "…"}</dd>
    </div>
  );
}

function List({ title, children, empty }: { title: string; children: ReactNode; empty?: string }) {
  return (
    <section className="card p-5 sm:p-8">
      <h2 className="font-display text-[28px] leading-[1.13]">{title}</h2>
      {/* As high as all of its rows from the start, so that nothing below it moves. */}
      <ul className="mt-4 divide-y divide-white/10" style={{ minHeight: ROWS * 64 }}>
        {children}
        {empty && <li className="py-5 text-[17px] text-white/65">{empty}</li>}
      </ul>
    </section>
  );
}

/** A row that comes in softly, one after the other. */
const Row = ({ at, children }: { at: number; children: ReactNode }) => (
  <motion.li initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.4, delay: at * 0.05 }}>{children}</motion.li>
);

/** Both lists stay as they are while the pointer is on them, or nobody could hit a row. */
function Blocks({ past, held }: { past: Past[]; held: boolean }) {
  const [{ rows, at }, setShown] = useState<{ rows: Past[]; at: number }>({ rows: [], at: 0 });
  useEffect(() => {
    if (past.length && (!rows.length || (!held && Date.now() - at > POLL_MS - 500))) setShown({ rows: past.slice(-ROWS).reverse(), at: Date.now() });
  }, [past, held, rows, at]);
  return (
    <List title="Newest blocks">
      {rows.map(([slot, , [, leader], , transactions], i) => (
        <Row key={slot} at={i}>
          <Link href={`/explorer/block/${slot}`} prefetch={false} className="flex h-[63px] items-center gap-4 text-[17px] transition-colors hover:text-accent">
            <Pixels art={WAGONS[Math.min(Math.round((transactions / 1_400) * (WAGONS.length - 1)), WAGONS.length - 1)]} className="h-10 w-8 shrink-0" />
            <span className="figures text-[19px]">{count(slot)}</span>
            <span className="min-w-0 flex-1 truncate text-right text-white/60 max-sm:hidden">{short(leader, 4)}</span>
            <span className="ml-auto text-right tabular-nums sm:w-[72px]">{count(transactions)}</span>
          </Link>
        </Row>
      ))}
    </List>
  );
}

function Trades({ txs, held, away }: { txs: ExplorerTxSummary[] | undefined; held: boolean; away: boolean }) {
  const [{ rows, at }, setShown] = useState<{ rows: ExplorerTxSummary[]; at: number }>({ rows: [], at: 0 });
  const newest = useMemo(() => (txs ?? []).filter((tx) => WHAT[tx.kind] && (tx.usd ?? 0) >= LEAST).slice(0, ROWS), [txs]);
  useEffect(() => {
    if (newest.length) setShown((had) => (held && had.rows.length ? had : { rows: newest, at: Date.now() }));
  }, [newest, held]);
  return (
    <List title="Newest trades" empty={away && !rows.length ? "There is no answer right now." : undefined}>
      {rows.map((tx, i) => (
        <Row key={tx.sig} at={i}>
          <Link href={`/explorer/tx/${tx.sig}`} prefetch={false} className="flex h-[63px] items-center gap-4 text-[17px] transition-colors hover:text-accent">
            {tx.mint ? <Face mint={tx.mint} className="size-10 rounded-[9px]" /> : <span className="size-10 shrink-0" />}
            <span className="min-w-0 flex-1 truncate">
              <span className={tx.kind === "buy" ? "text-up" : tx.kind === "sell" ? "text-down" : "text-white/75"}>{WHAT[tx.kind]}</span> <span className="font-semibold">{plain(tx.symbol ?? "", 14) || (tx.mint ? short(tx.mint, 4) : "SOL")}</span>
            </span>
            <span className="w-[120px] truncate text-white/60 max-sm:hidden">{tx.signer ? short(tx.signer, 4) : ""}</span>
            <span className="figures w-[86px] text-right text-[19px]">{dollars(tx.usd)}</span>
            <span className="w-9 text-right tabular-nums text-white/60 max-sm:hidden">{tx.at && at - tx.at >= 2_000 ? age((at - tx.at) / 1000) : "now"}</span>
          </Link>
        </Row>
      ))}
    </List>
  );
}
