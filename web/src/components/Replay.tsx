"use client";

import NumberFlow, { type Format } from "@number-flow/react";
import { ArrowRight } from "@phosphor-icons/react";
import Link from "next/link";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { count } from "@/lib/format";
import { Mill } from "@/lib/mill";
import { age, dollars, price } from "@/lib/money";
import { Figures } from "./Figures";
import { Panorama } from "./Panorama";
import { Face } from "./Picture";

type ReplayCoin = {
  mint: string;
  symbol: string;
  name: string;
  price: number | null;
  cap: number | null;
  trades1m: number;
  made: number | null;
  bonded: number | null;
};

type ReplayData = {
  ready: boolean;
  slot: number;
  at: number;
  since: number;
  sol: number | null;
  blocks: number;
  seen: number;
  ran: number;
  perBlock: number;
  passed: number;
  coins: number;
  made: number;
  trades: number;
  venues: number;
  lastUs: number;
  meanUs: number;
  lateMs: number;
  recent: ReplayCoin[];
};

const POLL_MS = 1500;
/** As many transactions as a block has when it is as good as full. */
const FULL_BLOCK = 900;
const WHOLE: Format = { maximumFractionDigits: 0 };
const USD: Format = { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 };
const COLUMNS = "grid grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-4 px-5 sm:grid-cols-[minmax(0,1.8fr)_0.95fr_0.95fr_0.75fr_0.6fr] sm:gap-x-6 sm:px-7";

/** Polls `/api/replay` while the tab is visible and pauses cleanly when hidden. */
function useReplay(intervalMs = POLL_MS): { data: ReplayData | null; receivedAt: number; offline: boolean } {
  const [state, setState] = useState<{ data: ReplayData | null; receivedAt: number; offline: boolean }>({
    data: null,
    receivedAt: 0,
    offline: false,
  });

  useEffect(() => {
    let stopped = false;
    let inFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = () => {
      clearTimeout(timer);
      if (!stopped && !document.hidden) timer = setTimeout(poll, intervalMs);
    };

    const poll = async () => {
      if (stopped || inFlight || document.hidden) return;
      inFlight = true;
      try {
        const response = await fetch("/api/replay", { cache: "no-store", signal: AbortSignal.timeout(4000) });
        if (!stopped) {
          if (response.ok) {
            const next = (await response.json()) as ReplayData;
            setState({ data: next, receivedAt: Math.floor(Date.now() / 1000), offline: false });
          } else {
            setState((prev) => ({ data: prev.data, receivedAt: prev.receivedAt, offline: true }));
          }
        }
      } catch {
        if (!stopped) setState((prev) => ({ data: prev.data, receivedAt: prev.receivedAt, offline: true }));
      } finally {
        inFlight = false;
        schedule();
      }
    };

    const onVisibility = () => {
      clearTimeout(timer);
      if (!document.hidden) void poll();
    };

    document.addEventListener("visibilitychange", onVisibility);
    if (!document.hidden) void poll();

    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs]);

  return state;
}

/** The mill that the newest blocks turn, what came out of it, and the coins it priced last. */
export function Replay() {
  const { data, receivedAt, offline } = useReplay(POLL_MS);
  const [mill] = useState(() => new Mill());
  const last = useRef<{ blocks: number; seen: number }>(null);

  useEffect(() => {
    if (!data) return;
    const before = last.current;
    last.current = { blocks: data.blocks, seen: data.seen };
    const came = before ? Math.min(data.blocks - before.blocks, 12) : 1;
    if (came < 1) return;
    // How full they were on average: that is all the answer says about each of them.
    const size = before ? (data.seen - before.seen) / came / FULL_BLOCK : 0.5;
    mill.blocks(Array.from({ length: came }, () => size));
  }, [data, mill]);

  const nowSec = data && data.at > 0 ? data.at : receivedAt;

  return (
    <>
      <Panorama title="Replay" lead="We run every trade ourselves. That is where our prices come from." show={mill} pace={30} />
      {data && (
        <Figures
          items={[
            [<NumberFlow key="ran" value={data.perBlock} locales="en-US" />, "transactions in a block"],
            [<NumberFlow key="block" value={data.meanUs / 1000} format={WHOLE} suffix=" ms" locales="en-US" />, "to run them all"],
            [<NumberFlow key="trades" value={data.trades} locales="en-US" />, "trades priced"],
            ...(data.sol ? [[<NumberFlow key="sol" value={data.sol} format={USD} locales="en-US" />, "SOL, out of its trades"] as [ReactNode, string]] : []),
          ]}
        />
      )}

      <section aria-label="Priced just now" className="card mt-5 overflow-hidden">
        <div className={`${COLUMNS} h-12 bg-white/[0.045] text-[16px] text-white/60`}>
          <span>Coin</span>
          <span className="text-right">Price</span>
          <span className="text-right">Market cap</span>
          <span className="text-right max-sm:hidden">Trades a minute</span>
          <span className="text-right max-sm:hidden">Age</span>
        </div>
        <ul>
          {data?.recent.length ? (
            data.recent.map((coin) => {
              const madeSec = coin.made === null ? null : coin.made > 1e12 ? coin.made / 1000 : coin.made;
              return (
                <li key={coin.mint} className="border-t border-white/10">
                  <Link href={`/screener/${coin.mint}`} className={`${COLUMNS} h-[68px] text-[17px] tabular-nums transition-colors hover:bg-blood/12`}>
                    <span className="flex min-w-0 items-center gap-3">
                      <Face mint={coin.mint} className="size-10 rounded-full" />
                      <span className="truncate font-semibold text-white">{coin.symbol}</span>
                      <span className="truncate text-white/55 max-sm:hidden">{coin.name}</span>
                    </span>
                    <span className="text-right font-semibold text-white">{price(coin.price)}</span>
                    <span className="text-right text-white/85">{dollars(coin.cap)}</span>
                    <span className="text-right text-white/85 max-sm:hidden">{count(coin.trades1m)}</span>
                    <span className="text-right text-white/65 max-sm:hidden">{madeSec !== null ? age(Math.max(nowSec - madeSec, 0)) : "-"}</span>
                  </Link>
                </li>
              );
            })
          ) : (
            <li className="border-t border-white/10 px-5 py-8 text-[17px] text-white/65 sm:px-7">{offline || data ? "The coins cannot be read right now." : "…"}</li>
          )}
        </ul>
      </section>
    </>
  );
}

/** The same in one row, for the page of the blocks. */
export function ReplayStrip({ className = "" }: { className?: string }) {
  const { data } = useReplay(2000);

  const metrics: { label: string; value: number | undefined; format?: Format; suffix?: string }[] = [
    { label: "transactions in a block", value: data?.perBlock, format: WHOLE },
    { label: "to run them all", value: data ? data.meanUs / 1000 : undefined, format: WHOLE, suffix: " ms" },
    { label: "trades priced", value: data?.trades, format: WHOLE },
    { label: "coins followed", value: data?.coins, format: WHOLE },
  ];

  return (
    <section aria-label="Replay" className={`card overflow-hidden ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-b border-white/10 bg-white/[0.045] px-5 py-3.5 sm:px-7">
        <p className="text-[16px] font-semibold text-white">Replay</p>
        <Link href="/replay" className="group inline-flex items-center gap-1.5 text-[16px] font-semibold text-accent transition-colors hover:text-white">
          See it run <ArrowRight size={17} weight="bold" className="transition-transform group-hover:translate-x-1" />
        </Link>
      </div>
      <dl className="grid grid-cols-2 gap-px bg-white/10 lg:grid-cols-4">
        {metrics.map(({ label, value, format, suffix }) => (
          <div key={label} className="bg-panel px-5 py-4 sm:px-7 sm:py-5">
            <dd className="figures text-[clamp(1.6rem,2.5vw,2.1rem)]">
              {value === undefined ? "…" : <NumberFlow value={value} format={format} suffix={suffix} locales="en-US" />}
            </dd>
            <dt className="mt-2 text-[16px] leading-tight text-white/70">{label}</dt>
          </div>
        ))}
      </dl>
    </section>
  );
}
