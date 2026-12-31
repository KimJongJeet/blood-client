"use client";

import { useEffect, useState } from "react";
import { readHoldings } from "@/lib/holdings";
import { usePool } from "@/lib/pools";
import { Spouts } from "@/lib/spouts";
import { nice, percent, type PoolView, toNumber } from "@/lib/token";
import { ButtonLink } from "../Button";
import { Facts, Hash } from "../explorer/Rows";
import { Figures } from "../Figures";
import { Panorama } from "../Panorama";
import { Tower, useTowers } from "../Towers";
import { TokenFace } from "../trade/TokenPicker";
import { Fill } from "./Fill";
import { grown, Inside, pairOf } from "./Pools";

/** One pool: a tower for each of its tokens, the basin they both fall into, and the card that fills it. */
export function PoolPage({ address }: { address: string }) {
  const { pool, again } = usePool(address);
  const [spouts] = useState(() => new Spouts());
  const spots = useTowers(spouts);
  useEffect(() => {
    if (pool) spouts.holds(Number(pool.a.has), Number(pool.b.has));
  }, [spouts, pool]);

  if (pool === null) {
    return (
      <main className="wrap pt-6 sm:pt-7">
        <Panorama title="No pool here" lead="There is no pool at this address." show={spouts}>
          <ButtonLink href="/pools">All pools</ButtonLink>
        </Panorama>
      </main>
    );
  }
  const sides = pool && [pool.a, pool.b];
  const empty = pool?.shares === "0";
  return (
    <main>
      <div className="relative">
        <Panorama title={pool ? pairOf(pool) : "Pool"} lead={empty ? "Still empty. The first to fill it sets the price." : "Every swap makes your share worth more."} show={spouts} whole card={pool ? <Fill pool={pool} onDone={() => void Promise.all([again(), readHoldings()])} /> : <div className="card h-[478px] rounded-[24px] border-white/14 bg-[#0a0a0b] max-sm:-mx-3" />}>
          <ButtonLink href={pool ? `/?from=${pool.a.mint}&to=${pool.b.mint}` : "/"} look="quiet">Swap this pair</ButtonLink>
        </Panorama>
        {sides && spots.map((spot, i) => (
          <Tower key={i} spot={spot} href={`/explorer/address/${sides[i].mint}`} title={sides[i].mint} word={sides[i].symbol} name={nice(toNumber(sides[i].has, sides[i].decimals))}>
            <TokenFace token={sides[i]} className="size-full" />
          </Tower>
        ))}
      </div>
      <div className="wrap">
        <Figures items={pool ? figures(pool) : ["in the pool", "for one", "fee on a swap", "grown by fees"].map((label) => ["…", label])} />
        <Facts
          items={[
            ["Pool", <Hash key="p" brief value={address} href={`/explorer/address/${address}`} />],
            ...(sides ?? []).map((side): [string, React.ReactNode] => [`${side.symbol} in it`, <Hash key={side.vault} brief value={side.vault} href={`/explorer/address/${side.vault}`} />]),
            ["Its shares", pool && <Hash brief value={pool.sharesMint} href={`/explorer/address/${pool.sharesMint}`} />],
          ]}
        />
      </div>
    </main>
  );
}

function figures(pool: PoolView): [React.ReactNode, string][] {
  const [hasA, hasB] = [toNumber(pool.a.has, pool.a.decimals), toNumber(pool.b.has, pool.b.decimals)];
  // How many of the cheaper token go for one of the dearer one.
  const [cheap, dear, price] = hasA > hasB ? [pool.a, pool.b, hasA / hasB] : [pool.b, pool.a, hasB / hasA];
  return [
    [<Inside key="in" pool={pool} />, "in the pool"],
    [price ? nice(price) : "…", `${cheap.symbol} for one ${dear.symbol}`],
    [percent(pool.fee / 10_000), "fee on a swap"],
    [percent(grown(pool)), "grown by fees"],
  ];
}
