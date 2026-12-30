// Pure wallet role resolution and hover-card statistics calculation for terminal trade, holder, and trader rows.
// Kept React-free so Node unit tests can import and verify every rule directly.

import type { ForensicsCluster, ForensicsNode } from "./forensics-read.ts";

export type WalletRoleId =
  | "you"
  | "dev"
  | "block0"
  | "delayed"
  | "sync"
  | "hidden"
  | "hop2"
  | "cluster"
  | "sniper"
  | "insider"
  | "fresh"
  | "mixer"
  | "bridge"
  | "whale"
  | "kol"
  | "topPnl";

export interface WalletRoleBadge {
  id: WalletRoleId;
  label: string;
  shortDetail?: string;
  color: string;
  priority: number;
}

export interface WalletTradeLike {
  at: number;
  buy: boolean;
  usd: number;
  sol: number | null;
  amount: number;
  price: number;
}

export interface WalletStatsSnapshot {
  boughtSol: number;
  boughtUsd: number;
  boughtTokens: number;
  buys: number;
  soldSol: number;
  soldUsd: number;
  soldTokens: number;
  sells: number;
  pnlSol: number | null;
  pnlUsd: number | null;
  pnlPct: number | null;
  holdingTokens: number;
  holdingPct: number | null;
  holdingUsd: number | null;
  holdingSol: number | null;
  remainingRatio: number | null;
  soldAll: boolean;
  holderSinceMs: number | null;
  solBalance: number | null;
}

function finiteNumber(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function positiveNumber(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function nonNegativeNumber(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function toUnixMs(value: number | null | undefined): number | null {
  const positive = positiveNumber(value);
  if (positive === null) return null;
  return positive < 1e12 ? Math.round(positive * 1000) : Math.round(positive);
}

function makeBadge(
  id: WalletRoleId,
  label: string,
  color: string,
  priority: number,
  shortDetail?: string,
): WalletRoleBadge {
  return shortDetail !== undefined && shortDetail.length > 0
    ? { id, label, shortDetail, color, priority }
    : { id, label, color, priority };
}

/**
 * Resolves a wallet's prioritized, deduplicated forensic and activity role badges.
 * Higher-signal on-chain evidence (block-0 bundles, delayed waves, hidden splits, 2-hop sybil trees)
 * takes precedence and suppresses redundant lower-signal feed marks.
 */
export function resolveWalletRoles(input: {
  address: string;
  myWallet?: string | null;
  maker?: string | null;
  node?: ForensicsNode | null;
  cluster?: ForensicsCluster | null;
  clusterNumber?: number | null;
  feedMarks?: string[] | null;
  tradeUsd?: number | null;
}): WalletRoleBadge[] {
  const { address, myWallet, maker, node, cluster, clusterNumber, feedMarks, tradeUsd } = input;
  const roles = node?.roles ?? [];
  const marks = feedMarks ?? [];
  const badges = new Map<WalletRoleId, WalletRoleBadge>();

  const add = (badge: WalletRoleBadge) => {
    if (!badges.has(badge.id)) {
      badges.set(badge.id, badge);
    }
  };

  if (myWallet && address && address === myWallet) {
    add(makeBadge("you", "Your Wallet", "#f7f4f3", 1));
  }

  const isCreator = Boolean((maker && address && address === maker) || roles.includes("creator"));
  if (isCreator) {
    add(makeBadge("dev", "Token Creator", "#ff4d5a", 2));
  }

  const hasBlock0 = roles.includes("bundler") || (!isCreator && node?.slotDelta === 0);
  if (hasBlock0) {
    add(makeBadge("block0", "Block-0 Bundler", "#ff5c39", 3, "Slot +0"));
  }

  const hasDelayed = !hasBlock0 && roles.includes("delayed");
  if (hasDelayed) {
    const slotDelta = finiteNumber(node?.slotDelta);
    const detail = slotDelta !== null ? `+${slotDelta} slots` : "Launch wave";
    add(makeBadge("delayed", "Delayed Bundler", "#f59e0b", 4, detail));
  }

  if (!hasBlock0 && !hasDelayed && roles.includes("sync")) {
    add(makeBadge("sync", "Sync Wave Bundler", "#fb923c", 5, "Same-slot buy wave"));
  }

  const hasHidden = roles.includes("hidden");
  if (hasHidden) {
    const receivedPct = positiveNumber(node?.receivedPct);
    const detail =
      receivedPct !== null ? `${Number(receivedPct.toFixed(2))}% zero-buy` : "Zero-buy transfer";
    add(makeBadge("hidden", "Hidden Split", "#fb923c", 6, detail));
  }

  const hasHop2 = roles.includes("hop2");
  if (hasHop2) {
    const detail = node?.grandparentLabel ? `Via ${node.grandparentLabel}` : "Shared grandparent";
    add(makeBadge("hop2", "2-Hop Sybil Tree", "#ff4d5a", 7, detail));
  }

  const hasCluster =
    !hasHop2 && (cluster != null || clusterNumber != null || node?.clusterId != null);
  if (hasCluster) {
    const label = clusterNumber != null ? `Cluster #${clusterNumber}` : "Linked Cluster";
    const detail = cluster
      ? `${cluster.count}w · ${Number(cluster.totalPct.toFixed(1))}%`
      : undefined;
    add(makeBadge("cluster", label, "#f59e0b", 8, detail));
  }

  if (!hasBlock0 && !hasDelayed && marks.includes("sniper")) {
    add(makeBadge("sniper", "Launch Sniper", "#facc15", 9));
  }

  if (!hasHidden && !hasHop2 && !hasCluster && marks.includes("insider")) {
    add(makeBadge("insider", "Insider", "#f59e0b", 10));
  }

  const hasMixer = node?.funderKind === "mixer" || node?.grandparentKind === "mixer";
  if (hasMixer) {
    const detail =
      (node?.funderKind === "mixer" ? node.funderLabel : null) ??
      (node?.grandparentKind === "mixer" ? node.grandparentLabel : null) ??
      node?.funderLabel ??
      node?.grandparentLabel ??
      undefined;
    add(makeBadge("mixer", "Mixer Funded", "#e5d8cf", 11, detail));
  }

  if (
    !hasMixer &&
    (roles.includes("bridge") || node?.funderKind === "bridge" || node?.grandparentKind === "bridge")
  ) {
    const detail =
      (node?.funderKind === "bridge" ? node.funderLabel : null) ??
      (node?.grandparentKind === "bridge" ? node.grandparentLabel : null) ??
      node?.funderLabel ??
      node?.grandparentLabel ??
      undefined;
    add(makeBadge("bridge", "Bridge Funded", "#d6d3d1", 12, detail));
  }

  if (roles.includes("fresh")) {
    add(makeBadge("fresh", "Fresh Wallet", "#34d399", 13, "Funded <24h"));
  }

  const validTradeUsd = finiteNumber(tradeUsd);
  const validNodePct = finiteNumber(node?.pct);
  if (
    (validTradeUsd !== null && validTradeUsd >= 1000) ||
    (node != null && validNodePct !== null && validNodePct >= 3 && !node.isHub)
  ) {
    add(makeBadge("whale", "Whale", "#d6d3d1", 14));
  }

  if (marks.includes("influencer")) {
    add(makeBadge("kol", "Influencer", "#e5d8cf", 15));
  }

  if (marks.includes("topPnl")) {
    add(makeBadge("topPnl", "Top Trader", "#46c988", 16));
  }

  return [...badges.values()].sort((a, b) => a.priority - b.priority);
}

/**
 * Computes a unified wallet trade, PnL, and holdings snapshot for the floating Wallet Inspector card
 * by merging live wallet trade history, full-lifecycle trader aggregates, holder balances, and forensics nodes.
 */
export function computeWalletHoverStats(input: {
  trades: readonly WalletTradeLike[];
  traderRow?: {
    bought: number;
    boughtCoins: number;
    buys: number;
    sold: number;
    soldCoins: number;
    sells: number;
    gained: number | null;
    gain: number | null;
    holds: number;
  } | null;
  holderRow?: {
    amount: number;
    share: number | null;
    gained: number | null;
    sol: number | null;
  } | null;
  node?: ForensicsNode | null;
  priceUsd?: number | null;
  solUsd?: number | null;
  supply?: number | null;
}): WalletStatsSnapshot {
  const { trades, traderRow, holderRow, node } = input;
  const validPriceUsd = positiveNumber(input.priceUsd);
  const validSolUsd = positiveNumber(input.solUsd);
  const validSupply = positiveNumber(input.supply);

  let tradeBuys = 0;
  let tradeSells = 0;
  let tradeBoughtUsd = 0;
  let tradeSoldUsd = 0;
  let tradeBoughtSol = 0;
  let tradeSoldSol = 0;
  let tradeBoughtTokens = 0;
  let tradeSoldTokens = 0;
  let earliestTradeMs: number | null = null;

  for (const trade of trades) {
    const usd = nonNegativeNumber(trade.usd);
    const rawSol = finiteNumber(trade.sol);
    const sol =
      rawSol !== null ? Math.max(0, rawSol) : validSolUsd !== null ? usd / validSolUsd : 0;
    const amount = nonNegativeNumber(trade.amount);

    if (trade.buy) {
      tradeBuys += 1;
      tradeBoughtUsd += usd;
      tradeBoughtSol += sol;
      tradeBoughtTokens += amount;
    } else {
      tradeSells += 1;
      tradeSoldUsd += usd;
      tradeSoldSol += sol;
      tradeSoldTokens += amount;
    }

    const tradeMs = toUnixMs(trade.at);
    if (tradeMs !== null && (earliestTradeMs === null || tradeMs < earliestTradeMs)) {
      earliestTradeMs = tradeMs;
    }
  }

  const traderBuys = traderRow ? nonNegativeNumber(traderRow.buys) : 0;
  const traderSells = traderRow ? nonNegativeNumber(traderRow.sells) : 0;
  const traderTradeCount = traderBuys + traderSells;
  const useTraderRow = traderRow != null && traderTradeCount >= trades.length;

  let buys: number;
  let sells: number;
  let boughtUsd: number;
  let soldUsd: number;
  let boughtSol: number;
  let soldSol: number;
  let boughtTokens: number;
  let soldTokens: number;

  if (useTraderRow) {
    buys = traderBuys;
    sells = traderSells;
    boughtUsd = nonNegativeNumber(traderRow.bought);
    soldUsd = nonNegativeNumber(traderRow.sold);
    boughtTokens = nonNegativeNumber(traderRow.boughtCoins);
    soldTokens = nonNegativeNumber(traderRow.soldCoins);
    boughtSol =
      validSolUsd !== null
        ? boughtUsd / validSolUsd
        : traderTradeCount === trades.length
          ? tradeBoughtSol
          : 0;
    soldSol =
      validSolUsd !== null
        ? soldUsd / validSolUsd
        : traderTradeCount === trades.length
          ? tradeSoldSol
          : 0;
  } else {
    buys = tradeBuys;
    sells = tradeSells;
    boughtUsd = tradeBoughtUsd;
    soldUsd = tradeSoldUsd;
    boughtSol = tradeBoughtSol;
    soldSol = tradeSoldSol;
    boughtTokens = tradeBoughtTokens;
    soldTokens = tradeSoldTokens;
  }

  const holderAmount = finiteNumber(holderRow?.amount);
  const traderHolds = finiteNumber(traderRow?.holds);
  const nodePct = finiteNumber(node?.pct);
  const nodeTokens =
    node != null && validSupply !== null && nodePct !== null
      ? Math.max(0, (nodePct / 100) * validSupply)
      : null;

  const holdingTokens =
    holderAmount !== null
      ? Math.max(0, holderAmount)
      : traderHolds !== null
        ? Math.max(0, traderHolds)
        : nodeTokens !== null
          ? nodeTokens
          : Math.max(0, boughtTokens - soldTokens);

  const holderShare = finiteNumber(holderRow?.share);
  const holdingPct =
    holderShare !== null
      ? Math.min(100, Math.max(0, holderShare))
      : nodePct !== null
        ? Math.min(100, Math.max(0, nodePct))
        : validSupply !== null
          ? Math.min(100, Math.max(0, (holdingTokens / validSupply) * 100))
          : null;

  // What is held is worth nothing if there is nothing, and nobody knows how much without a price.
  const holdingUsd = validPriceUsd !== null ? holdingTokens * validPriceUsd : null;
  const holdingSol =
    validSolUsd !== null && holdingUsd !== null ? holdingUsd / validSolUsd : null;
  const [restUsd, restSol] = [holdingUsd, holdingSol].map((rest) => rest ?? (holdingTokens > 0 ? null : 0));

  const traderGained = finiteNumber(traderRow?.gained);
  const holderGained = finiteNumber(holderRow?.gained);
  const hasTradePnl =
    (useTraderRow && traderGained !== null) ||
    (trades.length === 0 && traderRow == null && holderGained !== null) ||
    buys > 0 ||
    sells > 0;

  const pnlUsd = !hasTradePnl
    ? null
    : useTraderRow && traderGained !== null
      ? traderGained
      : trades.length === 0 && traderRow == null && holderGained !== null
        ? holderGained
        : restUsd === null
          ? null
          : soldUsd + restUsd - boughtUsd;

  const pnlSol =
    pnlUsd === null
      ? null
      : validSolUsd !== null
        ? pnlUsd / validSolUsd
        : restSol === null
          ? null
          : soldSol + restSol - boughtSol;

  const traderGain = finiteNumber(traderRow?.gain);
  const pnlPct =
    pnlUsd !== null && boughtUsd > 0 ? (pnlUsd / boughtUsd) * 100 : pnlUsd !== null ? traderGain : null;

  const acquiredTokens = Math.max(boughtTokens, holdingTokens + soldTokens);
  const remainingRatio =
    acquiredTokens > 0 ? Math.min(1, Math.max(0, holdingTokens / acquiredTokens)) : null;

  const soldAll =
    sells > 0 && holdingTokens <= 1e-6 && (holdingPct === null || holdingPct < 0.0001);

  const holderSinceMs = earliestTradeMs ?? toUnixMs(node?.fundedAt);
  // Only report real live wallet SOL balance from holder data; never mislabel historical fundedSol as live balance.
  const solBalance = finiteNumber(holderRow?.sol);

  return {
    boughtSol,
    boughtUsd,
    boughtTokens,
    buys,
    soldSol,
    soldUsd,
    soldTokens,
    sells,
    pnlSol,
    pnlUsd,
    pnlPct,
    holdingTokens,
    holdingPct,
    holdingUsd,
    holdingSol,
    remainingRatio,
    soldAll,
    holderSinceMs,
    solBalance,
  };
}
