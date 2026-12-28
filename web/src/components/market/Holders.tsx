"use client";

import { useMemo } from "react";
import type { ForensicsCluster, ForensicsNode } from "@/lib/forensics-read";
import { type Holder, useHolders } from "@/lib/holders";
import type { Market } from "@/lib/market";
import { amount, dollars, percent } from "@/lib/money";
import type { SafetyReport } from "@/lib/more";
import { INK } from "@/lib/pixels";
import { resolveWalletRoles } from "@/lib/wallet-roles";
import { SolMark } from "../icons/BrandIcons";
import { WalletRoleIcons } from "../icons/WalletRoleIcons";
import { Look, Wallet } from "./parts";
import { useWalletInspector, WalletTrigger } from "./WalletHoverCard";

const COLUMNS =
  "grid items-center gap-x-2 px-3 sm:gap-x-2.5 grid-cols-[24px_minmax(0,1fr)_54px_62px_28px] md:grid-cols-[30px_minmax(0,1.8fr)_60px_minmax(0,.6fr)_76px_76px_80px_64px_28px]";
const BLANK = Array.from({ length: 12 }, (_, i) => i);

/** The largest wallets that hold the coin, enriched with vector forensic role marks and hover inspector cards. */
export function Holders({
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
  const holders = useHolders(mint, market?.supply ?? null);
  const inspector = useWalletInspector();
  const most = Math.max(...(holders ?? []).map(({ share }) => share ?? 0), 0.0001);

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

  return (
    <div className="relative min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]">
      <Spread holders={holders} />
      <div
        className={`${COLUMNS} sticky top-0 z-10 h-8 border-b border-white/10 bg-[#161618] text-[12px] font-medium text-white/55`}
      >
        <span>#</span>
        <span>Wallet</span>
        <span className="text-right">Share</span>
        <span className="max-md:hidden" />
        <span className="text-right max-md:hidden">Coins</span>
        <span className="text-right">Worth</span>
        <span className="text-right max-md:hidden">Made</span>
        <span className="inline-flex items-center justify-end gap-1 max-md:hidden">
          <SolMark size={10} />
          SOL
        </span>
        <span />
      </div>
      <ol>
        {holders
          ? holders.map(({ address, amount: held, share, name, who, marks, gained, sol }, i) => {
              const isCreator = maker !== null && address === maker;
              const feedMarks = isCreator ? undefined : marks;
              const node = nodeByAddress?.get(address) ?? null;
              const cluster =
                node?.clusterId != null ? (clusterById?.get(node.clusterId) ?? null) : null;
              const clusterNumber =
                node?.clusterId != null
                  ? (clusterNumberById?.get(node.clusterId) ?? node.clusterId + 1)
                  : null;
              const roles = resolveWalletRoles({
                address,
                myWallet,
                maker,
                node,
                cluster,
                clusterNumber,
                feedMarks,
              });

              return (
                <li
                  key={address}
                  className={`${COLUMNS} h-[33px] border-b border-white/[0.06] text-[13px] tabular-nums transition-colors hover:bg-white/[0.05]`}
                >
                  <span className="text-[12px] text-white/45">{i + 1}</span>
                  <WalletTrigger
                    address={address}
                    feedMarks={feedMarks}
                    className="flex min-w-0 items-center gap-1.5 [&_button]:h-[28px] [&_button]:rounded-[6px] [&_button]:text-[13px] [&_span]:text-[12px]"
                  >
                    <Wallet
                      address={address}
                      name={name}
                      who={who}
                      creator={false}
                      onPick={onPick}
                    />
                    {roles.length > 0 && <WalletRoleIcons roles={roles} max={4} size={14} />}
                  </WalletTrigger>
                  <span className="text-right font-semibold">{percent(share, false)}</span>
                  <span aria-hidden className="h-[5px] bg-white/[0.07] max-md:hidden">
                    <span
                      className="block h-full bg-blood"
                      style={{ width: `${((share ?? 0) / most) * 100}%` }}
                    />
                  </span>
                  <span className="truncate text-right text-white/85 max-md:hidden">
                    {amount(held)}
                  </span>
                  <span className="truncate text-right text-white/75">
                    {dollars(market?.price == null ? null : held * market.price)}
                  </span>
                  <span
                    className={`truncate text-right max-md:hidden ${
                      gained ? (gained > 0 ? "text-up" : "text-down") : "text-white/35"
                    }`}
                  >
                    {gained ? `${gained > 0 ? "+" : ""}${dollars(gained)}` : "-"}
                  </span>
                  <span className="truncate text-right text-white/65 max-md:hidden">
                    {sol == null || name ? "-" : amount(sol)}
                  </span>
                  <span className="flex justify-end [&_a]:size-7 [&_a]:rounded-[6px]">
                    <Look at={address} />
                  </span>
                </li>
              );
            })
          : BLANK.map((i) => (
              <li
                key={i}
                className={`${COLUMNS} h-[33px] border-b border-white/[0.06] text-[13px] tabular-nums text-white/25`}
              >
                <span className="text-[12px]">{i + 1}</span>
                <span>-</span>
                <span className="text-right">-</span>
                <span className="max-md:hidden" />
                <span className="text-right max-md:hidden">-</span>
                <span className="text-right">-</span>
                <span className="text-right max-md:hidden">-</span>
                <span className="text-right max-md:hidden">-</span>
                <span />
              </li>
            ))}
      </ol>
      {holders && !holders.length && (
        <p className="px-6 py-10 text-center text-[14px] text-white/60">Nobody holds it yet.</p>
      )}
    </div>
  );
}

/** How the supply is spread: what lies in pools, then the wallets from the largest down. */
function Spread({ holders }: { holders: Holder[] | null }) {
  const sum = (list: Holder[]) => list.reduce((all, { share }) => all + (share ?? 0), 0);
  const [pools, wallets] = [
    (holders ?? []).filter(({ kind }) => kind === "pool" || kind === "curve"),
    (holders ?? []).filter(({ kind }) => kind !== "pool" && kind !== "curve"),
  ];
  const known = !!holders?.length && holders[0].share !== null;
  const named: [name: string, share: number, ink: string][] = [
    ["Pools", sum(pools), INK[5]],
    ["Top 10", sum(wallets.slice(0, 10)), INK[7]],
    ["11–50", sum(wallets.slice(10, 50)), INK[9]],
    ["51–100", sum(wallets.slice(50)), INK[10]],
  ];
  const parts: typeof named = [
    ...named,
    ["Other", Math.max(100 - named.reduce((all, [, share]) => all + share, 0), 0), INK[12]],
  ];
  return (
    <div className="border-b border-white/10 bg-white/[0.015] px-3 py-2">
      <div aria-hidden className="flex h-[7px] gap-[2px]">
        {known ? (
          parts.map(
            ([name, share, ink]) =>
              share > 0.05 && (
                <span
                  key={name}
                  className="min-w-[2px] transition-[flex-grow] duration-500"
                  style={{ flexGrow: share, flexBasis: 0, background: ink }}
                />
              ),
          )
        ) : (
          <span className="flex-1 bg-white/10" />
        )}
      </div>
      <dl className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-0.5 text-[11.5px] leading-[1.25]">
        {parts.map(([name, share, ink]) => (
          <div key={name} className="flex items-center gap-1.5">
            <dt className="flex items-center gap-1.5 text-white/55">
              <span aria-hidden className="size-[7px] shrink-0" style={{ background: ink }} />
              {name}
            </dt>
            <dd className="font-semibold tabular-nums text-white/90">
              {known ? percent(share, false) : <span className="font-normal text-white/35">-</span>}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
