import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MAYHEM_AGENT } from "../src/lib/forensics/known.ts";
import type { ForensicsCluster, ForensicsNode } from "../src/lib/forensics-read.ts";
import type { Did } from "../src/lib/holders-read.ts";
import { figuresOf, resolveWalletRoles, type WalletRoleId } from "../src/lib/wallet-roles.ts";

const WALLET_A = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const WALLET_B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const MAKER = "3yFwqXBfZY4jBVUafQ1YEXw189y2dN3V5KQq9uzBDy1E";

function makeNode(overrides: Partial<ForensicsNode> = {}): ForensicsNode {
  return {
    address: WALLET_A,
    pct: 0.8,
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
  assert.equal(byId.get("you")?.label, "Your wallet");
  assert.equal(byId.get("you")?.color, "#f7f4f3");
  assert.equal(byId.get("dev")?.label, "Dev");
  assert.equal(byId.get("dev")?.color, "#ff4d5a");
  assert.equal(byId.get("block0")?.label, "Bundled at the launch");
  assert.equal(byId.get("block0")?.shortDetail, "Block 0");
  assert.equal(byId.get("hidden")?.shortDetail, "2.35% of the supply");
  assert.equal(byId.get("hop2")?.shortDetail, "Through Shared Root");
  assert.equal(byId.get("mixer")?.shortDetail, "Privacy Cash");
  assert.equal(byId.get("fresh")?.shortDetail, "First SOL within a day");
  assert.equal(byId.get("kol")?.label, "Influencer");
  assert.equal(byId.get("topPnl")?.label, "Top trader");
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
    [["delayed", "Bundled", "+3 blocks"]],
  );

  // Without a slot nothing is said about when
  const delayedNoDelta = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ roles: ["delayed"], slotDelta: null }),
  });
  assert.deepEqual([delayedNoDelta[0]?.id, delayedNoDelta[0]?.shortDetail], ["delayed", undefined]);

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
  assert.equal(syncAndSniper[0]?.shortDetail, "In one block");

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
    [["cluster", "Group 2", "6 wallets, 14.3%"]],
  );

  // Linked cluster without clusterNumber uses generic label
  const linkedOnly = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ clusterId: 4 }),
  });
  assert.equal(linkedOnly[0]?.id, "cluster");
  assert.equal(linkedOnly[0]?.label, "Linked");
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
    [["bridge", "Paid over a bridge", "Relay Bridge"]],
  );

  // A hub is no whale, and everybody else is one from a percent of the supply on, as in the list
  const hubNode = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ pct: 25, isHub: true }),
  });
  assert.equal(hubNode.length, 0);

  const whaleHolder = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ pct: 1, isHub: false }),
  });
  assert.deepEqual(
    whaleHolder.map((b) => b.id),
    ["whale"],
  );

  // Whoever was there in the first block with nobody else is a sniper and no bundle, and the creator is neither
  const slotZero = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ slotDelta: 0 }),
  });
  assert.deepEqual(
    slotZero.map((b) => b.id),
    ["sniper"],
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

  // How much it got is not said if nobody knows
  const hiddenZero = resolveWalletRoles({
    address: WALLET_A,
    node: makeNode({ roles: ["hidden"], receivedPct: 0 }),
  });
  assert.deepEqual([hiddenZero[0]?.id, hiddenZero[0]?.shortDetail], ["hidden", undefined]);
});

const books = (some: Partial<Did> = {}): Did => ({ buys: 2, sells: 1, bought: 1_000_000, sold: 400_000, paid: 300, got: 200, part: false, entry: 3_000, realized: 80, first: null, last: null, tx: null, slot: null, received: 0, ...some });
const SUPPLY = 10_000_000;
const TRADES = [{ buy: false, sol: 1.5 }, { buy: true, sol: 1 }, { buy: true, sol: 1.25 }];

test("the card says what the list says, in dollars and in SOL", () => {
  const { bought, sold, profit, worth, share, left, today } = figuresOf({ row: { coins: 600_000, did: books() }, trades: TRADES, price: 0.0005, solUsd: 200, supply: SUPPLY });
  // All of its trades are on the tape, so the SOL are those that it paid.
  assert.deepEqual([bought, sold, today], [{ usd: 300, sol: 2.25 }, { usd: 200, sol: 1.5 }, false]);
  assert.deepEqual([profit?.usd, profit?.sol, profit?.percent].map((n) => Math.round(n! * 100) / 100), [200, 1, 66.67]);
  assert.deepEqual([worth, share, left], [{ usd: 300, sol: 1.5 }, 6, 0.6]);
});

test("where a trade is missing on the tape, the SOL are those of today", () => {
  const { bought, sold, today } = figuresOf({ row: { coins: 600_000, did: books() }, trades: TRADES.slice(0, 2), price: 0.0005, solUsd: 200, supply: SUPPLY });
  assert.deepEqual([bought, sold, today], [{ usd: 300, sol: 1.5 }, { usd: 200, sol: 1.5 }, true]);
});

test("what nobody knows about a wallet stays open, and coins that it got count to all that it had", () => {
  const nothing = figuresOf({ row: { coins: 600_000, did: null }, trades: TRADES, price: null, solUsd: null, supply: SUPPLY });
  assert.deepEqual(nothing, { bought: null, sold: null, profit: null, worth: null, share: 6, left: null, today: false });
  const dollars = figuresOf({ row: { coins: 600_000, did: books() }, trades: [], price: null, solUsd: null, supply: SUPPLY });
  assert.deepEqual([dollars.bought, dollars.profit, dollars.worth], [{ usd: 300, sol: null }, null, null]);
  const given = figuresOf({ row: { coins: 500_000, did: books({ buys: 0, sells: 0, bought: 0, sold: 0, paid: 0, got: 0, entry: null, realized: null, received: 1_000_000 }) }, trades: [], price: 0.0005, solUsd: 200, supply: SUPPLY });
  assert.deepEqual([given.profit, given.left], [null, 0.5]);
});

test("pump.fun's agent is nobody, however much it holds", () => {
  assert.deepEqual(resolveWalletRoles({ address: MAYHEM_AGENT, node: makeNode({ address: MAYHEM_AGENT, pct: 69 }), feedMarks: ["sniper", "whale"], tradeUsd: 5_000 }), []);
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
