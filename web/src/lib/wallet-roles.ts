import { MAYHEM_AGENT } from "./forensics/known.ts";
import type { ForensicsCluster, ForensicsNode } from "./forensics-read.ts";
import { profitOf, type Row, WHALE } from "./holders-read.ts";

// What a wallet stands out with, and what the card beside it says in figures. Nothing in here needs a browser, so the tests can run it.

export type WalletRoleId = "you" | "dev" | "block0" | "delayed" | "sync" | "hidden" | "hop2" | "cluster" | "sniper" | "insider" | "fresh" | "mixer" | "bridge" | "whale" | "kol" | "topPnl";

export interface WalletRoleBadge {
  id: WalletRoleId;
  label: string;
  shortDetail?: string;
  color: string;
  priority: number;
}

const finiteNumber = (value: number | null | undefined): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const positiveNumber = (value: number | null | undefined): number | null => (finiteNumber(value) ?? 0) > 0 ? value! : null;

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
 * What a wallet stands out with, the most important first. Whether it belongs to others is what the map says, and the number of its
 * group is the one that stands there. `feedMarks` are those of its trades and those that the list of the holders gives it.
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
  // It is nobody, however much it holds and however early it was there.
  if (address === MAYHEM_AGENT) return [];
  const roles = node?.roles ?? [];
  const marks = feedMarks ?? [];
  const badges = new Map<WalletRoleId, WalletRoleBadge>();

  const add = (badge: WalletRoleBadge) => {
    if (!badges.has(badge.id)) {
      badges.set(badge.id, badge);
    }
  };

  if (myWallet && address && address === myWallet) {
    add(makeBadge("you", "Your wallet", "#f7f4f3", 1));
  }

  const isCreator = Boolean((maker && address && address === maker) || roles.includes("creator") || marks.includes("dev"));
  if (isCreator) {
    add(makeBadge("dev", "Dev", "#ff4d5a", 2));
  }

  const slotDelta = finiteNumber(node?.slotDelta);
  const came = slotDelta === null ? undefined : slotDelta === 0 ? "Block 0" : `+${slotDelta} ${slotDelta === 1 ? "block" : "blocks"}`;
  const hasBlock0 = roles.includes("bundler");
  if (hasBlock0) {
    add(makeBadge("block0", "Bundled at the launch", "#ff5c39", 3, came));
  }

  const hasDelayed = !hasBlock0 && (roles.includes("delayed") || marks.includes("bundled"));
  if (hasDelayed) {
    add(makeBadge("delayed", "Bundled", "#f59e0b", 4, came));
  }

  if (!hasBlock0 && !hasDelayed && roles.includes("sync")) {
    add(makeBadge("sync", "Bought side by side", "#fb923c", 5, "In one block"));
  }

  const hasHidden = roles.includes("hidden");
  if (hasHidden) {
    const receivedPct = positiveNumber(node?.receivedPct);
    const detail = receivedPct !== null ? `${Number(receivedPct.toFixed(2))}% of the supply` : undefined;
    add(makeBadge("hidden", "Got coins without buying", "#fb923c", 6, detail));
  }

  const hasHop2 = roles.includes("hop2");
  if (hasHop2) {
    const detail = node?.grandparentLabel ? `Through ${node.grandparentLabel}` : undefined;
    add(makeBadge("hop2", "Paid by the same wallet", "#ff4d5a", 7, detail));
  }

  const hasCluster =
    !hasHop2 && (cluster != null || clusterNumber != null || node?.clusterId != null || marks.includes("linked"));
  if (hasCluster) {
    const label = clusterNumber != null ? `Group ${clusterNumber}` : "Linked";
    const detail = cluster ? `${cluster.count} wallets, ${Number(cluster.totalPct.toFixed(1))}%` : undefined;
    add(makeBadge("cluster", label, "#f59e0b", 8, detail));
  }

  // Whoever was there in the first block and with nobody else was quick, and no bundle.
  if (!hasBlock0 && !hasDelayed && (marks.includes("sniper") || (!isCreator && slotDelta === 0))) {
    add(makeBadge("sniper", "Sniper", "#facc15", 9, came));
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
    add(makeBadge("mixer", "Paid by a mixer", "#e5d8cf", 11, detail));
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
    add(makeBadge("bridge", "Paid over a bridge", "#d6d3d1", 12, detail));
  }

  if (roles.includes("fresh") || marks.includes("fresh")) {
    add(makeBadge("fresh", "New wallet", "#34d399", 13, "First SOL within a day"));
  }

  const validTradeUsd = finiteNumber(tradeUsd);
  const validNodePct = finiteNumber(node?.pct);
  if (
    marks.includes("whale") ||
    (validTradeUsd !== null && validTradeUsd >= 1000) ||
    (node != null && validNodePct !== null && validNodePct >= WHALE && !node.isHub)
  ) {
    add(makeBadge("whale", "Whale", "#d6d3d1", 14));
  }

  if (marks.includes("influencer")) {
    add(makeBadge("kol", "Influencer", "#e5d8cf", 15));
  }

  if (marks.includes("topPnl")) {
    add(makeBadge("topPnl", "Top trader", "#46c988", 16));
  }

  return [...badges.values()].sort((a, b) => a.priority - b.priority);
}

/** A sum in dollars, and in SOL if somebody can tell. */
export type Sum = { usd: number; sol: number | null };
/** What the card of a wallet says in figures. What nobody knows is null. */
export type Figures = {
  bought: Sum | null;
  sold: Sum | null;
  profit: (Sum & { percent: number | null }) | null;
  worth: Sum | null;
  /** Percent of the supply. */
  share: number;
  /** How much of all that it ever had is still there, 1 is all of it. */
  left: number | null;
  /** Not all of its trades are on the tape, so what was paid in SOL is what it would be by today's price. */
  today: boolean;
};

/** `row` is the one that the list has of the wallet, so the card and the list say the same, and `trades` are those that are on the tape. */
export function figuresOf({ row, trades, price, solUsd, supply }: {
  row: Pick<Row, "coins" | "did">;
  trades: readonly { buy: boolean; sol: number | null }[];
  price: number | null;
  solUsd: number | null;
  supply: number;
}): Figures {
  const { coins, did } = row;
  const inSol = (usd: number) => (positiveNumber(solUsd) ? usd / solUsd! : null);
  let today = false;
  const sumOf = (buy: boolean, usd: number | null | undefined, times: number | null | undefined): Sum | null => {
    if (usd == null || times == null) return null;
    const some = trades.filter((one) => one.buy === buy);
    if (some.length === times && some.every(({ sol }) => sol !== null)) return { usd, sol: some.reduce((sum, { sol }) => sum + sol!, 0) };
    today = true;
    return { usd, sol: inSol(usd) };
  };
  const [bought, sold] = [sumOf(true, did?.paid, did?.buys), sumOf(false, did?.got, did?.sells)];
  const made = profitOf(row, price, supply);
  const had = did && did.bought !== null ? Math.max(did.bought + (did.received ?? 0), coins + (did.sold ?? 0)) : 0;
  return {
    bought,
    sold,
    profit: made?.all == null ? null : { usd: made.all, sol: inSol(made.all), percent: made.percent },
    worth: price === null ? null : { usd: coins * price, sol: inSol(coins * price) },
    share: (coins / supply) * 100,
    left: had ? Math.min(coins / had, 1) : null,
    today,
  };
}
