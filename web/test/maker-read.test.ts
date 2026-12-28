import assert from "node:assert/strict";
import { test } from "node:test";
import {
  countChainCurves,
  decodeBase58,
  extractCurveCompleteSlice,
  MAKER_COINS_MAX,
  mergeMaker,
  PUMP_CURVE_TAG,
  PUMP_CURVE_TAG_B58,
  PUMP_PROGRAM,
  readCreatedMintsFromTxs,
  readOurMaker,
} from "../src/lib/maker-read.ts";
import type { Market } from "../src/lib/market.ts";

const WALLET = "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE";
const OTHER_WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const POOL = "7xH9W2u7EJdvoDxmheTrCL46TMByQAVMNXrAEUy77Bbi";
const MINTS = [
  "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump",
  "BjdvnudrRnjvpiBEoG3uevey841WArmYy35rry3opump",
  "G9j9kjVxMqCFNyZ74iLfmwUWf561eezCQrcrZRKqZ298",
  "BjwJXS9ahXpxqQngFD2eQwPmy4AZXavh52xm3bmkpump",
  "2P5eMfjZPprbjBnDFxJeUXqwTtm3pyPprs2a97V62cec",
  "5zq9JxY61Z3Pm9a4RD9Ly7GJiGH56rc3tcEPnpwgpump",
  "Dp7YA46GAFMkv4UWkRSnYcAgwrkA8iyVavC9aAzppump",
  "28xfXpCDzh9HdRpFhzQHvPREqwPEPn12bYmP7fu2pump",
  "DuLWCwD9XDdo3hnTLEJ2TEpnYigRt12nPfhmG2SVpump",
  "HSUGKm7bkuuAtat8McvFnd6CD6KWr1DMwzLmEATwpump",
];

const STAT = [12.5, 4, 2, 320, 110, 5, 8.2, 4.1];
const EMPTY_STAT = [0, 0, 0, 0, 0, 0, 0, 0];

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function encodeBase58(bytes: Uint8Array): string {
  let num = 0n;
  for (const byte of bytes) num = (num << 8n) | BigInt(byte);
  let out = "";
  while (num > 0n) {
    out = BASE58[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = "1" + out;
  }
  return out;
}

function makeRow(mint: string, symbol: string, bondedAt = 0): unknown[] {
  return [
    mint,
    `${symbol} Coin`,
    symbol,
    1_800_000_500,
    0.0005,
    0.000008,
    1_000_000_000,
    12_000,
    42,
    18.5,
    4.2,
    9.1,
    bondedAt ? 100 : 45,
    bondedAt,
    bondedAt ? POOL : null,
    null,
    WALLET,
    3,
    1,
    0,
    1_800_003_990,
    STAT,
    STAT,
    STAT,
    EMPTY_STAT,
    EMPTY_STAT,
  ];
}

function makeMarket(mint: string, symbol: string): Market {
  const parsed = readOurMaker({
    at: 1_800_004_000,
    since: 1_800_000_000,
    sol: 60,
    made: 1,
    bonded: 0,
    week: 1,
    rows: [makeRow(mint, symbol)],
  });
  assert.ok(parsed);
  return parsed.coins[0];
}

function makeCurveAccount(complete: number, creatorBytes: Uint8Array | null, tag = PUMP_CURVE_TAG): Uint8Array {
  const out = new Uint8Array(creatorBytes ? 81 : 49);
  out.set(tag, 0);
  out[48] = complete;
  if (creatorBytes) out.set(creatorBytes, 49);
  return out;
}

test("PUMP_CURVE_TAG_B58 matches exact 8-byte curve discriminator 17b7f83760d8ac60", () => {
  const expected = Uint8Array.from([0x17, 0xb7, 0xf8, 0x37, 0x60, 0xd8, 0xac, 0x60]);
  assert.deepEqual(PUMP_CURVE_TAG, expected);
  assert.equal(PUMP_CURVE_TAG_B58, encodeBase58(expected));
  const decoded = decodeBase58(PUMP_CURVE_TAG_B58);
  assert.ok(decoded);
  assert.deepEqual(decoded, expected);
  assert.equal(decodeBase58(""), null);
  assert.equal(decodeBase58("0OIl"), null);
});

test("readOurMaker parses valid Blood node maker pages and enforces invariants", () => {
  const parsed = readOurMaker({
    at: 1_800_004_000,
    since: 1_800_000_000,
    sol: 62.5,
    made: 5,
    bonded: 2,
    week: 3,
    rows: [
      makeRow(MINTS[0], "BLOOD", 1_800_001_000),
      // Duplicate mint should be deduplicated cleanly.
      makeRow(MINTS[0], "BLOOD", 1_800_001_000),
      makeRow(MINTS[1], "SECOND", 0),
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed.made, 5);
  assert.equal(parsed.bonded, 2);
  assert.equal(parsed.week, 3);
  assert.equal(parsed.coins.length, 2);
  assert.equal(parsed.coins[0].mint, MINTS[0]);
  assert.equal(parsed.coins[0].symbol, "BLOOD");
  assert.equal(parsed.coins[0].bonded, 1_800_001_000_000);
  assert.equal(parsed.coins[1].mint, MINTS[1]);

  // Empty maker page with valid zero counters is accepted.
  const empty = readOurMaker({
    at: 1_800_004_000,
    since: 1_800_000_000,
    sol: 60,
    made: 0,
    bonded: 0,
    week: 0,
    rows: [],
  });
  assert.deepEqual(empty, { made: 0, bonded: 0, week: 0, coins: [] });

  // Clamps bonded and week to made, raises made to unique row count, and caps coins at 8.
  const clamped = readOurMaker({
    at: 1_800_004_000,
    since: 1_800_000_000,
    sol: 60,
    made: 2,
    bonded: 99,
    week: 50,
    rows: MINTS.map((mint, idx) => makeRow(mint, `C${idx}`)),
  });
  assert.ok(clamped);
  assert.equal(clamped.made, 10);
  assert.equal(clamped.bonded, 10);
  assert.equal(clamped.week, 10);
  assert.equal(clamped.coins.length, MAKER_COINS_MAX);
  assert.ok(clamped.bonded <= clamped.made);
});

test("readOurMaker rejects invalid, malformed, or non-maker payloads", () => {
  for (const bad of [
    null,
    undefined,
    "invalid",
    42,
    [],
    {},
    // Non-maker page (/market/new style) missing made/bonded/week
    { at: 1_800_004_000, since: 1_800_000_000, sol: 60, rows: [] },
    // Missing timestamps / rows
    { made: 1, bonded: 0, week: 1, rows: [] },
    { at: 1_800_004_000, since: 1_800_000_000, sol: 60, made: 1, bonded: 0, week: 1, rows: "bad" },
    // Negative numbers only
    { at: 1_800_004_000, since: 1_800_000_000, sol: 60, made: -3, bonded: -1, week: -2, rows: [] },
  ]) {
    assert.equal(readOurMaker(bad), null);
  }
});

test("countChainCurves counts total curves and non-zero bonded flags safely", () => {
  assert.deepEqual(countChainCurves([]), { made: 0, bonded: 0 });
  assert.deepEqual(
    countChainCurves([
      Uint8Array.from([0]),
      Uint8Array.from([1]),
      Uint8Array.from([0]),
      Uint8Array.from([255]),
      new Uint8Array(0),
    ]),
    { made: 5, bonded: 2 },
  );
  assert.deepEqual(countChainCurves([Uint8Array.from([0]), Uint8Array.from([0])]), { made: 2, bonded: 0 });
  assert.deepEqual(countChainCurves([Uint8Array.from([1]), Uint8Array.from([1])]), { made: 2, bonded: 2 });
});

test("mergeMaker combines Blood node and on-chain counts, deduplicates coins, and maintains bonded <= made", () => {
  assert.deepEqual(mergeMaker(null, null), { made: 0, bonded: 0, week: 0, coins: [] });

  const c0 = makeMarket(MINTS[0], "BLOOD");
  const c1 = makeMarket(MINTS[1], "TWO");

  // On-chain lifetime counts enrich Blood node counts while keeping Blood node coins and week.
  const enriched = mergeMaker(
    { made: 2, bonded: 1, week: 2, coins: [c0, c1, c0] },
    { made: 14, bonded: 5 },
  );
  assert.equal(enriched.made, 14);
  assert.equal(enriched.bonded, 5);
  assert.equal(enriched.week, 2);
  assert.deepEqual(
    enriched.coins.map((c) => c.mint),
    [MINTS[0], MINTS[1]],
  );

  // When only on-chain counts exist (node 404/offline), still returns valid Maker with bonded <= made.
  const chainOnly = mergeMaker(null, { made: 3, bonded: 9, week: 7 });
  assert.deepEqual(chainOnly, { made: 3, bonded: 3, week: 3, coins: [] });

  // Handles NaN/negative/corrupt inputs and caps coins at 8 while keeping full made count.
  const manyCoins = MINTS.map((mint, i) => makeMarket(mint, `M${i}`));
  const capped = mergeMaker(
    { made: -5, bonded: Number.NaN, week: Number.POSITIVE_INFINITY, coins: manyCoins },
    { made: 4, bonded: 20, week: -1 },
  );
  assert.equal(capped.made, 10);
  assert.equal(capped.bonded, 10);
  assert.equal(capped.week, 0);
  assert.equal(capped.coins.length, MAKER_COINS_MAX);
  assert.ok(capped.bonded <= capped.made);
});

test("readCreatedMintsFromTxs and extractCurveCompleteSlice verify pump.fun create txs and BondingCurve PDAs", () => {
  const createV1Data = encodeBase58(Uint8Array.from([0x18, 0x1e, 0xc8, 0x28, 0x05, 0x1c, 0x07, 0x77, 1, 2, 3]));
  const createV2Data = encodeBase58(Uint8Array.from([0xd6, 0x90, 0x4c, 0xec, 0x5f, 0x8b, 0x31, 0xb4, 4, 5, 6]));
  const swapData = encodeBase58(Uint8Array.from([0x66, 0x06, 0x3d, 0x12, 0x01, 0xda, 0xeb, 0xea, 0]));

  const v1Accounts = [MINTS[0], POOL, POOL, POOL, POOL, POOL, POOL, WALLET];
  const v2Accounts = [MINTS[1], POOL, POOL, POOL, POOL, WALLET];

  const txs = [
    // Valid top-level create_v2
    {
      blockTime: 1_800_000_200,
      meta: { err: null, innerInstructions: [] },
      transaction: {
        message: {
          instructions: [
            { programId: PUMP_PROGRAM, data: swapData, accounts: [MINTS[2]] },
            { programId: PUMP_PROGRAM, data: createV2Data, accounts: v2Accounts },
          ],
        },
      },
    },
    // Valid inner create (v1)
    {
      blockTime: 1_799_000_100,
      meta: {
        err: null,
        innerInstructions: [
          { instructions: [{ programId: PUMP_PROGRAM, data: createV1Data, accounts: v1Accounts }] },
        ],
      },
      transaction: { message: { instructions: [] } },
    },
    // Failed transaction must be ignored
    {
      blockTime: 1_800_000_300,
      meta: { err: { InstructionError: [0, "Custom"] }, innerInstructions: [] },
      transaction: {
        message: {
          instructions: [{ programId: PUMP_PROGRAM, data: createV2Data, accounts: [MINTS[3], POOL, POOL, POOL, POOL, WALLET] }],
        },
      },
    },
  ];

  const extracted = readCreatedMintsFromTxs(txs, WALLET);
  assert.deepEqual(extracted, [
    { mint: MINTS[1], at: 1_800_000_200, legacyUser: false },
    { mint: MINTS[0], at: 1_799_000_100, legacyUser: true },
  ]);

  const creatorBytes = decodeBase58(WALLET)!;
  const otherBytes = decodeBase58(OTHER_WALLET)!;
  const zeroBytes = new Uint8Array(32);

  // Matching creator (bonded = 1)
  const bondedSlice = extractCurveCompleteSlice(makeCurveAccount(1, creatorBytes), creatorBytes, false);
  // Matching creator (unbonded = 0)
  const openSlice = extractCurveCompleteSlice(makeCurveAccount(0, creatorBytes), creatorBytes, false);
  // Mismatched creator must be rejected even with allowLegacy=true
  const wrongCreator = extractCurveCompleteSlice(makeCurveAccount(1, otherBytes), creatorBytes, true);
  // Wrong discriminator must be rejected
  const wrongTag = extractCurveCompleteSlice(makeCurveAccount(1, creatorBytes, new Uint8Array(8)), creatorBytes, true);
  // Legacy 49-byte curve accepted only when allowLegacy=true
  const legacyDenied = extractCurveCompleteSlice(makeCurveAccount(1, null), creatorBytes, false);
  const legacyAllowed = extractCurveCompleteSlice(makeCurveAccount(1, null), creatorBytes, true);
  // Resized zero-creator curve accepted only when allowLegacy=true
  const zeroDenied = extractCurveCompleteSlice(makeCurveAccount(0, zeroBytes), creatorBytes, false);
  const zeroAllowed = extractCurveCompleteSlice(makeCurveAccount(0, zeroBytes), creatorBytes, true);

  assert.equal(wrongCreator, null);
  assert.equal(wrongTag, null);
  assert.equal(legacyDenied, null);
  assert.equal(zeroDenied, null);
  assert.ok(bondedSlice && openSlice && legacyAllowed && zeroAllowed);
  assert.deepEqual(countChainCurves([bondedSlice, openSlice, legacyAllowed, zeroAllowed]), { made: 4, bonded: 2 });
});
