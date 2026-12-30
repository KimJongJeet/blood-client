import assert from "node:assert/strict";
import { test } from "node:test";
import { computeHoldersBenchmarks, computeWalletPosition } from "../src/lib/position.ts";
import type { Trader } from "../src/lib/traders.ts";
import type { Trade } from "../src/lib/trades.ts";

function makeTrade(overrides: Partial<Trade> & { buy: boolean; usd: number; amount: number }): Trade {
  return {
    id: overrides.id ?? "100000000001",
    tx: overrides.tx ?? "sig",
    at: overrides.at ?? 1_700_000_000_000,
    buy: overrides.buy,
    usd: overrides.usd,
    sol: overrides.sol !== undefined ? overrides.sol : null,
    amount: overrides.amount,
    price: overrides.price ?? (overrides.amount > 0 ? overrides.usd / overrides.amount : 0),
    trader: overrides.trader ?? "Wallet1111111111111111111111111111111111111",
    marks: overrides.marks,
  };
}

function makeTrader(overrides: Partial<Trader> = {}): Trader {
  return {
    address: overrides.address ?? "Trader1111111111111111111111111111111111111",
    gained: overrides.gained ?? 0,
    gain: overrides.gain ?? null,
    bought: overrides.bought ?? 0,
    sold: overrides.sold ?? 0,
    boughtCoins: overrides.boughtCoins ?? 0,
    soldCoins: overrides.soldCoins ?? 0,
    buys: overrides.buys ?? 0,
    sells: overrides.sells ?? 0,
    holds: overrides.holds ?? 0,
    name: overrides.name ?? null,
    who: overrides.who ?? null,
    marks: overrides.marks ?? [],
  };
}

function approx(actual: number | null, expected: number, eps = 1e-9, label?: string) {
  assert.notEqual(actual, null, label ?? "expected non-null number");
  assert.ok(
    Math.abs((actual as number) - expected) <= eps,
    `${label ?? "value"}: expected ${expected}, got ${actual}`,
  );
}

test("full buy + partial sell + unrealized PnL computes exact SOL, USD, %, and avgBuyCap", () => {
  // Two buys:
  //   Buy 1: 0.5 SOL ($100) for 100,000 tokens ($0.001/token)
  //   Buy 2: null SOL ($200 -> falls back to 200/200 = 1.0 SOL) for 100,000 tokens ($0.002/token)
  //   Total bought: 1.5 SOL, $300, 200,000 tokens -> avgBuyPrice = $0.0015, avgBuyCap = $1,500,000 (on 1B supply)
  // Partial sell:
  //   Sell 1: 0.9 SOL ($180) for 80,000 tokens ($0.00225/token)
  //   Realized PnL = $180 - 80,000 * $0.0015 = $180 - $120 = +$60
  // Remaining holding:
  //   120,000 tokens @ current price $0.0025 = $300 (1.5 SOL)
  //   Unrealized PnL = 120,000 * ($0.0025 - $0.0015) = +$120
  // Total PnL:
  //   $180 + $300 - $300 = +$180 (+0.9 SOL), pnlPct = (+180 / 300) * 100 = +60%
  const trades: Trade[] = [
    makeTrade({ id: "1", buy: true, usd: 100, sol: 0.5, amount: 100_000 }),
    makeTrade({ id: "2", buy: true, usd: 200, sol: null, amount: 100_000 }),
    makeTrade({ id: "3", buy: false, usd: 180, sol: 0.9, amount: 80_000 }),
  ];

  const pos = computeWalletPosition({
    trades,
    holdingTokens: 120_000,
    priceUsd: 0.0025,
    solUsd: 200,
    supply: 1_000_000_000,
  });

  approx(pos.boughtSol, 1.5, 1e-9, "boughtSol");
  approx(pos.boughtUsd, 300, 1e-9, "boughtUsd");
  assert.equal(pos.boughtTokens, 200_000);
  approx(pos.avgBuyPrice, 0.0015, 1e-12, "avgBuyPrice");
  approx(pos.avgBuyCap, 1_500_000, 1e-6, "avgBuyCap");

  approx(pos.soldSol, 0.9, 1e-9, "soldSol");
  approx(pos.soldUsd, 180, 1e-9, "soldUsd");
  assert.equal(pos.soldTokens, 80_000);
  approx(pos.avgSellPrice, 0.00225, 1e-12, "avgSellPrice");

  assert.equal(pos.holdingTokens, 120_000);
  approx(pos.holdingUsd, 300, 1e-9, "holdingUsd");
  approx(pos.holdingSol, 1.5, 1e-9, "holdingSol");

  approx(pos.realizedUsd, 60, 1e-9, "realizedUsd");
  approx(pos.unrealizedUsd, 120, 1e-9, "unrealizedUsd");
  approx(pos.totalPnlUsd, 180, 1e-9, "totalPnlUsd");
  approx(pos.totalPnlSol, 0.9, 1e-9, "totalPnlSol");
  approx(pos.pnlPct, 60, 1e-9, "pnlPct");
  assert.equal(pos.tradeCount, 3);
  assert.equal(pos.hasPosition, true);
});

test("zero-buy transferred tokens never invent fake PnL", () => {
  const heldOnly = computeWalletPosition({
    trades: [],
    holdingTokens: 500_000,
    priceUsd: 0.004,
    solUsd: 200,
    supply: 1_000_000_000,
  });

  assert.equal(heldOnly.boughtUsd, 0);
  assert.equal(heldOnly.boughtSol, 0);
  assert.equal(heldOnly.avgBuyPrice, null);
  assert.equal(heldOnly.avgBuyCap, null);
  assert.equal(heldOnly.holdingTokens, 500_000);
  approx(heldOnly.holdingUsd, 2_000);
  approx(heldOnly.holdingSol, 10);
  assert.equal(heldOnly.realizedUsd, 0);
  assert.equal(heldOnly.unrealizedUsd, 0);
  assert.equal(heldOnly.totalPnlUsd, 0);
  assert.equal(heldOnly.totalPnlSol, 0);
  assert.equal(heldOnly.pnlPct, null);
  assert.equal(heldOnly.tradeCount, 0);
  assert.equal(heldOnly.hasPosition, true);

  // Even if the user sells some transferred-in tokens with zero buy history, PnL stays 0 / null.
  const soldTransferred = computeWalletPosition({
    trades: [makeTrade({ id: "sell-1", buy: false, usd: 400, sol: 2, amount: 100_000 })],
    holdingTokens: 400_000,
    priceUsd: 0.004,
    solUsd: 200,
    supply: 1_000_000_000,
  });

  assert.equal(soldTransferred.soldUsd, 400);
  assert.equal(soldTransferred.soldSol, 2);
  approx(soldTransferred.avgSellPrice, 0.004);
  assert.equal(soldTransferred.realizedUsd, 0);
  assert.equal(soldTransferred.unrealizedUsd, 0);
  assert.equal(soldTransferred.totalPnlUsd, 0);
  assert.equal(soldTransferred.pnlPct, null);
  assert.equal(soldTransferred.tradeCount, 1);
  assert.equal(soldTransferred.hasPosition, true);
});

test("full exit realized gain and realized loss", () => {
  const gain = computeWalletPosition({
    trades: [
      makeTrade({ id: "b1", buy: true, usd: 250, sol: 1.25, amount: 50_000 }),
      makeTrade({ id: "s1", buy: false, usd: 625, sol: 3.125, amount: 50_000 }),
    ],
    holdingTokens: 0,
    priceUsd: 0.02,
    solUsd: 200,
    supply: 1_000_000_000,
  });

  assert.equal(gain.holdingTokens, 0);
  assert.equal(gain.holdingUsd, 0);
  assert.equal(gain.unrealizedUsd, 0);
  approx(gain.realizedUsd, 375);
  approx(gain.totalPnlUsd, 375);
  approx(gain.totalPnlSol, 1.875);
  approx(gain.pnlPct, 150);
  assert.equal(gain.hasPosition, true);

  const loss = computeWalletPosition({
    trades: [
      makeTrade({ id: "b2", buy: true, usd: 400, sol: 2, amount: 100_000 }),
      makeTrade({ id: "s2", buy: false, usd: 150, sol: 0.75, amount: 100_000 }),
    ],
    holdingTokens: 0,
    priceUsd: 0.001,
    solUsd: 200,
    supply: 1_000_000_000,
  });

  assert.equal(loss.unrealizedUsd, 0);
  approx(loss.realizedUsd, -250);
  approx(loss.totalPnlUsd, -250);
  approx(loss.totalPnlSol, -1.25);
  approx(loss.pnlPct, -62.5);
  assert.equal(loss.hasPosition, true);
});

test("without a price nobody knows what the rest is worth, and what was sold is known all the same", () => {
  const trades = [makeTrade({ id: "1", buy: true, usd: 100, amount: 1_000 }), makeTrade({ id: "2", buy: false, usd: 90, amount: 500 })];
  const holds = computeWalletPosition({ trades, holdingTokens: 500, priceUsd: null, solUsd: 100, supply: 1_000_000 });
  assert.deepEqual([holds.holdingUsd, holds.holdingSol, holds.unrealizedUsd, holds.totalPnlUsd, holds.totalPnlSol, holds.pnlPct], [null, null, null, null, null, null]);
  assert.deepEqual([holds.realizedUsd, holds.boughtUsd, holds.soldUsd], [40, 100, 90]);
  const sold = computeWalletPosition({ trades, holdingTokens: 0, priceUsd: null, solUsd: 100, supply: 1_000_000 });
  assert.deepEqual([sold.holdingUsd, sold.unrealizedUsd, sold.totalPnlUsd, sold.pnlPct], [0, 0, -10, -10]);
});

test("empty trades, null inputs, and non-finite holdings stay clean and safe", () => {
  const empty = computeWalletPosition({
    trades: null,
    holdingTokens: Number.NaN,
    priceUsd: null,
    solUsd: null,
    supply: null,
  });

  assert.deepEqual(empty, {
    boughtSol: 0,
    boughtUsd: 0,
    boughtTokens: 0,
    avgBuyPrice: null,
    avgBuyCap: null,
    soldSol: 0,
    soldUsd: 0,
    soldTokens: 0,
    avgSellPrice: null,
    holdingTokens: 0,
    holdingUsd: 0,
    holdingSol: null,
    realizedUsd: 0,
    unrealizedUsd: 0,
    totalPnlUsd: 0,
    totalPnlSol: null,
    pnlPct: null,
    tradeCount: 0,
    hasPosition: false,
  });

  // Negative holding clamped to 0; missing solUsd & supply yield nulls where expected.
  const noOracle = computeWalletPosition({
    trades: [makeTrade({ id: "b1", buy: true, usd: 100, sol: null, amount: 1_000 })],
    holdingTokens: -50,
    priceUsd: 0,
    solUsd: null,
    supply: 0,
  });

  assert.equal(noOracle.boughtSol, 0);
  approx(noOracle.avgBuyPrice, 0.1);
  assert.equal(noOracle.avgBuyCap, null);
  assert.equal(noOracle.holdingTokens, 0);
  assert.equal(noOracle.holdingUsd, 0);
  assert.equal(noOracle.holdingSol, null);
  approx(noOracle.totalPnlUsd, -100);
  assert.equal(noOracle.totalPnlSol, null);
  approx(noOracle.pnlPct, -100);
  assert.equal(noOracle.hasPosition, true);
});

test("computeHoldersBenchmarks computes coin-weighted averages and prefers active holders", () => {
  const traders: Trader[] = [
    // Still holds: bought $1000 for 100k ($0.01), sold $400 for 20k ($0.02)
    makeTrader({ address: "A", holds: 80_000, bought: 1_000, boughtCoins: 100_000, sold: 400, soldCoins: 20_000 }),
    // Still holds: bought $3000 for 100k ($0.03), sold $1600 for 40k ($0.04)
    makeTrader({ address: "B", holds: 60_000, bought: 3_000, boughtCoins: 100_000, sold: 1_600, soldCoins: 40_000 }),
    // Fully exited: should be ignored because active holders exist
    makeTrader({ address: "C", holds: 0, bought: 99_000, boughtCoins: 100_000, sold: 99_000, soldCoins: 100_000 }),
  ];

  const bench = computeHoldersBenchmarks(traders);
  // Weighted buy = (1000 + 3000) / (100k + 100k) = 4000 / 200k = 0.02
  // Weighted sell = (400 + 1600) / (20k + 40k) = 2000 / 60k = 1/30
  approx(bench.avgBuyPrice, 0.02, 1e-12, "avgBuyPrice");
  approx(bench.avgSellPrice, 2_000 / 60_000, 1e-12, "avgSellPrice");
});

test("computeHoldersBenchmarks falls back to all active traders when none hold and caps at top 15", () => {
  // 16 exited traders: first 15 bought at $0.01, 16th bought at $10.00 (must be excluded by top-15 cap)
  const exited: Trader[] = Array.from({ length: 16 }, (_, i) =>
    makeTrader({
      address: `T${i}`,
      holds: 0,
      bought: i < 15 ? 100 : 1_000_000,
      boughtCoins: i < 15 ? 10_000 : 100_000,
      sold: i < 15 ? 200 : 2_000_000,
      soldCoins: i < 15 ? 10_000 : 100_000,
    }),
  );

  const bench = computeHoldersBenchmarks(exited);
  approx(bench.avgBuyPrice, 0.01, 1e-12, "capped avgBuyPrice");
  approx(bench.avgSellPrice, 0.02, 1e-12, "capped avgSellPrice");
});

test("computeHoldersBenchmarks handles null, empty, and zero-coin edge cases", () => {
  assert.deepEqual(computeHoldersBenchmarks(null), { avgBuyPrice: null, avgSellPrice: null });
  assert.deepEqual(computeHoldersBenchmarks([]), { avgBuyPrice: null, avgSellPrice: null });

  const zeroCoins: Trader[] = [
    makeTrader({ address: "Z1", holds: 500, bought: 1_000, boughtCoins: 0, sold: 500, soldCoins: 0 }),
    makeTrader({ address: "Z2", holds: 100, bought: 0, boughtCoins: 0, sold: 0, soldCoins: 0 }),
  ];
  assert.deepEqual(computeHoldersBenchmarks(zeroCoins), { avgBuyPrice: null, avgSellPrice: null });

  // Buy-only holder yields avgBuyPrice with null avgSellPrice
  const buyOnly: Trader[] = [
    makeTrader({ address: "B1", holds: 10_000, bought: 50, boughtCoins: 10_000, sold: 0, soldCoins: 0 }),
  ];
  const result = computeHoldersBenchmarks(buyOnly);
  approx(result.avgBuyPrice, 0.005);
  assert.equal(result.avgSellPrice, null);
});
