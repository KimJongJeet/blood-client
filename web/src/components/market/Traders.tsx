"use client";

import { useMemo } from "react";
import type { ForensicsNode } from "@/lib/forensics-read";
import type { Market } from "@/lib/market";
import { amount, dollars, percent, price } from "@/lib/money";
import type { SafetyReport } from "@/lib/more";
import { useTraders } from "@/lib/traders";
import { Look, Wallet } from "./parts";

const COLUMNS =
  "grid items-center gap-x-2 px-3 sm:gap-x-3 sm:px-4 grid-cols-[24px_minmax(0,1fr)_74px_84px_34px] md:grid-cols-[36px_minmax(0,1.65fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_34px]";
const BLANK = Array.from({ length: 12 }, (_, i) => i);
const often = (n: number, what: string) => `${amount(n)} ${n === 1 ? what : `${what}s`}`;

type BareMark = { key: string; text: string; tone: string; title: string };

const FEED_MARK_META: Record<string, { text: string; tone: string; title: string }> = {
  sniper: { text: "SNIPER", tone: "text-accent", title: "Bought in the launch window" },
  insider: { text: "INSIDER", tone: "text-[#f59e0b]", title: "Linked to the creator" },
  influencer: { text: "KOL", tone: "text-[#e5d8cf]", title: "Widely followed wallet" },
};

function buildTraderMarks(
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
    if (mark === "topPnl") continue;
    if (mark === "sniper" && hasBundle) continue;
    if (mark === "insider" && hasSplit) continue;
    const meta = FEED_MARK_META[mark];
    if (meta && out.length < 4) {
      out.push({ key: `feed-${mark}`, ...meta });
    }
  }

  return out.slice(0, 4);
}

/** The wallets that made the most with the coin, with average execution levels and forensic marks. */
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
              const isCreator = one.address === market?.maker;
              const node = nodeByAddress.get(one.address);
              const clusterNum =
                node?.clusterId != null
                  ? (clusterNumberById.get(node.clusterId) ?? node.clusterId + 1)
                  : null;
              const forensicMarks = buildTraderMarks(
                node,
                clusterNum,
                isCreator ? undefined : one.marks,
              );
              const tone =
                one.gained > 0 ? "text-up" : one.gained < 0 ? "text-down" : "text-white/60";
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
                  <span className="flex min-w-0 items-center gap-2">
                    <Wallet
                      address={one.address}
                      name={one.name}
                      who={one.who}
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
                    top={`${one.gained > 0 ? "+" : ""}${dollars(one.gained)}`}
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
