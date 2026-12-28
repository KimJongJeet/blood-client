import assert from "node:assert/strict";
import test from "node:test";
import { readOurTrades } from "../src/lib/ours-read.ts";
import {
  describeTradeOrigin,
  MASK_KIND,
  ORIGIN,
  summarizeWalletTerminals,
  toMaskKindCode,
  toOriginCode,
} from "../src/lib/trade-origin.ts";

const SIG = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const TRADER = "7LCZckF6XXGQ1hDY6HFXBKWAtiUgL9QY5vj1C4Bn1Qjj";

test("toOriginCode and toMaskKindCode clamp invalid or out-of-range values to 0", () => {
  assert.equal(toOriginCode(ORIGIN.AXIOM), ORIGIN.AXIOM);
  assert.equal(toOriginCode(ORIGIN.CUSTOM_BOT), ORIGIN.CUSTOM_BOT);
  assert.equal(toOriginCode(-1), ORIGIN.NONE);
  assert.equal(toOriginCode(99), ORIGIN.NONE);
  assert.equal(toOriginCode("2"), ORIGIN.NONE);
  assert.equal(toMaskKindCode(MASK_KIND.CUSTOM_WRAPPER), MASK_KIND.CUSTOM_WRAPPER);
  assert.equal(toMaskKindCode(6), MASK_KIND.NONE);
  assert.equal(toMaskKindCode(null), MASK_KIND.NONE);
});

test("describeTradeOrigin distinguishes honest terminals from caught masking spoofs", () => {
  assert.equal(describeTradeOrigin(ORIGIN.NONE, ORIGIN.NONE, MASK_KIND.NONE), null);

  const honest = describeTradeOrigin(ORIGIN.AXIOM, ORIGIN.NONE, MASK_KIND.NONE);
  assert.ok(honest);
  assert.equal(honest.isMasked, false);
  assert.equal(honest.real.name, "Axiom");
  assert.equal(honest.summary, "Executed via Axiom");

  const blood = describeTradeOrigin(ORIGIN.BLOOD, ORIGIN.NONE, MASK_KIND.NONE);
  assert.ok(blood);
  assert.equal(blood.isMasked, false);
  assert.match(blood.proof, /0% platform fee/);

  const masked = describeTradeOrigin(ORIGIN.BLOOM, ORIGIN.PHOTON, MASK_KIND.DUST_FEE);
  assert.ok(masked);
  assert.equal(masked.isMasked, true);
  assert.equal(masked.real.name, "Bloom");
  assert.equal(masked.masked?.shortName, "Photon");
  assert.equal(masked.summary, "Real: Bloom · Masked as Photon");
  assert.match(masked.proof, /flat\/dust decoy/i);

  const unusedKey = describeTradeOrigin(ORIGIN.CUSTOM_BOT, ORIGIN.AXIOM, MASK_KIND.UNUSED_KEY);
  assert.ok(unusedKey);
  assert.equal(unusedKey.isMasked, true);
  assert.equal(unusedKey.real.name, "Custom Bot");
  assert.match(unusedKey.proof, /unused Axiom account key/i);
});

test("summarizeWalletTerminals aggregates dominant terminal and deduplicates caught spoof episodes", () => {
  const summary = summarizeWalletTerminals([
    { origin: ORIGIN.BLOOM, masked: ORIGIN.PHOTON, maskKind: MASK_KIND.DUST_FEE },
    { origin: ORIGIN.BLOOM, masked: ORIGIN.PHOTON, maskKind: MASK_KIND.DUST_FEE },
    { origin: ORIGIN.AXIOM, masked: ORIGIN.NONE, maskKind: MASK_KIND.NONE },
    { origin: ORIGIN.NONE, masked: ORIGIN.NONE, maskKind: MASK_KIND.NONE },
  ]);

  assert.equal(summary.primary?.code, ORIGIN.BLOOM);
  assert.equal(summary.terminals.length, 2);
  assert.equal(summary.terminals[0].count, 2);
  assert.equal(summary.terminals[1].terminal.code, ORIGIN.AXIOM);
  assert.equal(summary.maskedCount, 2);
  assert.equal(summary.maskEvents.length, 1);
  assert.equal(summary.maskEvents[0].decoy.code, ORIGIN.PHOTON);
  assert.equal(summary.maskEvents[0].count, 2);
});

test("readOurTrades parses trailing v4 origin/masked/maskKind fields and stays compatible with legacy 9-element rows", () => {
  const parsed = readOurTrades({
    at: 1_800_000_000,
    since: 1_799_990_000,
    sol: 150,
    whole: 1,
    trades: [
      [11, SIG, 1_800_000_000, 1, 150, 1.0, 1000, 0.15, TRADER, ORIGIN.BLOOM, ORIGIN.PHOTON, MASK_KIND.DUST_FEE],
      [10, SIG, 1_799_999_990, 0, 75, 0.5, 500, 0.15, TRADER],
    ],
  });

  assert.ok(parsed);
  assert.equal(parsed.trades.length, 2);
  assert.equal(parsed.trades[0].origin, ORIGIN.BLOOM);
  assert.equal(parsed.trades[0].masked, ORIGIN.PHOTON);
  assert.equal(parsed.trades[0].maskKind, MASK_KIND.DUST_FEE);

  assert.equal(parsed.trades[1].origin, undefined);
  assert.equal(parsed.trades[1].masked, undefined);
  assert.equal(parsed.trades[1].maskKind, undefined);
});
