"use client";

import { useMemo } from "react";
import type { ForensicsCluster, ForensicsNode } from "@/lib/forensics-read";
import type { Market } from "@/lib/market";
import { amount, dollars, percent, price } from "@/lib/money";
import type { SafetyReport } from "@/lib/more";
import { useTraders } from "@/lib/traders";
import { resolveWalletRoles } from "@/lib/wallet-roles";
import { WalletRoleIcons } from "../icons/WalletRoleIcons";
import { Look, Wallet } from "./parts";
import { useWalletInspector, WalletTrigger } from "./WalletHoverCard";

const COLUMNS =
  "grid items-center gap-x-2 px-3 sm:gap-x-3 sm:px-4 grid-cols-[24px_minmax(0,1fr)_74px_84px_34px] md:grid-cols-[36px_minmax(0,1.65fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_34px]";
const BLANK = Array.from({ length: 12 }, (_, i) => i);
const often = (n: number, what: string) => `${amount(n)} ${n === 1 ? what : `${what}s`}`;

/** The wallets that made the most with the coin, with average execution levels, vector role marks, and hover inspector cards. */
export function Traders({
  mint,
  market,
  safety = null,
  onPick,
}: {
  mint: string;
  market: Market | null;
  safety?: SafetyReport | null;
  onPick: (wallet: string) => void;
}) {
  const traders = useTraders(mint);
  const inspector = useWalletInspector();

  const fallbackForensics = useMemo(() => {
    if (inspector) return null;
    const nodeByAddress = new Map<string, ForensicsNode>();
    const clusterById = new Map<number, ForensicsCluster>();
    const clusterNumberById = new Map<number, number>();
    const forensics = safety?.forensics;
    if (forensics) {
      for (const node of forensics.nodes) nodeByAddress.set(node.address, node);
      const sorted = [...forensics.clusters].sort(
        (a, b) => b.totalPct - a.totalPct || b.count - a.count || a.id - b.id,
      );
      sorted.forEach((cluster, idx) => {
        clusterById.set(cluster.id, cluster);
        clusterNumberById.set(cluster.id, idx + 1);
      });
    }
    return { nodeByAddress, clusterById, clusterNumberById };
  }, [inspector, safety]);

  const nodeByAddress = inspector?.nodeByAddress ?? fallbackForensics?.nodeByAddress;
  const clusterById = inspector?.clusterById ?? fallbackForensics?.clusterById;
  const clusterNumberById = inspector?.clusterNumberById ?? fallbackForensics?.clusterNumberById;
  const maker = market?.maker ?? inspector?.maker ?? null;
  const myWallet = inspector?.myWallet ?? null;
  const supply = market?.supply ?? null;

  return (
    <div className="relative min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]">
      <div
        className={`${COLUMNS} sticky top-0 z-10 h-10 border-b border-white/10 bg-[#161618] text-[14px] text-white/60`}
      >
        <span>#</span>
        <span>Wallet</span>
        <span className="text-right max-md:hidden">Bought</span>
        <span className="text-right">Sold</span>
        <span className="text-right">Made</span>
        <span className="text-right max-md:hidden">Still holds</span>
        <span />
      </div>
      <ol>
        {traders
          ? traders.map((one, i) => {
              const isCreator = maker !== null && one.address === maker;
              const triggerFeedMarks = isCreator ? undefined : one.marks;
              const rowFeedMarks = isCreator
                ? undefined
                : one.marks.filter((mark) => mark !== "topPnl");
              const node = nodeByAddress?.get(one.address) ?? null;
              const cluster =
                node?.clusterId != null ? (clusterById?.get(node.clusterId) ?? null) : null;
              const clusterNumber =
                node?.clusterId != null
                  ? (clusterNumberById?.get(node.clusterId) ?? node.clusterId + 1)
                  : null;
              const roles = resolveWalletRoles({
                address: one.address,
                myWallet,
                maker,
                node,
                cluster,
                clusterNumber,
                feedMarks: rowFeedMarks,
              });
              const tone =
                !one.gained ? "text-white/60" : one.gained > 0 ? "text-up" : "text-down";
              // Coins that came by a transfer were not bought.
              const left = one.holds > 0 ? one.holds : null;
              const avgBuyPrice = one.boughtCoins > 0 ? one.bought / one.boughtCoins : null;
              const avgSellPrice = one.soldCoins > 0 ? one.sold / one.soldCoins : null;
              const avgBuyMc = avgBuyPrice !== null && supply ? avgBuyPrice * supply : null;
              const avgSellMc = avgSellPrice !== null && supply ? avgSellPrice * supply : null;

              const boughtUnder = one.buys
                ? avgBuyMc !== null
                  ? `${often(one.buys, "buy")} · avg ${dollars(avgBuyMc)}`
                  : often(one.buys, "buy")
                : "Transferred";
              const soldUnder = one.sells
                ? avgSellMc !== null
                  ? `${often(one.sells, "sell")} · avg ${dollars(avgSellMc)}`
                  : often(one.sells, "sell")
                : "Sold nothing";

              return (
                <li
                  key={one.address}
                  className={`${COLUMNS} h-[54px] border-b border-white/[0.06] text-[15px] tabular-nums transition-colors hover:bg-white/[0.05]`}
                >
                  <span className="text-white/50">{i + 1}</span>
                  <WalletTrigger
                    address={one.address}
                    feedMarks={triggerFeedMarks}
                    className="flex min-w-0 items-center gap-2"
                  >
                    <Wallet
                      address={one.address}
                      name={one.name}
                      who={one.who}
                      creator={false}
                      onPick={onPick}
                    />
                    {roles.length > 0 && <WalletRoleIcons roles={roles} max={4} size={14} />}
                  </WalletTrigger>
                  <Two
                    className="max-md:hidden"
                    top={dollars(one.bought)}
                    under={boughtUnder}
                    title={
                      avgBuyPrice !== null
                        ? `Avg buy ${price(avgBuyPrice)}${avgBuyMc !== null ? ` (${dollars(avgBuyMc)} MC)` : ""}`
                        : undefined
                    }
                  />
                  <Two
                    top={dollars(one.sold)}
                    under={soldUnder}
                    title={
                      avgSellPrice !== null
                        ? `Avg sell ${price(avgSellPrice)}${avgSellMc !== null ? ` (${dollars(avgSellMc)} MC)` : ""}`
                        : undefined
                    }
                  />
                  <Two
                    top={`${one.gained !== null && one.gained > 0 ? "+" : ""}${dollars(one.gained)}`}
                    under={percent(one.gain)}
                    tone={tone}
                  />
                  <Two
                    className="max-md:hidden"
                    top={left === null ? "Nothing" : amount(left)}
                    under={
                      left === null || market?.price == null ? "" : dollars(left * market.price)
                    }
                    tone={left === null ? "font-normal text-white/45" : ""}
                  />
                  <Look at={one.address} />
                </li>
              );
            })
          : BLANK.map((i) => (
              <li
                key={i}
                className={`${COLUMNS} h-[54px] border-b border-white/[0.06] text-[15px] text-white/25`}
              >
                <span>{i + 1}</span>
                <span>-</span>
                <span className="text-right max-md:hidden">-</span>
                <span className="text-right">-</span>
                <span className="text-right">-</span>
                <span className="text-right max-md:hidden">-</span>
                <span />
              </li>
            ))}
      </ol>
      {traders && !traders.length && (
        <p className="px-6 py-14 text-center text-[16px] text-white/65">
          Nobody has made anything with it yet.
        </p>
      )}
    </div>
  );
}

/** A figure with what it is made of under it. */
function Two({
  top,
  under,
  tone = "",
  className = "",
  title,
}: {
  top: string;
  under: string;
  tone?: string;
  className?: string;
  title?: string;
}) {
  return (
    <span title={title} className={`min-w-0 text-right leading-[1.25] ${className}`}>
      <span className={`block truncate font-semibold ${tone}`}>{top}</span>
      <span className="block truncate text-[12px] text-white/50">{under}</span>
    </span>
  );
}
