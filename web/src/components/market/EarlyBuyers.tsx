"use client";

import { useMemo } from "react";
import type { ForensicsNode } from "@/lib/forensics-read";
import { short } from "@/lib/format";
import type { Market } from "@/lib/market";
import { amount, dollars, percent } from "@/lib/money";
import type { SafetyReport } from "@/lib/more";
import { Look, Quiet } from "./parts";

const COLUMNS =
  "grid items-center gap-x-2 px-3 sm:gap-x-3 sm:px-4 grid-cols-[24px_minmax(0,1fr)_66px_58px_34px] md:grid-cols-[28px_minmax(0,1.15fr)_74px_minmax(0,1fr)_44px_minmax(0,1.05fr)_76px_minmax(0,.95fr)_34px]";
const BLANK = Array.from({ length: 10 }, (_, i) => i);

function formatShare(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "-";
  if (value <= 0) return "0%";
  if (value < 0.01) return "<0.01%";
  return percent(value, false);
}

type RolePiece = { text: string; tone: string };

function rolePieces(
  node: ForensicsNode,
  isCreator: boolean,
  clusterNumber: number | null,
): RolePiece[] {
  const pieces: RolePiece[] = [];
  if (isCreator || node.roles.includes("creator")) {
    pieces.push({ text: "Creator", tone: "text-accent font-semibold" });
  }
  if (node.roles.includes("bundler") || node.slotDelta === 0) {
    pieces.push({ text: "Block-0", tone: "text-accent" });
  } else if (node.roles.includes("delayed")) {
    pieces.push({ text: "Delayed", tone: "text-[#f59e0b]" });
  }
  if (node.roles.includes("hidden")) {
    pieces.push({ text: "Hidden split", tone: "text-[#f59e0b]" });
  }
  if (clusterNumber !== null) {
    pieces.push({ text: `Cluster #${clusterNumber}`, tone: "text-[#f59e0b]" });
  }
  return pieces;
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

  const clusterNumberById = useMemo(() => {
    const map = new Map<number, number>();
    if (!forensics) return map;
    const sorted = [...forensics.clusters].sort(
      (a, b) => b.totalPct - a.totalPct || b.count - a.count || a.id - b.id,
    );
    sorted.forEach((cluster, index) => map.set(cluster.id, index + 1));
    return map;
  }, [forensics]);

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
              const isCreator = node.address === market?.maker;
              const isDelayed = node.roles.includes("delayed") || (node.slotDelta > 0 && node.slotDelta <= 8);
              const clusterNumber =
                node.clusterId !== null
                  ? (clusterNumberById.get(node.clusterId) ?? node.clusterId + 1)
                  : null;
              const roles = rolePieces(node, isCreator, clusterNumber);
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

                  <span className="flex min-w-0 items-center">
                    <button
                      type="button"
                      onClick={() => onPick(node.address)}
                      title={`${node.address}. Show its trades`}
                      className="h-[34px] min-w-0 truncate rounded-[8px] text-left font-mono text-[13px] text-white/85 transition-colors hover:text-white hover:underline focus-visible:-outline-offset-2"
                    >
                      {short(node.address, 4)}
                    </button>
                  </span>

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
                      : `+${node.slotDelta} ${node.slotDelta === 1 ? "slot" : "slots"}`}
                  </span>

                  <span className="truncate text-[13px] max-md:hidden">
                    {roles.length > 0 ? (
                      roles.map((piece, roleIdx) => (
                        <span key={piece.text}>
                          {roleIdx > 0 && <span className="mx-1 text-white/25">·</span>}
                          <span className={piece.tone}>{piece.text}</span>
                        </span>
                      ))
                    ) : (
                      <span className="text-white/40">Early</span>
                    )}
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
