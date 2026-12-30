import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { ForensicsCluster, ForensicsNode } from "../src/lib/forensics-read.ts";
import {
  computeWalletHoverStats,
  resolveWalletRoles,
  type WalletRoleId,
  type WalletTradeLike,
} from "../src/lib/wallet-roles.ts";

const WALLET_A = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const WALLET_B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const MAKER = "3yFwqXBfZY4jBVUafQ1YEXw189y2dN3V5KQq9uzBDy1E";

function makeNode(overrides: Partial<ForensicsNode> = {}): ForensicsNode {
  return {
    address: WALLET_A,
    pct: 1.2,
    roles: [],
    clusterId: null,
    funder: null,
    funderLabel: null,
    funderKind: null,
    fundedAt: null,
    slotDelta: null,
    buys: 1,
    receivedPct: 0,
    ...overrides,
  };
}

function makeCluster(overrides: Partial<ForensicsCluster> = {}): ForensicsCluster {
  return {
    id: 1,
    kind: "bundle",
    label: "Block-0 Bundle",
    root: MAKER,
    wallets: [WALLET_A, WALLET_B],
    totalPct: 19.54,
    count: 4,
    ...overrides,
  };
}

test("resolveWalletRoles enforces exact priority order and suppresses redundant lower-signal roles", () => {
  const node = makeNode({
    pct: 5.5,
    roles: ["creator", "bundler", "delayed", "sync", "hidden", "hop2", "bridge", "fresh"],
    clusterId: 1,
    slotDelta: 0,
    receivedPct: 2.345,
    funderKind: "mixer",
    funderLabel: "Privacy Cash",
    grandparentKind: "wallet",
    grandparentLabel: "Shared Root",
  });

  const resolved = resolveWalletRoles({
    address: WALLET_A,
    myWallet: WALLET_A,
    maker: WALLET_A,
    node,
    cluster: makeCluster(),
    clusterNumber: 1,
    feedMarks: ["sniper", "insider", "influencer", "topPnl"],
    tradeUsd: 2500,
  });

  const ids = resolved.map((badge) => badge.id);
  assert.deepEqual(ids, [
    "you",
    "dev",
    "block0",
    "hidden",
    "hop2",
    "mixer",
    "fresh",
    "whale",
    "kol",
    "topPnl",
  ]);

  // Verify strict ascending priority order
  for (let i = 1; i < resolved.length; i++) {
    assert.ok(resolved[i - 1].priority < resolved[i].priority);
  }

  // Verify exact labels, colors, and formatted shortDetails
  const byId = new Map(resolved.map((b) => [b.id, b]));
  assert.equal(byId.get("you")?.label, "Your Wallet");
  assert.equal(byId.get("you")?.color, "#f7f4f3");
  assert.equal(byId.get("dev")?.label, "Token Creator");
  assert.equal(byId.get("dev")?.color, "#ff4d5a");
  assert.equal(byId.get("block0")?.label, "Block-0 Bundler");
  assert.equal(byId.get("block0")?.shortDetail, "Slot +0");
  assert.equal(byId.get("hidden")?.shortDetail, "2.35% zero-buy");
  assert.equal(byId.get("hop2")?.shortDetail, "Via Shared Root");
  assert.equal(byId.get("mixer")?.shortDetail, "Privacy Cash");
  assert.equal(byId.get("fresh")?.shortDetail, "Funded <24h");
  assert.equal(byId.get("kol")?.label, "Influencer");
  assert.equal(byId.get("topPnl")?.label, "Top Trader");
});

test("resolveWalletRoles resolves delayed, sync, cluster, sniper, insider, bridge, and whale fallbacks accurately", () => {
  // Delayed bundler with slot delta suppresses sync and sniper
  const delayed = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ roles: ["delayed", "sync"], slotDelta: 3 }),
    feedMarks: ["sniper"],
  });
  assert.deepEqual(
    delayed.map((b) => [b.id, b.label, b.shortDetail]),
    [["delayed", "Delayed Bundler", "+3 slots"]],
  );

  // Delayed bundler without numeric slotDelta falls back to "Launch wave"
  const delayedNoDelta = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ roles: ["delayed"], slotDelta: null }),
  });
  assert.equal(delayedNoDelta[0]?.shortDetail, "Launch wave");

  // Sync wave bundler without block0/delayed keeps sniper allowed
  const syncAndSniper = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ roles: ["sync"] }),
    feedMarks: ["sniper"],
  });
  assert.deepEqual(
    syncAndSniper.map((b) => b.id),
    ["sync", "sniper"],
  );
  assert.equal(syncAndSniper[0]?.shortDetail, "Same-slot buy wave");

  // Cluster suppresses feed insider mark and formats cluster count + totalPct
  const clustered = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ clusterId: 2 }),
    cluster: makeCluster({ count: 6, totalPct: 14.26 }),
    clusterNumber: 2,
    feedMarks: ["insider"],
  });
  assert.deepEqual(
    clustered.map((b) => [b.id, b.label, b.shortDetail]),
    [["cluster", "Cluster #2", "6w · 14.3%"]],
  );

  // Linked cluster without clusterNumber uses generic label
  const linkedOnly = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ clusterId: 4 }),
  });
  assert.equal(linkedOnly[0]?.id, "cluster");
  assert.equal(linkedOnly[0]?.label, "Linked Cluster");
  assert.equal(linkedOnly[0]?.shortDetail, undefined);

  // Pure feed sniper + insider without forensics conflicts
  const feedOnly = resolveWalletRoles({
    address: WALLET_A,
    feedMarks: ["sniper", "insider"],
  });
  assert.deepEqual(
    feedOnly.map((b) => b.id),
    ["sniper", "insider"],
  );

  // Bridge funded via grandparent picks bridge label cleanly
  const bridged = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({
      funderKind: "wallet",
      funderLabel: null,
      grandparentKind: "bridge",
      grandparentLabel: "Relay Bridge",
    }),
  });
  assert.deepEqual(
    bridged.map((b) => [b.id, b.label, b.shortDetail]),
    [["bridge", "Bridge Funded", "Relay Bridge"]],
  );

  // Hub nodes with >= 3% are NOT marked as whale, while normal holders >= 3% are
  const hubNode = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ pct: 25, isHub: true }),
  });
  assert.equal(hubNode.length, 0);

  const whaleHolder = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ pct: 3.1, isHub: false }),
  });
  assert.deepEqual(
    whaleHolder.map((b) => b.id),
    ["whale"],
  );

  // Slot delta 0 triggers block0 for non-creator wallets, but never falsely flags the token creator alone
  const slotZero = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ slotDelta: 0 }),
  });
  assert.deepEqual(
    slotZero.map((b) => b.id),
    ["block0"],
  );

  const creatorSlotZero = resolveWalletRoles({
    address: MAKER,
    maker: MAKER,
    node: makeNode({ address: MAKER, roles: ["creator"], slotDelta: 0 }),
  });
  assert.deepEqual(
    creatorSlotZero.map((b) => b.id),
    ["dev"],
  );

  // Zero-buy transfer fallback shortDetail when receivedPct is 0
  const hiddenZero = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ roles: ["hidden"], receivedPct: 0 }),
  });
  assert.equal(hiddenZero[0]?.shortDetail, "Zero-buy transfer");
});

test("computeWalletHoverStats prefers traderRow when it covers >= feed trades and computes full snapshot", () => {
  const trades: WalletTradeLike[] = [
    { at: 1_730_000_200_000, buy: false, usd: 450, sol: 3, amount: 150_000, price: 0.003 },
    { at: 1_730_000_100_000, buy: true, usd: 300, sol: 2, amount: 200_000, price: 0.0015 },
  ];

  const stats = computeWalletHoverStats({
    trades,
    traderRow: {
      bought: 1500,
      boughtCoins: 1_000_000,
      buys: 5,
      sold: 900,
      soldCoins: 400_000,
      sells: 2,
      gained: 1200,
      gain: 80,
      holds: 600_000,
    },
    holderRow: {
      amount: 600_000,
      share: 6.0,
      gained: 1200,
      sol: 14.5,
    },
    node: makeNode({ pct: 6.0, fundedAt: 1_729_999_000, fundedSol: 2.0 }),
    priceUsd: 0.003,
    solUsd: 150,
    supply: 10_000_000,
  });

  assert.equal(stats.buys, 5);
  assert.equal(stats.sells, 2);
  assert.equal(stats.boughtUsd, 1500);
  assert.equal(stats.boughtSol, 10);
  assert.equal(stats.boughtTokens, 1_000_000);
  assert.equal(stats.soldUsd, 900);
  assert.equal(stats.soldSol, 6);
  assert.equal(stats.soldTokens, 400_000);
  assert.equal(stats.holdingTokens, 600_000);
  assert.equal(stats.holdingPct, 6.0);
  assert.equal(stats.holdingUsd, 1800);
  assert.equal(stats.holdingSol, 12);
  assert.equal(stats.pnlUsd, 1200);
  assert.equal(stats.pnlSol, 8);
  assert.equal(stats.pnlPct, 80);
  assert.equal(stats.remainingRatio, 0.6);
  assert.equal(stats.soldAll, false);
  assert.equal(stats.holderSinceMs, 1_730_000_100_000);
  assert.equal(stats.solBalance, 14.5);
});

test("computeWalletHoverStats aggregates live trades when newer trades exceed traderRow and detects soldAll", () => {
  const trades: WalletTradeLike[] = [
    { at: 1_730_000_050_000, buy: true, usd: 200, sol: null, amount: 100_000, price: 0.002 },
    { at: 1_730_000_090_000, buy: true, usd: 400, sol: 2.0, amount: 200_000, price: 0.002 },
    { at: 1_730_000_180_000, buy: false, usd: 900, sol: null, amount: 300_000, price: 0.003 },
  ];

  const stats = computeWalletHoverStats({
    trades,
    traderRow: {
      bought: 200,
      boughtCoins: 100_000,
      buys: 1,
      sold: 0,
      soldCoins: 0,
      sells: 0,
      gained: 0,
      gain: 0,
      holds: 100_000,
    },
    holderRow: {
      amount: 0,
      share: 0,
      gained: null,
      sol: 4.2,
    },
    priceUsd: 0.003,
    solUsd: 200,
    supply: 10_000_000,
  });

  assert.equal(stats.buys, 2);
  assert.equal(stats.sells, 1);
  assert.equal(stats.boughtUsd, 600);
  assert.equal(stats.boughtSol, 3); // 200/200 + 2.0
  assert.equal(stats.soldUsd, 900);
  assert.equal(stats.soldSol, 4.5); // 900/200
  assert.equal(stats.holdingTokens, 0);
  assert.equal(stats.holdingPct, 0);
  assert.equal(stats.holdingUsd, 0);
  assert.equal(stats.holdingSol, 0);
  assert.equal(stats.pnlUsd, 300);
  assert.equal(stats.pnlSol, 1.5);
  assert.equal(stats.pnlPct, 50);
  assert.equal(stats.remainingRatio, 0);
  assert.equal(stats.soldAll, true);
  assert.equal(stats.holderSinceMs, 1_730_000_050_000);
  assert.equal(stats.solBalance, 4.2);
});

test("computeWalletHoverStats does not reckon with a price that nobody knows", () => {
  const trades: WalletTradeLike[] = [
    { at: 1_730_000_050_000, buy: true, usd: 200, sol: 1, amount: 100_000, price: 0.002 },
    { at: 1_730_000_090_000, buy: false, usd: 150, sol: 0.5, amount: 50_000, price: 0.003 },
  ];
  const stats = (amount: number, solUsd: number | null) => computeWalletHoverStats({ trades, holderRow: { amount, share: null, gained: null, sol: null }, priceUsd: null, solUsd, supply: 10_000_000 });
  for (const solUsd of [200, null]) {
    const holds = stats(50_000, solUsd);
    assert.deepEqual([holds.holdingUsd, holds.pnlUsd, holds.pnlSol, holds.pnlPct], [null, null, null, null]);
    assert.deepEqual([stats(0, solUsd).pnlUsd, stats(0, solUsd).pnlPct], [-50, -25]);
  }
});

test("computeWalletHoverStats handles hidden-split zero-buy nodes and normalizes node fundedAt seconds to ms", () => {
  const stats = computeWalletHoverStats({
    trades: [],
    node: makeNode({
      pct: 4.5,
      roles: ["hidden"],
      buys: 0,
      receivedPct: 4.5,
      fundedAt: 1_730_000_000,
      fundedSol: 0.75,
    }),
    priceUsd: 0.01,
    solUsd: 150,
    supply: 1_000_000,
  });

  assert.equal(stats.buys, 0);
  assert.equal(stats.sells, 0);
  assert.equal(stats.holdingTokens, 45_000);
  assert.equal(stats.holdingPct, 4.5);
  assert.equal(stats.holdingUsd, 450);
  assert.equal(stats.holdingSol, 3);
  assert.equal(stats.pnlUsd, null);
  assert.equal(stats.pnlSol, null);
  assert.equal(stats.pnlPct, null);
  assert.equal(stats.remainingRatio, 1);
  assert.equal(stats.soldAll, false);
  assert.equal(stats.holderSinceMs, 1_730_000_000_000);
  assert.equal(stats.solBalance, null);
});

test("WalletRoleIcons.tsx exports all locked vector components, covers every WalletRoleId, uses useId(), and has zero native title attributes", () => {
  const source = readFileSync(
    new URL("../src/components/icons/WalletRoleIcons.tsx", import.meta.url),
    "utf8",
  );

  for (const symbol of [
    "BundlerMark",
    "DevMark",
    "SniperMark",
    "ClusterMark",
    "HiddenSplitMark",
    "FreshWalletMark",
    "MixerBridgeMark",
    "WhaleMark",
    "KolMark",
    "YouMark",
    "WalletRoleGlyph",
    "WalletRoleIcons",
  ]) {
    assert.ok(source.includes(`export function ${symbol}`), `WalletRoleIcons.tsx must export ${symbol}`);
  }

  const allRoles: WalletRoleId[] = [
    "you",
    "dev",
    "block0",
    "delayed",
    "sync",
    "hidden",
    "hop2",
    "cluster",
    "sniper",
    "insider",
    "fresh",
    "mixer",
    "bridge",
    "whale",
    "kol",
    "topPnl",
  ];
  for (const role of allRoles) {
    assert.ok(source.includes(`case "${role}":`), `WalletRoleGlyph must handle role "${role}"`);
  }

  // Unique SVG gradient IDs via useId(), no static gradient IDs
  assert.match(source, /useId\(/);
  assert.doesNotMatch(source, /<linearGradient[^>]*id=["'][^"']+["']/);

  // Zero native title attributes so browser tooltips never collide with the floating hover card
  assert.doesNotMatch(source, /\btitle\s*=/);
});
