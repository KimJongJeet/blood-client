import assert from "node:assert/strict";
import { test } from "node:test";
import {
  analyzeForensics,
  extractBirthBundlersFromTxs,
  extractSolFunder,
  KNOWN_FUNDERS,
  parseNodeForensics,
  type SolFunderInfo,
} from "../src/lib/forensics-read.ts";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_LOOKUP = new Map<string, bigint>([...BASE58_ALPHABET].map((ch, idx) => [ch, BigInt(idx)]));

function decodeBase58(input: string): Uint8Array | null {
  if (!input) return null;
  let value = 0n;
  for (let i = 0; i < input.length; i++) {
    const digit = BASE58_LOOKUP.get(input[i]);
    if (digit === undefined) return null;
    value = value * 58n + digit;
  }
  const bytes: number[] = [];
  while (value > 0n) {
    bytes.push(Number(value & 0xffn));
    value >>= 8n;
  }
  bytes.reverse();
  let leadingZeros = 0;
  while (leadingZeros < input.length && input[leadingZeros] === "1") leadingZeros++;
  const out = new Uint8Array(leadingZeros + bytes.length);
  out.set(bytes, leadingZeros);
  return out;
}

function encodeBase58(bytes: Uint8Array): string {
  let num = 0n;
  for (const byte of bytes) num = (num << 8n) | BigInt(byte);
  let out = "";
  while (num > 0n) {
    out = BASE58_ALPHABET[Number(num % 58n)] + out;
    num /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = "1" + out;
  }
  return out;
}

/** Deterministic valid 32-byte base58 Solana pubkey generator for tests. */
function testWallet(seed: number): string {
  const bytes = new Uint8Array(32);
  bytes[0] = 0x42;
  bytes[1] = (seed >> 8) & 0xff;
  bytes[2] = seed & 0xff;
  for (let i = 3; i < 32; i++) bytes[i] = ((seed * 31 + i * 17) & 0xff) || 1;
  return encodeBase58(bytes);
}

const BINANCE_1 = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9";
const BINANCE_2 = "2ojv9BAiHUrvsm9gxDe7fJSzbNZSJcxZvf8dqmWGHG8S";
const OKX_1 = "5VCwKtCXgCJ6kit5FybXjvriW3xELsFDhYrPSqtJNmcD";
const CHANGENOW = "G2YxRa6wt1qePMwfJzdXZG62ej4qaTC7YURzuh2Lwd3t";
const FIXEDFLOAT = "5ndLnEYqSFiA5yUFHo6LVZ1eWc6Rhh11K5CfJNkoHEPs";
const DEBRIDGE_DST = "dst5MGcFPoBeREFAA5E3tU5ij8m5uVYwkzkSAbsLbNo";
const PRIVACY_CASH_POOL = "4AV2Qzp3N4c9RfzyEbNZs2wqWfW4EwKnnxFAZCndvfGh";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

const MINT = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const CREATOR = testWallet(1);
const W = Array.from({ length: 40 }, (_, i) => testWallet(100 + i));

function makeFunder(
  funder: string,
  fundedAt: number | null,
  overrides: Partial<SolFunderInfo> = {},
): SolFunderInfo {
  const known = KNOWN_FUNDERS.get(funder);
  return {
    funder,
    fundedAt,
    fundedSol: 2.5,
    funderLabel: known?.label ?? null,
    funderKind: known?.kind ?? "wallet",
    ...overrides,
  };
}

test("KNOWN_FUNDERS contains only valid 32-byte base58 mainnet addresses with valid metadata", () => {
  assert.ok(KNOWN_FUNDERS.size >= 30, `Expected >= 30 verified funders, got ${KNOWN_FUNDERS.size}`);

  let cexCount = 0;
  let bridgeCount = 0;
  let mixerCount = 0;

  for (const [address, info] of KNOWN_FUNDERS) {
    assert.match(address, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, `Invalid base58 format: ${address}`);
    const decoded = decodeBase58(address);
    assert.ok(decoded, `Failed base58 decode: ${address}`);
    assert.equal(decoded.length, 32, `Expected 32-byte pubkey for ${address}, got ${decoded.length}`);
    assert.ok(info.label.trim().length > 0, `Empty label for ${address}`);
    assert.ok(info.kind === "cex" || info.kind === "bridge" || info.kind === "mixer");
    if (info.kind === "cex") cexCount++;
    if (info.kind === "bridge") bridgeCount++;
    if (info.kind === "mixer") mixerCount++;
  }

  assert.ok(cexCount >= 15);
  assert.ok(bridgeCount >= 8);
  assert.ok(mixerCount >= 2);
  assert.deepEqual(KNOWN_FUNDERS.get(BINANCE_1), { label: "Binance", kind: "cex" });
  assert.deepEqual(KNOWN_FUNDERS.get(OKX_1), { label: "OKX", kind: "cex" });
  assert.deepEqual(KNOWN_FUNDERS.get(CHANGENOW), { label: "ChangeNOW", kind: "bridge" });
  assert.deepEqual(KNOWN_FUNDERS.get(FIXEDFLOAT), { label: "FixedFloat", kind: "bridge" });
  assert.deepEqual(KNOWN_FUNDERS.get(PRIVACY_CASH_POOL), { label: "Privacy Cash", kind: "mixer" });
});

test("parseNodeForensics decodes Blood node tuple payloads and sanitizes malformed rows", () => {
  const parsed = parseNodeForensics({
    at: 1_800_005_000,
    since: 1_800_000_000,
    sol: 150,
    whole: 1,
    birthSlot: 310_000_000,
    maker: CREATOR,
    supply: 1_000_000_000,
    wallets: [
      [W[0], 50_000_000, 310_000_000, 2, 0, 0, 1],
      [W[1], 30_000_000, 310_000_003, 0, 0, 30_000_000, 1],
      ["not-an-address", 999, 1, 1, 0, 0, 0],
      // Duplicate wallet row merges max amount and earliest slot
      [W[0], 60_000_000, 310_000_002, 3, 1, 5_000_000, 0],
    ],
    transfers: [
      [CREATOR, W[1], 30_000_000, 310_000_003],
      [W[0], W[0], 100, 310_000_004], // self-transfer ignored
      ["bad", W[1], 100, 310_000_004],
    ],
  });

  assert.ok(parsed);
  assert.equal(parsed.whole, true);
  assert.equal(parsed.birthSlot, 310_000_000);
  assert.equal(parsed.maker, CREATOR);
  assert.equal(parsed.supply, 1_000_000_000);
  assert.equal(parsed.wallets.length, 2);
  assert.deepEqual(parsed.wallets[0], {
    address: W[0],
    amount: 60_000_000,
    firstSlot: 310_000_000,
    buys: 3,
    sells: 1,
    received: 5_000_000,
    early: true,
  });
  assert.deepEqual(parsed.transfers, [{ from: CREATOR, to: W[1], amount: 30_000_000, slot: 310_000_003 }]);

  // Partial node state: whole=0, birthSlot=0, system-program maker
  const partial = parseNodeForensics({
    whole: 0,
    birthSlot: 0,
    maker: SYSTEM_PROGRAM,
    supply: 0,
    wallets: [],
    transfers: [],
  });
  assert.ok(partial);
  assert.equal(partial.whole, false);
  assert.equal(partial.birthSlot, null);
  assert.equal(partial.maker, null);
  assert.equal(partial.supply, null);

  assert.equal(parseNodeForensics(null), null);
  assert.equal(parseNodeForensics({}), null);
  assert.equal(parseNodeForensics({ wallets: "bad" }), null);
});

test("extractSolFunder handles top-level SystemProgram transfers, inner instructions, fee-payer fallback, and protocol tagging", () => {
  const target = W[0];
  const smallDust = W[1];
  const privateFunder = W[2];

  // 1. Top-level SystemProgram transfer picks largest incoming transfer and tags known CEX
  const topTx = {
    blockTime: 1_760_000_000,
    meta: { err: null, innerInstructions: [] },
    transaction: {
      message: {
        accountKeys: [{ pubkey: BINANCE_1, signer: true }, { pubkey: target, signer: false }],
        instructions: [
          {
            program: "system",
            programId: SYSTEM_PROGRAM,
            parsed: { type: "transfer", info: { source: smallDust, destination: target, lamports: 5_000 } },
          },
          {
            program: "system",
            programId: SYSTEM_PROGRAM,
            parsed: { type: "transfer", info: { source: BINANCE_1, destination: target, lamports: 2_500_000_000 } },
          },
          // Outgoing transfer from target must be ignored
          {
            program: "system",
            programId: SYSTEM_PROGRAM,
            parsed: { type: "transfer", info: { source: target, destination: W[3], lamports: 9_000_000_000 } },
          },
        ],
      },
    },
  };
  assert.deepEqual(extractSolFunder(topTx, target), {
    funder: BINANCE_1,
    fundedAt: 1_760_000_000,
    fundedSol: 2.5,
    funderLabel: "Binance",
    funderKind: "cex",
  });

  // 2. Inner instruction transfer + createAccount
  const innerTx = {
    blockTime: 1_760_000_120,
    meta: {
      err: null,
      innerInstructions: [
        {
          index: 0,
          instructions: [
            {
              programId: SYSTEM_PROGRAM,
              parsed: { type: "createAccount", info: { source: FIXEDFLOAT, newAccount: target, lamports: 1_200_000_000 } },
            },
          ],
        },
      ],
    },
    transaction: {
      message: {
        accountKeys: [{ pubkey: FIXEDFLOAT, signer: true }, { pubkey: target, signer: false }],
        instructions: [],
      },
    },
  };
  assert.deepEqual(extractSolFunder(innerTx, target), {
    funder: FIXEDFLOAT,
    fundedAt: 1_760_000_120,
    fundedSol: 1.2,
    funderLabel: "FixedFloat",
    funderKind: "bridge",
  });

  // 3. Fee-payer fallback with v0 loadedAddresses when no parsed SystemProgram instruction is present
  const fallbackTx = {
    blockTime: 1_760_000_240,
    meta: {
      err: null,
      preBalances: [5_000_000_000, 0, 0],
      postBalances: [3_999_995_000, 0, 1_000_000_000],
      loadedAddresses: { writable: [target], readonly: [] },
      innerInstructions: [],
    },
    transaction: {
      message: {
        accountKeys: [privateFunder, W[4]],
        instructions: [],
      },
    },
  };
  assert.deepEqual(extractSolFunder(fallbackTx, target), {
    funder: privateFunder,
    fundedAt: 1_760_000_240,
    fundedSol: 1,
    funderLabel: null,
    funderKind: "wallet",
  });

  // 4. Ephemeral solver EOA funding inside a deBridge / Privacy Cash transaction gets tagged via program/pool scan
  const deBridgeSolver = W[5];
  const deBridgeTx = {
    blockTime: 1_760_000_360,
    meta: {
      err: null,
      innerInstructions: [
        {
          index: 0,
          instructions: [
            {
              program: "system",
              programId: SYSTEM_PROGRAM,
              parsed: { type: "transfer", info: { source: deBridgeSolver, destination: target, lamports: 3_000_000_000 } },
            },
          ],
        },
      ],
    },
    transaction: {
      message: {
        accountKeys: [{ pubkey: deBridgeSolver, signer: true }, { pubkey: target, signer: false }],
        instructions: [{ programId: DEBRIDGE_DST, accounts: [deBridgeSolver, target] }],
      },
    },
  };
  assert.deepEqual(extractSolFunder(deBridgeTx, target), {
    funder: deBridgeSolver,
    fundedAt: 1_760_000_360,
    fundedSol: 3,
    funderLabel: "deBridge",
    funderKind: "bridge",
  });

  const privacyRelayer = W[6];
  const mixerTx = {
    blockTime: 1_760_000_400,
    meta: {
      err: null,
      preBalances: [5_000_000_000, 10_000_000_000, 0],
      postBalances: [4_999_995_000, 8_000_000_000, 2_000_000_000],
      innerInstructions: [],
    },
    transaction: {
      message: {
        accountKeys: [privacyRelayer, PRIVACY_CASH_POOL, target],
        instructions: [],
      },
    },
  };
  assert.deepEqual(extractSolFunder(mixerTx, target), {
    funder: privacyRelayer,
    fundedAt: 1_760_000_400,
    fundedSol: 2,
    funderLabel: "Privacy Cash",
    funderKind: "mixer",
  });

  // 5. Failed transaction must return empty
  const failedTx = {
    blockTime: 1_760_000_500,
    meta: { err: { InstructionError: [0, "Custom"] } },
    transaction: topTx.transaction,
  };
  assert.equal(extractSolFunder(failedTx, target).funder, null);
});

test("extractBirthBundlersFromTxs extracts exact birthSlot, madeAt, and earliest buyer slots", () => {
  const result = extractBirthBundlersFromTxs(
    [
      // Unsorted later tx (slot +3)
      {
        slot: 300_000_003,
        blockTime: 1_760_000_002,
        meta: {
          err: null,
          preTokenBalances: [],
          postTokenBalances: [{ mint: MINT, owner: W[2], uiTokenAmount: { amount: "500000" } }],
        },
        transaction: { message: { accountKeys: [{ pubkey: W[2], signer: true }] } },
      },
      // Failed tx at earlier slot must be ignored
      {
        slot: 299_999_999,
        blockTime: 1_759_999_999,
        meta: { err: "Failed", preTokenBalances: [], postTokenBalances: [] },
        transaction: { message: { accountKeys: [{ pubkey: W[9], signer: true }] } },
      },
      // True birth tx (slot 300_000_000) with creator + Block-0 bundler W[0] & W[1]
      {
        slot: 300_000_000,
        blockTime: 1_760_000_000,
        meta: {
          err: null,
          preTokenBalances: [{ mint: MINT, owner: W[0], uiTokenAmount: { amount: "0" } }],
          postTokenBalances: [
            { mint: MINT, owner: CREATOR, uiTokenAmount: { amount: "1000000" } },
            { mint: MINT, owner: W[0], uiTokenAmount: { amount: "2000000" } },
            { mint: MINT, owner: W[1], uiTokenAmount: { amount: "1500000" } },
          ],
        },
        transaction: { message: { accountKeys: [{ pubkey: CREATOR, signer: true }] } },
      },
      // Later buy by W[0] must NOT overwrite earlier slot 300_000_000
      {
        slot: 300_000_020,
        blockTime: 1_760_000_010,
        meta: {
          err: null,
          preTokenBalances: [{ mint: MINT, owner: W[0], uiTokenAmount: { amount: "2000000" } }],
          postTokenBalances: [{ mint: MINT, owner: W[0], uiTokenAmount: { amount: "3000000" } }],
        },
        transaction: { message: { accountKeys: [{ pubkey: W[0], signer: true }] } },
      },
    ],
    MINT,
  );

  assert.equal(result.birthSlot, 300_000_000);
  assert.equal(result.madeAt, 1_760_000_000);
  assert.equal(result.byWallet.get(CREATOR), 300_000_000);
  assert.equal(result.byWallet.get(W[0]), 300_000_000);
  assert.equal(result.byWallet.get(W[1]), 300_000_000);
  assert.equal(result.byWallet.get(W[2]), 300_000_003);
  assert.equal(result.byWallet.has(W[9]), false);
});

test("analyzeForensics detects Block-0 bundlers, delayed bundlers (+1..+8), and hidden zero-buy splits", () => {
  const birthSlot = 320_000_000;
  const madeAt = 1_760_000_000;

  const report = analyzeForensics({
    creator: CREATOR,
    birthSlot,
    madeAt: madeAt * 1000, // verifies ms -> s normalization
    supply: 1_000_000_000,
    hasWholeBuysData: true,
    holders: [
      { address: CREATOR, pct: 4, firstSlot: birthSlot, buys: 1 },
      { address: W[0], pct: 6, firstSlot: birthSlot, buys: 1 }, // Block-0 bundler
      { address: W[1], pct: 5, firstSlot: birthSlot, buys: 1 }, // Block-0 bundler
      { address: W[2], pct: 3.5, firstSlot: birthSlot + 1, buys: 1 }, // Delayed (+1)
      { address: W[3], pct: 2.5, firstSlot: birthSlot + 8, buys: 1 }, // Delayed (+8)
      { address: W[4], pct: 2, firstSlot: birthSlot + 9, buys: 1 }, // Normal (+9, not delayed)
      { address: W[5], pct: 4.5, firstSlot: birthSlot + 20, buys: 0 }, // Zero-buy hidden split
      { address: W[6], pct: 3, firstSlot: birthSlot + 25, buys: 1, receivedPct: 1.5 }, // Transfer-received hidden split
    ],
    transfers: [{ from: CREATOR, to: W[5], amount: 45_000_000, slot: birthSlot + 20 }],
  });

  assert.equal(report.birthSlot, birthSlot);
  assert.equal(report.analyzedHolders, 8);

  // Creator is NOT counted in block0Bundlers or hiddenSplits
  assert.deepEqual(report.block0Bundlers, { count: 2, pct: 11, wallets: [W[0], W[1]] });
  assert.deepEqual(report.delayedBundlers, { count: 2, pct: 6, wallets: [W[2], W[3]] });
  assert.deepEqual(report.hiddenSplits, { count: 2, pct: 7.5, wallets: [W[5], W[6]] });

  const nodeByAddr = new Map(report.nodes.map((n) => [n.address, n]));
  assert.ok(nodeByAddr.get(CREATOR)!.roles.includes("creator"));
  assert.equal(nodeByAddr.get(CREATOR)!.roles.includes("bundler"), false);
  assert.equal(nodeByAddr.get(CREATOR)!.roles.includes("hidden"), false);
  assert.equal(nodeByAddr.get(W[4])!.roles.includes("delayed"), false);
  assert.equal(nodeByAddr.get(W[4])!.slotDelta, 9);

  // Creator + Block-0 bundlers + transfer-split W[5] all merge cleanly via creator!
  assert.equal(report.clusters.length, 1);
  assert.equal(report.clusters[0].kind, "transfer");
  assert.equal(report.clusters[0].root, CREATOR);
  assert.equal(report.clusters[0].count, 4);
  assert.equal(report.clusters[0].totalPct, 19.5);
  assert.equal(report.clusteredPct, 19.5);
});

test("analyzeForensics distinguishes shared private funders, coordinated 15-min CEX bursts, non-burst CEX wallets, and bridge/mixer funders", () => {
  const madeAt = 1_760_000_000;
  const externalFunder = testWallet(999);

  const funders = new Map<string, SolFunderInfo>([
    // Shared private funder (external)
    [W[0], makeFunder(externalFunder, madeAt - 10_000)],
    [W[1], makeFunder(externalFunder, madeAt - 9_500)],
    // Coordinated Binance fresh-wallet burst across two Binance hot wallets within 600s (<= 900s)
    [W[2], makeFunder(BINANCE_1, madeAt - 1_200)],
    [W[3], makeFunder(BINANCE_2, madeAt - 600)],
    // Non-burst OKX wallets funded 2 hours apart (> 900s) -> must NOT cluster
    [W[4], makeFunder(OKX_1, madeAt - 20_000)],
    [W[5], makeFunder(OKX_1, madeAt - 12_000)],
    // Single FixedFloat bridge-funded wallet -> ALWAYS in bridgeFunded even solo
    [W[6], makeFunder(FIXEDFLOAT, madeAt - 200_000)],
    // Single Privacy Cash mixer-funded wallet -> ALWAYS in bridgeFunded + fresh
    [W[7], makeFunder(PRIVACY_CASH_POOL, madeAt - 500)],
    // Old Binance wallet (30 days before launch) -> NOT fresh, NOT in burst
    [W[8], makeFunder(BINANCE_1, madeAt - 30 * 86_400)],
  ]);

  const report = analyzeForensics({
    creator: CREATOR,
    birthSlot: 330_000_000,
    madeAt,
    holders: [
      { address: W[0], pct: 8 },
      { address: W[1], pct: 6 },
      { address: W[2], pct: 5 },
      { address: W[3], pct: 4 },
      { address: W[4], pct: 3 },
      { address: W[5], pct: 2.5 },
      { address: W[6], pct: 2 },
      { address: W[7], pct: 1.5 },
      { address: W[8], pct: 1 },
    ],
    funders,
  });

  // Two clusters: Shared private funder (14%) and Coordinated Binance cluster (9%)
  assert.equal(report.clusters.length, 2);
  assert.equal(report.clusters[0].kind, "funder");
  assert.equal(report.clusters[0].root, externalFunder);
  assert.equal(report.clusters[0].totalPct, 14);
  assert.deepEqual(report.clusters[0].wallets, [W[0], W[1]]);

  assert.equal(report.clusters[1].kind, "bridge");
  assert.equal(report.clusters[1].label, "Coordinated Binance cluster");
  assert.equal(report.clusters[1].totalPct, 9);
  assert.deepEqual(report.clusters[1].wallets, [W[2], W[3]]);

  assert.equal(report.clusteredPct, 23);

  // OKX non-burst wallets are fresh, NOT clustered, NOT bridgeFunded
  const byAddr = new Map(report.nodes.map((n) => [n.address, n]));
  assert.equal(byAddr.get(W[4])!.clusterId, null);
  assert.equal(byAddr.get(W[5])!.clusterId, null);
  assert.equal(byAddr.get(W[4])!.roles.includes("bridge"), false);
  assert.equal(byAddr.get(W[4])!.roles.includes("fresh"), true);
  assert.equal(byAddr.get(W[8])!.roles.includes("fresh"), false);

  // bridgeFunded includes Coordinated Binance burst (W[2], W[3]) + FixedFloat (W[6]) + Privacy Cash (W[7])
  assert.deepEqual(report.bridgeFunded, {
    count: 4,
    pct: 12.5,
    wallets: [W[2], W[3], W[6], W[7]],
  });

  // freshWallets includes every wallet funded in [madeAt - 86_400, madeAt + 300]
  assert.deepEqual(report.freshWallets.wallets, [W[0], W[1], W[2], W[3], W[4], W[5], W[7]]);
  assert.equal(report.freshWallets.count, 7);
});

test("analyzeForensics performs transitive Union-Find merging and links 0%-creator transfers/funders cleanly", () => {
  const birthSlot = 340_000_000;
  const madeAt = 1_760_000_000;
  const sharedFunder = testWallet(777);

  // Chain: W[0] -> W[1] (transfer), W[1] & W[2] (shared funder), W[2] & W[3] (Block-0 bundle)
  // Plus 0%-balance CREATOR funded W[10] directly -> synthetic creator hub links CREATOR <-> W[10]
  const report = analyzeForensics({
    creator: CREATOR,
    birthSlot,
    madeAt,
    supply: 1_000_000,
    hasWholeBuysData: false,
    holders: [
      { address: W[0], pct: 10, firstSlot: birthSlot + 50, buys: 1 },
      { address: W[1], pct: 7, firstSlot: birthSlot + 55, buys: 0 },
      { address: W[2], pct: 6, firstSlot: birthSlot, buys: 1 },
      { address: W[3], pct: 5, firstSlot: birthSlot, buys: 1 },
      { address: W[10], pct: 4, firstSlot: birthSlot + 30, buys: 1 },
      // Excluded pool/vault address must be filtered out
      { address: W[15], pct: 50, firstSlot: birthSlot, buys: 0 },
    ],
    transfers: [{ from: W[0], to: W[1], amount: 70_000, slot: birthSlot + 55 }],
    funders: new Map<string, SolFunderInfo>([
      [W[1], makeFunder(sharedFunder, madeAt - 3_600)],
      [W[2], makeFunder(sharedFunder, madeAt - 3_500)],
      [W[10], makeFunder(CREATOR, madeAt - 1_000)],
    ]),
    excludeOwners: new Set([W[15]]),
  });

  // Excluded holder removed; synthetic 0% creator hub included because it funded W[10]
  assert.equal(report.nodes.some((n) => n.address === W[15]), false);
  assert.equal(report.clusters.length, 2);

  // Cluster 1: transitively merged {W[0], W[1], W[2], W[3]} = 28%
  assert.equal(report.clusters[0].count, 4);
  assert.equal(report.clusters[0].totalPct, 28);
  assert.equal(report.clusters[0].kind, "transfer");
  assert.deepEqual(report.clusters[0].wallets, [W[0], W[1], W[2], W[3]]);

  // Cluster 2: Creator funded cluster {W[10], CREATOR} = 4% (creator pct is 0%)
  assert.equal(report.clusters[1].count, 2);
  assert.equal(report.clusters[1].totalPct, 4);
  assert.equal(report.clusters[1].kind, "funder");
  assert.equal(report.clusters[1].root, CREATOR);
  assert.equal(report.clusters[1].label, "Creator funded cluster");

  assert.equal(report.clusteredPct, 32);

  // Every edge endpoint must exist in report.nodes
  const nodeAddrs = new Set(report.nodes.map((n) => n.address));
  assert.ok(report.edges.length >= 4);
  for (const edge of report.edges) {
    assert.ok(nodeAddrs.has(edge.from), `Dangling edge.from: ${edge.from}`);
    assert.ok(nodeAddrs.has(edge.to), `Dangling edge.to: ${edge.to}`);
  }

  // W[1] received 7% via direct transfer -> marked hidden even when hasWholeBuysData is false
  assert.deepEqual(report.hiddenSplits, { count: 1, pct: 7, wallets: [W[1]] });
});

test("analyzeForensics enforces node (30), cluster (12), and edge (80) caps and handles empty input cleanly", () => {
  const empty = analyzeForensics({
    creator: null,
    birthSlot: null,
    madeAt: null,
    holders: [],
  });
  assert.equal(empty.analyzedHolders, 0);
  assert.equal(empty.clusteredPct, 0);
  assert.deepEqual(empty.clusters, []);
  assert.deepEqual(empty.nodes, []);
  assert.deepEqual(empty.edges, []);

  // 35 holders grouped into 15 independent pairs -> capped at 30 nodes and 12 clusters
  const manyHolders = Array.from({ length: 35 }, (_, i) => ({
    address: W[i],
    pct: Math.round((3.5 - i * 0.08) * 100) / 100,
  }));
  const funders = new Map<string, SolFunderInfo>();
  for (let pair = 0; pair < 15; pair++) {
    const f = testWallet(500 + pair);
    funders.set(W[pair * 2], makeFunder(f, 1_760_000_000 - 100));
    funders.set(W[pair * 2 + 1], makeFunder(f, 1_760_000_000 - 90));
  }

  const capped = analyzeForensics({
    creator: null,
    birthSlot: null,
    madeAt: 1_760_000_000,
    holders: manyHolders,
    funders,
  });

  assert.equal(capped.nodes.length, 30);
  assert.equal(capped.analyzedHolders, 30);
  assert.equal(capped.clusters.length, 12);
  assert.ok(capped.edges.length <= 80);
  // Clusters sorted strictly descending by totalPct
  for (let i = 1; i < capped.clusters.length; i++) {
    assert.ok(capped.clusters[i - 1].totalPct >= capped.clusters[i].totalPct);
  }
});
