import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_QUICK_BUY,
  formatFeeMicroLamports,
  formatFeeSol,
  formatQuickSol,
  parseQuickSol,
  QUICK_BUY_FEE_TIERS,
  resolveQuickBuyFeeMicroLamports,
  sanitizeQuickBuyConfig,
} from "../src/components/screener/quick-buy-prefs.ts";

test("parseQuickSol accepts valid decimals, commas, and rejects invalid or out-of-range inputs", () => {
  assert.equal(parseQuickSol("0.5"), 0.5);
  assert.equal(parseQuickSol("0,25"), 0.25);
  assert.equal(parseQuickSol("2"), 2);
  assert.equal(parseQuickSol("0.001"), 0.001);
  assert.equal(parseQuickSol("1000"), 1000);
  assert.equal(parseQuickSol(""), null);
  assert.equal(parseQuickSol("."), null);
  assert.equal(parseQuickSol("0"), null);
  assert.equal(parseQuickSol("-1"), null);
  assert.equal(parseQuickSol("0.0001"), null);
  assert.equal(parseQuickSol("5000"), null);
  assert.equal(parseQuickSol("1abc"), null);
});

test("sanitizeQuickBuyConfig restores defaults on malformed payloads, migrates legacy configs, and preserves valid priority tiers", () => {
  assert.deepEqual(sanitizeQuickBuyConfig(null), DEFAULT_QUICK_BUY);
  assert.deepEqual(sanitizeQuickBuyConfig({ solAmount: -5, slippageBps: 999999 }), DEFAULT_QUICK_BUY);
  assert.deepEqual(sanitizeQuickBuyConfig({ solAmount: 1.25, slippageBps: 300 }), {
    solAmount: 1.25,
    slippageBps: 300,
    priorityTier: "auto",
  });
  assert.deepEqual(
    sanitizeQuickBuyConfig({ solAmount: 0.25, slippageBps: 500, priorityTier: "invalid-tier" }),
    {
      solAmount: 0.25,
      slippageBps: 500,
      priorityTier: "auto",
    },
  );
  for (const tier of QUICK_BUY_FEE_TIERS) {
    assert.deepEqual(
      sanitizeQuickBuyConfig({ solAmount: 2, slippageBps: 1000, priorityTier: tier }),
      {
        solAmount: 2,
        slippageBps: 1000,
        priorityTier: tier,
      },
    );
  }
});

test("resolveQuickBuyFeeMicroLamports applies tier defaults, floors, and upper clamps", () => {
  // Cold cache / missing tiers fall back cleanly to tier defaults
  assert.equal(resolveQuickBuyFeeMicroLamports("auto"), 100_000);
  assert.equal(resolveQuickBuyFeeMicroLamports("fast", null), 150_000);
  assert.equal(resolveQuickBuyFeeMicroLamports("turbo", undefined), 300_000);
  assert.equal(resolveQuickBuyFeeMicroLamports("ultra", {}), 1_000_000);

  // Live Blood SVM values within bounds pass through rounded
  const live = { fast: 180_000, turbo: 420_000, ultra: 1_250_000 };
  assert.equal(resolveQuickBuyFeeMicroLamports("auto", live), 180_000);
  assert.equal(resolveQuickBuyFeeMicroLamports("fast", live), 180_000);
  assert.equal(resolveQuickBuyFeeMicroLamports("turbo", live), 420_000);
  assert.equal(resolveQuickBuyFeeMicroLamports("ultra", live), 1_250_000);

  // Quiet-slot low values enforce per-tier landing floors
  const quiet = { fast: 5_000, turbo: 20_000, ultra: 80_000 };
  assert.equal(resolveQuickBuyFeeMicroLamports("auto", quiet), 25_000);
  assert.equal(resolveQuickBuyFeeMicroLamports("fast", quiet), 50_000);
  assert.equal(resolveQuickBuyFeeMicroLamports("turbo", quiet), 150_000);
  assert.equal(resolveQuickBuyFeeMicroLamports("ultra", quiet), 500_000);

  // Extreme congestion spikes clamp to safety ceilings
  const spiked = { fast: 25_000_000, turbo: 40_000_000, ultra: 99_000_000 };
  assert.equal(resolveQuickBuyFeeMicroLamports("auto", spiked), 5_000_000);
  assert.equal(resolveQuickBuyFeeMicroLamports("fast", spiked), 8_000_000);
  assert.equal(resolveQuickBuyFeeMicroLamports("turbo", spiked), 12_000_000);
  assert.equal(resolveQuickBuyFeeMicroLamports("ultra", spiked), 15_000_000);

  // Non-finite inputs safely revert to defaults
  assert.equal(resolveQuickBuyFeeMicroLamports("auto", { fast: Number.NaN }), 100_000);
  assert.equal(resolveQuickBuyFeeMicroLamports("ultra", { ultra: Number.POSITIVE_INFINITY }), 1_000_000);
});

test("formatFeeMicroLamports and formatFeeSol format human-readable rates and 200k CU SOL cost", () => {
  assert.equal(formatFeeMicroLamports(0), "0");
  assert.equal(formatFeeMicroLamports(500), "500");
  assert.equal(formatFeeMicroLamports(2_400), "2.4k");
  assert.equal(formatFeeMicroLamports(25_000), "25k");
  assert.equal(formatFeeMicroLamports(150_000), "150k");
  assert.equal(formatFeeMicroLamports(999_600), "1M");
  assert.equal(formatFeeMicroLamports(1_200_000), "1.2M");
  assert.equal(formatFeeMicroLamports(15_000_000), "15M");

  assert.equal(formatFeeSol(0), "0 SOL");
  assert.equal(formatFeeSol(1_000), "<0.000001 SOL");
  assert.equal(formatFeeSol(25_000), "0.000005 SOL");
  assert.equal(formatFeeSol(100_000), "0.00002 SOL");
  assert.equal(formatFeeSol(150_000), "0.00003 SOL");
  assert.equal(formatFeeSol(300_000), "0.00006 SOL");
  assert.equal(formatFeeSol(1_000_000), "0.0002 SOL");
  assert.equal(formatFeeSol(15_000_000), "0.003 SOL");
});

test("formatQuickSol formats concise button amounts without trailing zeros", () => {
  assert.equal(formatQuickSol(0.5), "0.5");
  assert.equal(formatQuickSol(0.25), "0.25");
  assert.equal(formatQuickSol(1.0), "1");
  assert.equal(formatQuickSol(125.4), "125");
});
