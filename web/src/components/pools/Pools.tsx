"use client";

import { ArrowRight } from "@phosphor-icons/react";
import Link from "next/link";
import { useState } from "react";
import { Fountain } from "@/lib/fountain";
import { useHoldings } from "@/lib/holdings";
import { usePools } from "@/lib/pools";
import { brief, dollars, percent, type PoolView, toNumber, worthOf } from "@/lib/token";
import { Panorama } from "../Panorama";
import { TokenFace } from "../trade/TokenPicker";
import { OpenPool } from "./OpenPool";
import { Tank } from "./Tank";

const COLUMNS = "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-5 px-4 sm:px-6 xl:grid-cols-[minmax(0,2.3fr)_1fr_0.45fr_0.8fr_auto]";

/** How much the fees have added to every share since the pool was opened. */
export const grown = ({ a, b, shares }: PoolView) => (shares === "0" ? 0 : Math.max(Math.sqrt(Number(a.has) * Number(b.has)) / Number(shares) - 1, 0));

export const pairOf = ({ a, b }: PoolView) => `${a.symbol} / ${b.symbol}`;

export function Pair({ pool: { a, b }, className = "size-10 text-[18px]" }: { pool: PoolView; className?: string }) {
  return (
    <span className="flex shrink-0">
      <TokenFace token={a} className={className} />
      <TokenFace token={b} className={`-ml-2.5 ring-[3px] ring-panel ${className}`} />
    </span>
  );
}

/** What is in a pool: dollars where one of its tokens has a price, else the tokens themselves. */
export function Inside({ pool }: { pool: PoolView }) {
  const worth = worthOf(pool);
  return worth === null ? <>{brief(toNumber(pool.a.has, pool.a.decimals))} {pool.a.symbol}</> : <>{dollars(worth)}</>;
}

export function Pools() {
  const pools = usePools();
  const { tokens } = useHoldings();
  const mine = (pool: PoolView) => Number(tokens.find(({ mint }) => mint === pool.sharesMint)?.amount ?? 0) / Number(pool.shares);
  // Crumbs that somebody left behind are no pool to swap in.
  const list = (pools ?? []).filter((pool) => (worthOf(pool) ?? 1) >= 1 || mine(pool) > 0).sort((x, y) => (worthOf(y) ?? 0) - (worthOf(x) ?? 0));

  const [fountain] = useState(() => new Fountain());

  return (
    <>
      <Panorama title="Pools" lead="Fill a pool with two tokens. Every swap pays you." show={fountain} high="lg:min-h-[650px]" card={<OpenPool />} />
      <div className="mt-6">
        {pools && !list.length ? (
          <First />
        ) : (
          <section className="card overflow-hidden rounded-[17px]">
            <div className={`${COLUMNS} h-[46px] bg-white/[0.045] text-[16px] text-white/60`}>
              <span>Pool</span>
              <span className="text-right xl:text-left">Liquidity</span>
              <span className="max-xl:hidden">Fee</span>
              <span className="max-xl:hidden">Grown by fees</span>
              <span className="w-5 max-xl:hidden" />
            </div>
            <ul>
              {list.map((pool) => (
                <li key={pool.address} className="border-t border-white/10">
                  <Link href={`/pools/${pool.address}`} className={`${COLUMNS} group min-h-[84px] py-3 text-[17px] tabular-nums transition-colors hover:bg-blood/12`}>
                    <span className="flex min-w-0 items-center gap-3 sm:gap-4">
                      <Pair pool={pool} className="size-8 text-[16px] sm:size-9 sm:text-[17px]" />
                      <span className="min-w-0">
                        <span className="block truncate text-[17px] font-semibold sm:text-[18px]">{pairOf(pool)}</span>
                        <span className="mt-0.5 block truncate text-[15px] text-white/60">
                          1 {pool.a.symbol} = {brief(toNumber(pool.b.has, pool.b.decimals) / toNumber(pool.a.has, pool.a.decimals))}<span className="max-sm:hidden"> {pool.b.symbol}</span>
                        </span>
                      </span>
                    </span>
                    <span className="text-right font-semibold xl:text-left">
                      <Inside pool={pool} />
                      {mine(pool) > 0 && <span className="block text-[15px] font-medium text-accent">{percent(mine(pool))} yours</span>}
                    </span>
                    <span className="max-xl:hidden">{percent(pool.fee / 10_000)}</span>
                    <span className="max-xl:hidden">{percent(grown(pool))}</span>
                    <ArrowRight size={20} weight="bold" className="text-accent transition-transform group-hover:translate-x-1 max-xl:hidden" />
                  </Link>
                </li>
              ))}
              {!pools && <li className="h-[252px] border-t border-white/10" />}
            </ul>
          </section>
        )}
      </div>
    </>
  );
}

const EXAMPLE = [{ symbol: "SOL", decimals: 9, has: "1000000000000" }, { symbol: "USDC", decimals: 6, has: "60000000000" }] as const;

/** Before there is a pool: how one works. */
function First() {
  const [at, setAt] = useState(1);
  return (
    <section className="card self-start p-5 sm:p-8">
      <h2 className="font-display text-[28px] leading-[1.13]">The first pool could be yours</h2>
      <div className="mt-7"><Tank a={EXAMPLE[0]} b={EXAMPLE[1]} fee={100} at={at} onAt={setAt} /></div>
    </section>
  );
}
