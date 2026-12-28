"use client";

import { useMemo } from "react";
import type { ForensicsCluster, ForensicsNode } from "@/lib/forensics-read";
import { short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { amount, dollars, percent } from "@/lib/money";
import type { SafetyReport } from "@/lib/more";
import { resolveWalletRoles } from "@/lib/wallet-roles";
import { WalletRoleIcons } from "../icons/WalletRoleIcons";
import { Look, Quiet } from "./parts";
import { useWalletInspector, WalletTrigger } from "./WalletHoverCard";

const COLUMNS =
  "grid items-center gap-x-2 px-3 sm:gap-x-3 sm:px-4 grid-cols-[24px_minmax(0,1fr)_74px_58px_34px] md:grid-cols-[28px_minmax(0,1.08fr)_90px_minmax(0,0.92fr)_44px_minmax(0,1.05fr)_76px_minmax(0,.95fr)_34px]";
const BLANK = Array.from({ length: 10 }, (_, i) => i);

function formatShare(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "-";
  if (value <= 0) return "0%";
  if (value < 0.01) return "<0.01%";
  return percent(value, false);
}

/** Earliest launch-slot entrants tracked by on-chain forensics, sorted by slot delta then remaining share. */
export function EarlyBuyers({
  market,
  safety,
  onPick,
}: {
  market: Market | null;
  safety: SafetyReport | null;
  onPick: (wallet: string) => void;
}) {
  const forensics = safety?.forensics ?? null;
  const inspector = useWalletInspector();

  const { clusterById, clusterNumberById } = useMemo(() => {
    if (inspector) {
      return {
        clusterById: inspector.clusterById,
        clusterNumberById: inspector.clusterNumberById,
      };
    }
    const byId = new Map<number, ForensicsCluster>();
    const numById = new Map<number, number>();
    if (!forensics) return { clusterById: byId, clusterNumberById: numById };
    const sorted = [...forensics.clusters].sort(
      (a, b) => b.totalPct - a.totalPct || b.count - a.count || a.id - b.id,
    );
    sorted.forEach((cluster, index) => {
      byId.set(cluster.id, cluster);
      numById.set(cluster.id, index + 1);
    });
    return { clusterById: byId, clusterNumberById: numById };
  }, [inspector, forensics]);

  const rows = useMemo(() => {
    if (!forensics) return [];
    return forensics.nodes
      .filter((node): node is ForensicsNode & { slotDelta: number } => node.slotDelta !== null)
      .sort(
        (a, b) =>
          a.slotDelta - b.slotDelta ||
          b.pct - a.pct ||
          a.address.localeCompare(b.address),
      );
  }, [forensics]);

  const stillHoldingPct = useMemo(() => {
    if (!forensics) return null;
    const sum = rows.reduce((acc, node) => acc + (Number.isFinite(node.pct) ? node.pct : 0), 0);
    return Math.min(100, sum);
  }, [forensics, rows]);

  const most = Math.max(...rows.map((node) => node.pct), 0.0001);
  const block0 = forensics?.block0Bundlers ?? null;
  const delayed = forensics?.delayedBundlers ?? null;
  const maker = market?.maker ?? inspector?.maker ?? null;
  const myWallet = inspector?.myWallet ?? null;

  return (
    <div className="relative min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]">
      {/* Bare top summary bar */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-white/10 bg-white/[0.02] px-3 py-2.5 text-[13px] tabular-nums text-white/60 sm:px-4">
        <span>
          Block-0:{" "}
          <span
            className={
              block0
                ? block0.pct >= 10
                  ? "font-semibold text-down"
                  : block0.pct > 0
                    ? "font-semibold text-accent"
                    : "font-semibold text-up"
                : "text-white/35"
            }
          >
            {block0 ? formatShare(block0.pct) : "-"}
          </span>
          {block0 && <span className="ml-1 text-white/45">({block0.count}w)</span>}
        </span>
        <span aria-hidden className="text-white/25">
          ·
        </span>
        <span>
          Delayed:{" "}
          <span
            className={
              delayed
                ? delayed.pct >= 10
                  ? "font-semibold text-down"
                  : delayed.pct > 0
                    ? "font-semibold text-[#f59e0b]"
                    : "font-semibold text-white/80"
                : "text-white/35"
            }
          >
            {delayed ? formatShare(delayed.pct) : "-"}
          </span>
          {delayed && <span className="ml-1 text-white/45">({delayed.count}w)</span>}
        </span>
        <span aria-hidden className="text-white/25">
          ·
        </span>
        <span>
          Early buyers still holding:{" "}
          <span className={stillHoldingPct !== null ? "font-semibold text-white" : "text-white/35"}>
            {formatShare(stillHoldingPct)}
          </span>
        </span>
      </div>

      {/* Column header */}
      <div
        className={`${COLUMNS} sticky top-0 z-10 h-10 border-b border-white/10 bg-[#161618] text-[13px] text-white/60`}
      >
        <span>#</span>
        <span>Wallet</span>
        <span>Entry</span>
        <span className="max-md:hidden">Role</span>
        <span className="text-right max-md:hidden">Buys</span>
        <span className="text-right">Still holds</span>
        <span className="text-right max-md:hidden">Worth</span>
        <span className="pl-1 max-md:hidden">Funded by</span>
        <span />
      </div>

      <ol>
        {safety === null
          ? BLANK.map((i) => (
              <li
                key={i}
                className={`${COLUMNS} h-10 border-b border-white/[0.06] text-[14px] text-white/25`}
              >
                <span>{i + 1}</span>
                <span>-</span>
                <span>-</span>
                <span className="max-md:hidden">-</span>
                <span className="text-right max-md:hidden">-</span>
                <span className="text-right">-</span>
                <span className="text-right max-md:hidden">-</span>
                <span className="pl-1 max-md:hidden">-</span>
                <span />
              </li>
            ))
          : rows.map((node, index) => {
              const isDelayed = node.roles.includes("delayed") || (node.slotDelta > 0 && node.slotDelta <= 8);
              const cluster =
                node.clusterId !== null ? (clusterById.get(node.clusterId) ?? null) : null;
              const clusterNumber =
                node.clusterId !== null
                  ? (clusterNumberById.get(node.clusterId) ?? node.clusterId + 1)
                  : null;
              const roles = resolveWalletRoles({
                address: node.address,
                myWallet,
                maker,
                node,
                cluster,
                clusterNumber,
              });
              const worth = market?.cap != null ? (node.pct / 100) * market.cap : null;
              const funderText = node.funderLabel ?? (node.funder ? short(node.funder, 4) : null);
              const funderTitle = node.funder
                ? node.funderLabel
                  ? `${node.funderLabel}${node.funderKind ? ` (${node.funderKind})` : ""} · ${node.funder}`
                  : node.funder
                : undefined;

              return (
                <li
                  key={node.address}
                  className={`${COLUMNS} h-10 border-b border-white/[0.06] text-[14px] tabular-nums transition-colors hover:bg-white/[0.05]`}
                >
                  <span className="text-white/50">{index + 1}</span>

                  <WalletTrigger
                    address={node.address}
                    className="flex min-w-0 items-center gap-1.5"
                  >
                    <button
                      type="button"
                      onClick={() => onPick(node.address)}
                      aria-label={`Show trades by ${node.address}`}
                      className="h-[34px] min-w-0 truncate rounded-[8px] text-left font-mono text-[13px] text-white/85 transition-colors hover:text-white hover:underline focus-visible:-outline-offset-2"
                    >
                      {short(node.address, 4)}
                    </button>
                    {roles.length > 0 && (
                      <span className="inline-flex shrink-0 items-center md:hidden">
                        <WalletRoleIcons roles={roles} max={2} size={13} />
                      </span>
                    )}
                  </WalletTrigger>

                  <span
                    className={`truncate font-mono text-[13px] ${
                      node.slotDelta === 0
                        ? "font-semibold text-accent"
                        : isDelayed
                          ? "text-[#f59e0b]"
                          : "text-white/70"
                    }`}
                    title={
                      node.slotDelta === 0
                        ? "Entered in the exact token launch slot (Block 0)"
                        : `Entered ${node.slotDelta} ${node.slotDelta === 1 ? "slot" : "slots"} after launch`
                    }
                  >
                    {node.slotDelta === 0
                      ? "Block 0"
                      : node.slotDelta < 1000
                        ? `+${node.slotDelta} ${node.slotDelta === 1 ? "slot" : "slots"}`
                        : `+${amount(node.slotDelta)} sl`}
                  </span>

                  <span className="flex min-w-0 items-center max-md:hidden">
                    <WalletTrigger
                      address={node.address}
                      className="inline-flex items-center gap-1.5"
                    >
                      {roles.length > 0 ? (
                        <WalletRoleIcons roles={roles} max={4} size={14} />
                      ) : (
                        <span className="text-[13px] text-white/40">Early</span>
                      )}
                    </WalletTrigger>
                  </span>

                  <span
                    className={`text-right max-md:hidden ${
                      node.buys === 0 && node.receivedPct > 0 ? "text-[#f59e0b]" : "text-white/75"
                    }`}
                  >
                    {amount(node.buys)}
                  </span>

                  <span className="flex items-center justify-end gap-2">
                    <span className="font-semibold text-white">{formatShare(node.pct)}</span>
                    <span aria-hidden className="h-[5px] w-12 shrink-0 bg-white/[0.07] max-lg:hidden">
                      <span
                        className="block h-full bg-blood"
                        style={{ width: `${Math.min(100, (node.pct / most) * 100)}%` }}
                      />
                    </span>
                  </span>

                  <span className="truncate text-right text-white/75 max-md:hidden">
                    <Quiet>{dollars(worth)}</Quiet>
                  </span>

                  <span
                    title={funderTitle}
                    className={`truncate pl-1 text-[13px] max-md:hidden ${
                      node.funderKind === "mixer" || node.funderKind === "bridge"
                        ? "text-[#e5d8cf]"
                        : node.funderLabel
                          ? "text-white/75"
                          : node.funder
                            ? "font-mono text-[12px] text-white/60"
                            : "text-white/35"
                    }`}
                  >
                    {funderText ?? "-"}
                  </span>

                  <Look at={node.address} />
                </li>
              );
            })}
      </ol>

      {safety !== null && rows.length === 0 && (
        <p className="px-6 py-14 text-center text-[15px] text-white/60">
          No launch-slot entry records for this coin yet.
        </p>
      )}
    </div>
  );
}
