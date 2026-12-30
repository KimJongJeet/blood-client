"use client";

import Link from "next/link";
import { useState } from "react";
import { Fountain } from "@/lib/fountain";
import { useHoldings } from "@/lib/holdings";
import { usePools } from "@/lib/pools";
import { brief, dollars, percent, type PoolView, toNumber, worthOf } from "@/lib/token";
import { Panorama } from "../Panorama";
import { TokenFace } from "../trade/TokenPicker";
import { Window } from "../Window";
import { OpenPool } from "./OpenPool";

/** So many pools stand in the picture. The others are in a window. */
const SHOWN = 3;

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
  const [open, setOpen] = useState(false);
  const rows = (some: PoolView[]) => some.map((pool) => <Row key={pool.address} pool={pool} mine={mine(pool)} />);

  return (
    <Panorama title="Pools" lead="Fill a pool with two tokens. Every swap pays you." show={fountain} whole card={<OpenPool />}>
      {list.length > 0 && (
        <div className="w-[min(430px,calc(100vw-48px))] overflow-hidden rounded-[17px] border border-white/14 bg-[#0a0a0b]">
          <ul className="lg:[@media(height<700px)]:[&>li:nth-child(n+3)]:hidden">{rows(list.slice(0, SHOWN))}</ul>
          {list.length > SHOWN && (
            <button type="button" onClick={() => setOpen(true)} className="flex h-12 w-full items-center justify-center border-t border-white/10 text-[16px] font-semibold text-white/80 transition-colors hover:bg-blood/20 hover:text-white">
              All {list.length} pools
            </button>
          )}
          <Window open={open} onClose={() => setOpen(false)} title="Pools">
            <ul className="-mx-4 mt-4 min-h-0 overflow-y-auto border-t border-white/10 sm:-mx-6">{open && rows(list)}</ul>
          </Window>
        </div>
      )}
    </Panorama>
  );
}

/** One pool: its two tokens, what is in it, its fee, and how much of it is the visitor's. */
function Row({ pool, mine }: { pool: PoolView; mine: number }) {
  return (
    <li className="border-t border-white/10 first:border-t-0">
      <Link href={`/pools/${pool.address}`} className="flex min-h-[68px] items-center gap-3 px-4 py-2.5 text-[17px] tabular-nums transition-colors hover:bg-blood/20">
        <Pair pool={pool} className="size-8 text-[16px]" />
        <span className="min-w-0 flex-1 truncate font-semibold">{pairOf(pool)}</span>
        <span className="shrink-0 text-right">
          <span className="block font-semibold"><Inside pool={pool} /></span>
          <span className="block text-[15px] text-white/65">{mine > 0 ? <span className="text-accent">{percent(mine)} yours</span> : `${percent(pool.fee / 10_000)} fee`}</span>
        </span>
      </Link>
    </li>
  );
}
