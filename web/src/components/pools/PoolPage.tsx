"use client";

import { ArrowUpRight } from "@phosphor-icons/react";
import Link from "next/link";
import { useState } from "react";
import { elsewhere } from "@/lib/block";
import { readHoldings } from "@/lib/holdings";
import { usePool } from "@/lib/pools";
import { nice, percent, type PoolView, toNumber } from "@/lib/token";
import { ButtonLink } from "../Button";
import { Page } from "../Page";
import { Fill } from "./Fill";
import { grown, Inside, pairOf } from "./Pools";
import { Tank } from "./Tank";

/** One pool: its shape, its figures, and the card that fills it. */
export function PoolPage({ address }: { address: string }) {
  const { pool, again } = usePool(address);
  const [at, setAt] = useState(1);
  const [turned, setTurned] = useState(false);

  if (pool === null) {
    return (
      <Page picture="pools" title="No pool here" lead="There is no pool at this address.">
        <ButtonLink href="/pools">All pools</ButtonLink>
      </Page>
    );
  }
  if (!pool) return <Page picture="pools" title="Pool" lead="One moment."><div className="card h-[620px]" /></Page>;

  const [hasA, hasB] = [toNumber(pool.a.has, pool.a.decimals), toNumber(pool.b.has, pool.b.decimals)];
  const empty = pool.shares === "0";
  const figures: [string, React.ReactNode][] = [
    ["Liquidity", <Inside key="in" pool={pool} />],
    ["Fee on every swap", percent(pool.fee / 10_000)],
    ["Grown by fees", percent(grown(pool))],
  ];
  return (
    <Page picture="pools" title={pairOf(pool)} lead={empty ? "This pool is open and still empty. The first to fill it sets its price." : "Three quarters of every fee stay in the pool, so each share is worth more after every swap."}>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,1fr)_440px] xl:grid-cols-[minmax(0,1fr)_484px]">
        <section className="card self-start overflow-hidden">
          {!empty && (
            <div className="p-5 sm:p-8">
              <Tank a={pool.a} b={pool.b} fee={pool.fee} at={at} onAt={setAt} />
            </div>
          )}
          <dl className="grid gap-px border-t border-white/10 bg-white/10 sm:grid-cols-2">
            {!empty && (
              <div className="bg-panel px-5 py-5 sm:px-8">
                <dt className="text-[16px] text-white/65">Price</dt>
                <dd>
                  <button type="button" onClick={() => setTurned(!turned)} className="mt-1 text-left text-[20px] font-semibold tabular-nums transition-colors hover:text-accent">
                    {turned ? <>1 {pool.b.symbol} = {nice(hasA / hasB)} {pool.a.symbol}</> : <>1 {pool.a.symbol} = {nice(hasB / hasA)} {pool.b.symbol}</>}
                  </button>
                </dd>
              </div>
            )}
            {figures.map(([name, value]) => (
              <div key={name} className="bg-panel px-5 py-5 sm:px-8">
                <dt className="text-[16px] text-white/65">{name}</dt>
                <dd className="mt-1 text-[20px] font-semibold tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          <p className="flex flex-wrap items-center gap-x-6 gap-y-1 border-t border-white/10 px-5 py-3.5 text-[16px] sm:px-8">
            <Link href={`/?from=${pool.a.mint}&to=${pool.b.mint}`} className="flex min-h-9 items-center gap-1.5 font-semibold text-accent transition-colors hover:text-white">Swap this pair</Link>
            <Accounts pool={pool} />
          </p>
        </section>
        <Fill pool={pool} onDone={() => void Promise.all([again(), readHoldings()])} />
      </div>
    </Page>
  );
}

/** Its accounts on the explorer, for whoever wants to see for themselves. */
function Accounts({ pool }: { pool: PoolView }) {
  const accounts: [string, string][] = [["Pool", pool.address], [`${pool.a.symbol} vault`, pool.a.vault], [`${pool.b.symbol} vault`, pool.b.vault], ["Shares", pool.sharesMint]];
  return accounts.map(([name, at]) => (
    <a key={at} href={elsewhere("address", at)} target="_blank" rel="noreferrer" className="flex min-h-9 items-center gap-1 text-white/70 transition-colors hover:text-white">
      {name} <ArrowUpRight size={16} />
    </a>
  ));
}
