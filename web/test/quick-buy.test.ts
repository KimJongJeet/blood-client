import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_QUICK_BUY,
  formatQuickSol,
  parseQuickSol,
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

test("sanitizeQuickBuyConfig restores defaults on malformed payloads and preserves valid values", () => {
  assert.deepEqual(sanitizeQuickBuyConfig(null), DEFAULT_QUICK_BUY);
  assert.deepEqual(sanitizeQuickBuyConfig({ solAmount: -5, slippageBps: 999999 }), DEFAULT_QUICK_BUY);
  assert.deepEqual(sanitizeQuickBuyConfig({ solAmount: 1.25, slippageBps: 300 }), {
    solAmount: 1.25,
    slippageBps: 300,
  });
});

test("formatQuickSol formats concise button amounts without trailing zeros", () => {
  assert.equal(formatQuickSol(0.5), "0.5");
  assert.equal(formatQuickSol(0.25), "0.25");
  assert.equal(formatQuickSol(1.0), "1");
  assert.equal(formatQuickSol(125.4), "125");
});
