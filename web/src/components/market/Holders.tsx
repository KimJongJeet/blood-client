"use client";

import { useMemo } from "react";
import type { ForensicsNode } from "@/lib/forensics-read";
import { type Holder, useHolders } from "@/lib/holders";
import type { Market } from "@/lib/market";
import { amount, dollars, percent } from "@/lib/money";
import type { SafetyReport } from "@/lib/more";
import { INK } from "@/lib/pixels";
import { Look, Wallet } from "./parts";

const COLUMNS =
  "grid items-center gap-x-2 px-3 sm:gap-x-3 sm:px-4 grid-cols-[24px_minmax(0,1fr)_56px_62px_34px] md:grid-cols-[36px_minmax(0,1.75fr)_64px_minmax(0,.65fr)_78px_78px_84px_66px_34px]";
const BLANK = Array.from({ length: 12 }, (_, i) => i);

type BareMark = { key: string; text: string; tone: string; title: string };

const FEED_MARK_META: Record<string, { text: string; tone: string; title: string }> = {
  sniper: { text: "SNIPER", tone: "text-accent", title: "Bought in the launch window" },
  insider: { text: "INSIDER", tone: "text-[#f59e0b]", title: "Linked to the creator" },
  influencer: { text: "KOL", tone: "text-[#e5d8cf]", title: "Widely followed wallet" },
  topPnl: { text: "TOP", tone: "text-up", title: "Top realized profit on this coin" },
};

function buildForensicsMarks(
  node: ForensicsNode | undefined,
  clusterNumber: number | null,
  feedMarks: string[] | undefined,
): BareMark[] {
  const out: BareMark[] = [];
  let hasBundle = false;
  let hasSplit = false;

  if (node) {
    if (node.roles.includes("bundler") || node.slotDelta === 0) {
      hasBundle = true;
      out.push({
        key: "b0",
        text: "B0",
        tone: "text-accent font-semibold",
        title: "Block-0 launch bundler",
      });
    } else if (node.roles.includes("delayed")) {
      hasBundle = true;
      out.push({
        key: "del",
        text: node.slotDelta !== null ? `+${node.slotDelta}S` : "DEL",
        tone: "text-[#f59e0b]",
        title:
          node.slotDelta !== null
            ? `Delayed launch bundler (+${node.slotDelta} slots)`
            : "Delayed launch bundler",
      });
    }

    if (node.roles.includes("hidden")) {
      hasSplit = true;
      out.push({
        key: "split",
        text: "SPLIT",
        tone: "text-[#f59e0b] font-semibold",
        title: "Hidden transfer split — received supply with zero buys",
      });
    }

    if (clusterNumber !== null) {
      out.push({
        key: `c-${clusterNumber}`,
        text: `C#${clusterNumber}`,
        tone: "text-[#f59e0b]",
        title: `Linked wallet cluster #${clusterNumber}`,
      });
    }

    if (node.roles.includes("fresh")) {
      out.push({
        key: "fresh",
        text: "FRESH",
        tone: "text-[#e5d8cf]",
        title: "Fresh wallet funded within 24h of launch",
      });
    }

    if (node.funderLabel) {
      out.push({
        key: `funder-${node.funderLabel}`,
        text: node.funderLabel,
        tone:
          node.funderKind === "mixer" || node.funderKind === "bridge"
            ? "text-[#e5d8cf]"
            : "text-white/55",
        title: `Funded via ${node.funderLabel}${node.funderKind ? ` (${node.funderKind})` : ""}`,
      });
    }
  }

  for (const mark of feedMarks ?? []) {
    if (mark === "sniper" && hasBundle) continue;
    if (mark === "insider" && hasSplit) continue;
    const meta = FEED_MARK_META[mark];
    if (meta && out.length < 4) {
      out.push({ key: `feed-${mark}`, ...meta });
    }
  }

  return out.slice(0, 4);
}

/** The largest wallets that hold the coin, enriched with bare on-chain forensic context. */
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
  const most = Math.max(...(holders ?? []).map(({ share }) => share ?? 0), 0.0001);

  const { nodeByAddress, clusterNumberById } = useMemo(() => {
    const nodes = new Map<string, ForensicsNode>();
    const clusterNums = new Map<number, number>();
    const forensics = safety?.forensics;
    if (forensics) {
      for (const node of forensics.nodes) nodes.set(node.address, node);
      const sorted = [...forensics.clusters].sort(
        (a, b) => b.totalPct - a.totalPct || b.count - a.count || a.id - b.id,
      );
      sorted.forEach((cluster, idx) => clusterNums.set(cluster.id, idx + 1));
    }
    return { nodeByAddress: nodes, clusterNumberById: clusterNums };
  }, [safety]);

  return (
    <div className="relative min-h-0 flex-1 basis-0 overflow-y-auto [scrollbar-width:thin]">
      <Spread holders={holders} />
      <div
        className={`${COLUMNS} sticky top-0 z-10 h-10 border-y border-white/10 bg-[#161618] text-[14px] text-white/60`}
      >
        <span>#</span>
        <span>Wallet</span>
        <span className="text-right">Share</span>
        <span className="max-md:hidden" />
        <span className="text-right max-md:hidden">Coins</span>
        <span className="text-right">Worth</span>
        <span className="text-right max-md:hidden">Made</span>
        <span className="text-right max-md:hidden">SOL</span>
        <span />
      </div>
      <ol>
        {holders
          ? holders.map(({ address, amount: held, share, name, who, marks, gained, sol }, i) => {
              const isCreator = address === market?.maker;
              const node = nodeByAddress.get(address);
              const clusterNum =
                node?.clusterId != null
                  ? (clusterNumberById.get(node.clusterId) ?? node.clusterId + 1)
                  : null;
              const forensicMarks = buildForensicsMarks(
                node,
                clusterNum,
                isCreator ? undefined : marks,
              );

              return (
                <li
                  key={address}
                  className={`${COLUMNS} h-10 border-b border-white/[0.06] text-[15px] tabular-nums transition-colors hover:bg-white/[0.05]`}
                >
                  <span className="text-white/50">{i + 1}</span>
                  <span className="flex min-w-0 items-center gap-2">
                    <Wallet
                      address={address}
                      name={name}
                      who={who}
                      creator={false}
                      onPick={onPick}
                    />
                    {isCreator && (
                      <span
                        title="Token creator wallet"
                        className="shrink-0 font-mono text-[11px] font-semibold uppercase tracking-[0.03em] text-accent"
                      >
                        DEV
                      </span>
                    )}
                    {forensicMarks.length > 0 && (
                      <span className="flex min-w-0 items-center gap-1.5 overflow-hidden max-lg:hidden">
                        {forensicMarks.map((mark) => (
                          <span
                            key={mark.key}
                            title={mark.title}
                            className={`shrink-0 truncate font-mono text-[11px] tracking-[0.02em] ${mark.tone}`}
                          >
                            {mark.text}
                          </span>
                        ))}
                      </span>
                    )}
                  </span>
                  <span className="text-right font-semibold">{percent(share, false)}</span>
                  <span aria-hidden className="h-[6px] bg-white/[0.07] max-md:hidden">
                    <span
                      className="block h-full bg-blood"
                      style={{ width: `${((share ?? 0) / most) * 100}%` }}
                    />
                  </span>
                  <span className="truncate text-right max-md:hidden">{amount(held)}</span>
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
                  <Look at={address} />
                </li>
              );
            })
          : BLANK.map((i) => (
              <li
                key={i}
                className={`${COLUMNS} h-10 border-b border-white/[0.06] text-[15px] text-white/25`}
              >
                <span>{i + 1}</span>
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
        <p className="px-6 py-14 text-center text-[16px] text-white/65">Nobody holds it yet.</p>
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
    ["11 to 50", sum(wallets.slice(10, 50)), INK[9]],
    ["51 to 100", sum(wallets.slice(50)), INK[10]],
  ];
  const parts: typeof named = [
    ...named,
    ["Everyone else", Math.max(100 - named.reduce((all, [, share]) => all + share, 0), 0), INK[12]],
  ];
  return (
    <div className="px-3 pb-3.5 pt-3.5 sm:px-4">
      <div aria-hidden className="flex h-[14px] gap-[3px]">
        {known ? (
          parts.map(
            ([name, share, ink]) =>
              share > 0.05 && (
                <span
                  key={name}
                  className="min-w-[3px] transition-[flex-grow] duration-500"
                  style={{ flexGrow: share, flexBasis: 0, background: ink }}
                />
              ),
          )
        ) : (
          <span className="flex-1 bg-white/10" />
        )}
      </div>
      <dl className="mt-2.5 flex flex-wrap gap-x-6 gap-y-1.5 text-[14px]">
        {parts.map(([name, share, ink]) => (
          <div key={name} className="flex items-center gap-2">
            <dt className="flex items-center gap-2 text-white/60">
              <span aria-hidden className="size-[10px]" style={{ background: ink }} />
              {name}
            </dt>
            <dd className="font-semibold tabular-nums">
              {known ? percent(share, false) : <span className="font-normal text-white/35">-</span>}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
