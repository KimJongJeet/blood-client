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
const W = Array.from({ length: 65 }, (_, i) => testWallet(100 + i));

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
  assert.ok(KNOWN_FUNDERS.size >= 50, `Expected >= 50 verified funders, got ${KNOWN_FUNDERS.size}`);

  let cexCount = 0;
  let bridgeCount = 0;
  let mixerCount = 0;
  let botCount = 0;

  for (const [address, info] of KNOWN_FUNDERS) {
    assert.match(address, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, `Invalid base58 format: ${address}`);
    const decoded = decodeBase58(address);
    assert.ok(decoded, `Failed base58 decode: ${address}`);
    assert.equal(decoded.length, 32, `Expected 32-byte pubkey for ${address}, got ${decoded.length}`);
    assert.ok(info.label.trim().length > 0, `Empty label for ${address}`);
    assert.ok(
      info.kind === "cex" || info.kind === "bridge" || info.kind === "mixer" || info.kind === "bot",
      `Unexpected funder kind for ${address}: ${info.kind}`,
    );
    if (info.kind === "cex") cexCount++;
    if (info.kind === "bridge") bridgeCount++;
    if (info.kind === "mixer") mixerCount++;
    if (info.kind === "bot") botCount++;
  }

  assert.ok(cexCount >= 20);
  assert.ok(bridgeCount >= 14);
  assert.ok(mixerCount >= 3);
  assert.ok(botCount >= 10);
  assert.deepEqual(KNOWN_FUNDERS.get(BINANCE_1), { label: "Binance", kind: "cex" });
  assert.deepEqual(KNOWN_FUNDERS.get(OKX_1), { label: "OKX", kind: "cex" });
  assert.deepEqual(KNOWN_FUNDERS.get(CHANGENOW), { label: "ChangeNOW", kind: "bridge" });
  assert.deepEqual(KNOWN_FUNDERS.get(FIXEDFLOAT), { label: "FixedFloat", kind: "bridge" });
  assert.deepEqual(KNOWN_FUNDERS.get(PRIVACY_CASH_POOL), { label: "Privacy Cash", kind: "mixer" });
  assert.deepEqual(KNOWN_FUNDERS.get("9yMwSPk9mrXSN7yDHUuZurAh1sjbJsfpUqjZ7SvVtdco"), {
    label: "Trojan",
    kind: "bot",
  });
  assert.deepEqual(KNOWN_FUNDERS.get("CCTPmbSD7gX1bxKPAmg77w8oFzNFpaQiQUWD43TKaecd"), {
    label: "Circle CCTP",
    kind: "bridge",
  });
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

  // Cluster 2: Creator funded cluster {W[10]} rooted at 0%-balance CREATOR hub (hub excluded from count/wallets)
  assert.equal(report.clusters[1].count, 1);
  assert.deepEqual(report.clusters[1].wallets, [W[10]]);
  assert.equal(report.clusters[1].totalPct, 4);
  assert.equal(report.clusters[1].kind, "funder");
  assert.equal(report.clusters[1].root, CREATOR);
  assert.equal(report.clusters[1].rootLabel, "Creator");
  assert.equal(report.clusters[1].label, "Creator funded cluster");

  const nodeByAddr = new Map(report.nodes.map((n) => [n.address, n]));
  assert.equal(nodeByAddr.get(CREATOR)?.isHub, true);
  assert.equal(nodeByAddr.get(CREATOR)?.hubLabel, "Creator");
  assert.equal(nodeByAddr.get(CREATOR)?.clusterId, report.clusters[1].id);
  assert.equal(nodeByAddr.get(sharedFunder)?.isHub, true);
  assert.equal(nodeByAddr.get(sharedFunder)?.hubLabel, "Mother wallet");
  assert.equal(nodeByAddr.get(sharedFunder)?.clusterId, report.clusters[0].id);
  assert.equal(report.analyzedHolders, 5);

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

test("analyzeForensics enforces holder (48), hub (+10 / 58 total), cluster (16), and edge (140) caps and handles empty input cleanly", () => {
  const empty = analyzeForensics({
    creator: null,
    birthSlot: null,
    madeAt: null,
    holders: [],
  });
  assert.equal(empty.analyzedHolders, 0);
  assert.equal(empty.clusteredPct, 0);
  assert.equal(empty.cabalPct, 0);
  assert.deepEqual(empty.clusters, []);
  assert.deepEqual(empty.nodes, []);
  assert.deepEqual(empty.edges, []);
  assert.deepEqual(empty.multiHopTrees, { count: 0, pct: 0, wallets: [] });
  assert.deepEqual(empty.syncWaves, { count: 0, pct: 0, wallets: [] });
  assert.equal(empty.creatorFunder, null);

  // 60 holders grouped into 20 independent shared-funder pairs -> capped at 48 holders, <=10 hubs (<=58 total), 16 clusters, <=140 edges
  const manyHolders = Array.from({ length: 60 }, (_, i) => ({
    address: W[i],
    pct: Math.round((2.2 - i * 0.03) * 100) / 100,
  }));
  const funders = new Map<string, SolFunderInfo>();
  for (let pair = 0; pair < 20; pair++) {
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

  const holderNodes = capped.nodes.filter((n) => !n.isHub);
  const hubNodes = capped.nodes.filter((n) => n.isHub);
  assert.equal(holderNodes.length, 48);
  assert.equal(capped.analyzedHolders, 48);
  assert.ok(hubNodes.length <= 10);
  assert.ok(capped.nodes.length <= 58);
  assert.equal(capped.clusters.length, 16);
  assert.ok(capped.edges.length <= 140);

  const nodeAddrs = new Set(capped.nodes.map((n) => n.address));
  for (const edge of capped.edges) {
    assert.ok(nodeAddrs.has(edge.from), `Dangling edge.from: ${edge.from}`);
    assert.ok(nodeAddrs.has(edge.to), `Dangling edge.to: ${edge.to}`);
  }
  // Clusters sorted strictly descending by totalPct
  for (let i = 1; i < capped.clusters.length; i++) {
    assert.ok(capped.clusters[i - 1].totalPct >= capped.clusters[i].totalPct);
  }
});

test("analyzeForensics detects 2-hop grandparent ancestry trees (private mother & 24h bridge) without false positives", () => {
  const madeAt = 1_760_000_000;
  const privateGp = testWallet(801);
  const parentA = testWallet(802);
  const parentB = testWallet(803);
  const bridgeParentA = testWallet(804);
  const bridgeParentB = testWallet(805);
  const oldBridgeParentA = testWallet(806);
  const oldBridgeParentB = testWallet(807);
  const cexParentA = testWallet(808);
  const cexParentB = testWallet(809);
  const sameParent = testWallet(810);
  const sameParentGp = testWallet(811);

  const funders = new Map<string, SolFunderInfo>([
    // Private 2-hop tree: privateGp -> parentA -> W[0], privateGp -> parentB -> W[1]
    [W[0], makeFunder(parentA, madeAt - 1_200, { fundedSol: 3.1 })],
    [W[1], makeFunder(parentB, madeAt - 1_000, { fundedSol: 2.9 })],
    // 24h FixedFloat 2-hop tree: FIXEDFLOAT -> bridgeParentA -> W[2], FIXEDFLOAT -> bridgeParentB -> W[3]
    [W[2], makeFunder(bridgeParentA, madeAt - 600, { fundedSol: 1.5 })],
    [W[3], makeFunder(bridgeParentB, madeAt - 500, { fundedSol: 1.5 })],
    // Ancient (>24h) FixedFloat grandparent -> must NOT form hop2 tree
    [W[4], makeFunder(oldBridgeParentA, madeAt - 2_000)],
    [W[5], makeFunder(oldBridgeParentB, madeAt - 1_800)],
    // Generic CEX grandparent -> must NOT form hop2 tree
    [W[6], makeFunder(cexParentA, madeAt - 900)],
    [W[7], makeFunder(cexParentB, madeAt - 800)],
    // Same private parent -> 1-hop Mother wallet, NOT hop2
    [W[8], makeFunder(sameParent, madeAt - 300, { fundedSol: 1.2 })],
    [W[9], makeFunder(sameParent, madeAt - 280, { fundedSol: 1.3 })],
  ]);

  const grandparents = new Map<string, SolFunderInfo>([
    [parentA, makeFunder(privateGp, madeAt - 100_000, { fundedSol: 10 })],
    [parentB, makeFunder(privateGp, madeAt - 95_000, { fundedSol: 10 })],
    [bridgeParentA, makeFunder(FIXEDFLOAT, madeAt - 4_000, { fundedSol: 5 })],
    [bridgeParentB, makeFunder(FIXEDFLOAT, madeAt - 3_600, { fundedSol: 5 })],
    [oldBridgeParentA, makeFunder(FIXEDFLOAT, madeAt - 20 * 86_400, { fundedSol: 4 })],
    [oldBridgeParentB, makeFunder(FIXEDFLOAT, madeAt - 20 * 86_400, { fundedSol: 4 })],
    [cexParentA, makeFunder(BINANCE_1, madeAt - 1_500, { fundedSol: 8 })],
    [cexParentB, makeFunder(BINANCE_1, madeAt - 1_400, { fundedSol: 8 })],
    [sameParent, makeFunder(sameParentGp, madeAt - 5_000, { fundedSol: 5 })],
  ]);

  const report = analyzeForensics({
    creator: null,
    birthSlot: 350_000_000,
    madeAt,
    holders: [
      { address: W[0], pct: 9 },
      { address: W[1], pct: 7 },
      { address: W[2], pct: 5 },
      { address: W[3], pct: 4 },
      { address: W[4], pct: 3 },
      { address: W[5], pct: 2.5 },
      { address: W[6], pct: 2 },
      { address: W[7], pct: 1.5 },
      { address: W[8], pct: 1.2 },
      { address: W[9], pct: 1.1 },
    ],
    funders,
    grandparents,
  });

  // 3 clusters: private 2-hop (16%), FixedFloat 2-hop (9%), 1-hop sameParent mother wallet (2.3%)
  assert.equal(report.clusters.length, 3);
  assert.equal(report.analyzedHolders, 10);

  const privateHop2 = report.clusters[0];
  assert.equal(privateHop2.kind, "hop2");
  assert.equal(privateHop2.hopDepth, 2);
  assert.equal(privateHop2.root, privateGp);
  assert.equal(privateHop2.rootLabel, "2-hop mother");
  assert.deepEqual(privateHop2.wallets, [W[0], W[1]]);
  assert.equal(privateHop2.count, 2);
  assert.equal(privateHop2.totalPct, 16);
  assert.equal(privateHop2.totalFundedSol, 6);

  const bridgeHop2 = report.clusters[1];
  assert.equal(bridgeHop2.kind, "hop2");
  assert.equal(bridgeHop2.hopDepth, 2);
  assert.equal(bridgeHop2.root, FIXEDFLOAT);
  assert.equal(bridgeHop2.rootLabel, "FixedFloat");
  assert.deepEqual(bridgeHop2.wallets, [W[2], W[3]]);
  assert.equal(bridgeHop2.totalPct, 9);

  const mother1Hop = report.clusters[2];
  assert.equal(mother1Hop.kind, "funder");
  assert.equal(mother1Hop.hopDepth, 1);
  assert.equal(mother1Hop.root, sameParent);

  // multiHopTrees contains ONLY W[0], W[1], W[2], W[3]
  assert.deepEqual(report.multiHopTrees, { count: 4, pct: 25, wallets: [W[0], W[1], W[2], W[3]] });

  // Grandparent hubs injected with directed hop2 edges
  const byAddr = new Map(report.nodes.map((n) => [n.address, n]));
  assert.equal(byAddr.get(privateGp)?.isHub, true);
  assert.equal(byAddr.get(privateGp)?.hubLabel, "2-hop mother");
  assert.equal(byAddr.get(FIXEDFLOAT)?.isHub, true);
  assert.equal(byAddr.get(FIXEDFLOAT)?.hubLabel, "FixedFloat");

  // Node grandparent fields populated on holders with private parent funders
  assert.equal(byAddr.get(W[0])?.grandparent, privateGp);
  assert.equal(byAddr.get(W[0])?.grandparentKind, "wallet");
  assert.equal(byAddr.get(W[0])?.grandparentSol, 10);
  assert.equal(byAddr.get(W[2])?.grandparent, FIXEDFLOAT);
  assert.equal(byAddr.get(W[2])?.grandparentLabel, "FixedFloat");
  assert.equal(byAddr.get(W[2])?.grandparentKind, "bridge");

  const hop2Edges = report.edges.filter((e) => e.kind === "hop2");
  assert.equal(hop2Edges.length, 4);
  assert.ok(hop2Edges.every((e) => e.directed === true));
  assert.ok(hop2Edges.some((e) => e.from === FIXEDFLOAT && e.to === W[2] && e.label === "2-hop via FixedFloat"));
  assert.ok(hop2Edges.some((e) => e.from === privateGp && e.to === W[0] && e.label === "2-hop mother tree"));

  // Old bridge & CEX grandparent wallets stay unclustered and untagged for hop2
  for (const addr of [W[4], W[5], W[6], W[7]]) {
    assert.equal(byAddr.get(addr)?.clusterId, null);
    assert.equal(byAddr.get(addr)?.roles.includes("hop2"), false);
  }
});

test("analyzeForensics detects creator-ancestor collusion (1-hop & 2-hop) and populates creatorFunder summary", () => {
  const madeAt = 1_760_000_000;
  const devFunder = testWallet(850);
  const devGrandparent = testWallet(851);
  const muleParent1 = testWallet(852);
  const muleParent2 = testWallet(853);
  const muleParent3 = testWallet(854);

  const funders = new Map<string, SolFunderInfo>([
    // W[0] shares creator's exact private funder (1-hop shared dev funder)
    [W[0], makeFunder(devFunder, madeAt - 4_000, { fundedSol: 2 })],
    // W[1]'s grandparent is devFunder (2-hop dev tree)
    [W[1], makeFunder(muleParent1, madeAt - 3_000, { fundedSol: 3 })],
    // W[2]'s grandparent is CREATOR itself (2-hop dev tree)
    [W[2], makeFunder(muleParent2, madeAt - 2_000, { fundedSol: 1.5 })],
    // W[3]'s grandparent is devGrandparent (2-hop dev tree)
    [W[3], makeFunder(muleParent3, madeAt - 1_500, { fundedSol: 2.5 })],
    // Unrelated holder funded by Binance -> must NOT collude with dev
    [W[4], makeFunder(BINANCE_1, madeAt - 1_000, { fundedSol: 5 })],
  ]);

  const grandparents = new Map<string, SolFunderInfo>([
    [devFunder, makeFunder(devGrandparent, madeAt - 50_000, { fundedSol: 20 })],
    [muleParent1, makeFunder(devFunder, madeAt - 10_000, { fundedSol: 4 })],
    [muleParent2, makeFunder(CREATOR, madeAt - 8_000, { fundedSol: 2 })],
    [muleParent3, makeFunder(devGrandparent, madeAt - 45_000, { fundedSol: 6 })],
  ]);

  const report = analyzeForensics({
    creator: CREATOR,
    birthSlot: 360_000_000,
    madeAt,
    creatorFunder: makeFunder(devFunder, madeAt - 5_000, { fundedSol: 4.5 }),
    holders: [
      { address: W[0], pct: 6 },
      { address: W[1], pct: 5 },
      { address: W[2], pct: 4 },
      { address: W[3], pct: 3 },
      { address: W[4], pct: 2 },
    ],
    funders,
    grandparents,
  });

  assert.deepEqual(report.creatorFunder, {
    address: devFunder,
    label: null,
    kind: "wallet",
    fundedSol: 4.5,
    fundedAt: madeAt - 5_000,
    grandparent: devGrandparent,
    grandparentLabel: null,
    grandparentKind: "wallet",
  });

  // Creator injected as 0%-balance hub; W[0..3] merged into one dev-linked 2-hop cluster (18%)
  const byAddr = new Map(report.nodes.map((n) => [n.address, n]));
  assert.equal(byAddr.get(CREATOR)?.isHub, true);
  assert.equal(byAddr.get(CREATOR)?.hubLabel, "Creator");
  assert.equal(report.analyzedHolders, 5);
  assert.equal(report.clusters.length, 1);
  assert.equal(report.clusters[0].kind, "hop2");
  assert.equal(report.clusters[0].hopDepth, 2);
  assert.equal(report.clusters[0].label, "2-hop dev cluster");
  assert.equal(report.clusters[0].count, 4);
  assert.equal(report.clusters[0].totalPct, 18);
  assert.deepEqual(report.clusters[0].wallets, [W[0], W[1], W[2], W[3]]);

  // W[0] & W[3] also form a 2-hop tree via devGrandparent, alongside W[1] (devFunder gp) and W[2] (CREATOR gp)
  assert.deepEqual(report.multiHopTrees, { count: 4, pct: 18, wallets: [W[0], W[1], W[2], W[3]] });
  assert.equal(byAddr.get(W[4])?.clusterId, null);
  assert.ok(report.edges.some((e) => e.label === "Shared dev funder"));
  assert.ok(report.edges.some((e) => e.label === "2-hop dev tree" && e.kind === "hop2"));

  // Pure 1-hop shared dev funder (no shared grandparent) produces a funder cluster with hopDepth 1 and no hop2 tag
  const shared1Hop = analyzeForensics({
    creator: CREATOR,
    birthSlot: 360_000_000,
    madeAt,
    creatorFunder: makeFunder(devFunder, madeAt - 5_000, { fundedSol: 4.5 }),
    holders: [{ address: W[0], pct: 7 }],
    funders: new Map<string, SolFunderInfo>([
      [W[0], makeFunder(devFunder, madeAt - 4_000, { fundedSol: 2 })],
    ]),
  });
  assert.equal(shared1Hop.clusters.length, 1);
  assert.equal(shared1Hop.clusters[0].kind, "funder");
  assert.equal(shared1Hop.clusters[0].hopDepth, 1);
  assert.equal(shared1Hop.clusters[0].label, "Shared dev funder cluster");
  assert.equal(shared1Hop.multiHopTrees?.count, 0);
  assert.equal(shared1Hop.nodes.find((n) => n.address === W[0])?.roles.includes("hop2"), false);
  assert.ok(shared1Hop.edges.some((e) => e.label === "Shared dev funder" && e.kind === "funder"));

  // Verify CEX creator funder does NOT false-positively link a holder who also withdrew from Binance
  const cexReport = analyzeForensics({
    creator: CREATOR,
    birthSlot: 360_000_000,
    madeAt,
    creatorFunder: makeFunder(BINANCE_1, madeAt - 5_000, { fundedSol: 5 }),
    holders: [
      { address: W[0], pct: 8 },
      { address: W[1], pct: 6 },
    ],
    funders: new Map<string, SolFunderInfo>([
      [W[0], makeFunder(BINANCE_1, madeAt - 4_000, { fundedSol: 3 })],
    ]),
  });
  assert.equal(cexReport.clusters.length, 0);
  assert.equal(cexReport.nodes.some((n) => n.address === CREATOR), false);
});

test("analyzeForensics injects 0%-balance Distributor Hub and Mother Wallet / Entity radial hubs with rich edge & cluster metadata", () => {
  const madeAt = 1_760_000_000;
  const birthSlot = 370_000_000;
  const distributor = testWallet(901);
  const motherWallet = testWallet(902);

  const report = analyzeForensics({
    creator: null,
    birthSlot,
    madeAt,
    supply: 1_000_000_000,
    holders: [
      // 3 holders fed SPL tokens by a 0%-balance external Distributor
      { address: W[0], pct: 6, buys: 0, sells: 2, firstSlot: birthSlot + 15 },
      { address: W[1], pct: 5, buys: 0, sells: 0, firstSlot: birthSlot + 16 },
      { address: W[2], pct: 4, buys: 0, sells: 1, firstSlot: birthSlot + 17 },
      // 3 holders funded by an external Mother Wallet within 42s totaling 4.8 SOL
      { address: W[3], pct: 4.5, buys: 1, sells: 0, firstSlot: birthSlot + 20 },
      { address: W[4], pct: 3.5, buys: 1, sells: 1, firstSlot: birthSlot + 22 },
      { address: W[5], pct: 3, buys: 2, sells: 0, firstSlot: birthSlot + 25 },
      // 2 holders funded in a coordinated FixedFloat 15-min burst
      { address: W[6], pct: 2.5, buys: 1, sells: 0, firstSlot: birthSlot + 30 },
      { address: W[7], pct: 2, buys: 1, sells: 0, firstSlot: birthSlot + 31 },
    ],
    transfers: [
      { from: distributor, to: W[0], amount: 60_000_000, slot: birthSlot + 15 },
      { from: distributor, to: W[1], amount: 50_000_000, slot: birthSlot + 16 },
      { from: distributor, to: W[2], amount: 40_000_000, slot: birthSlot + 17 },
    ],
    funders: new Map<string, SolFunderInfo>([
      [W[3], makeFunder(motherWallet, madeAt - 200, { fundedSol: 1.8 })],
      [W[4], makeFunder(motherWallet, madeAt - 180, { fundedSol: 1.6 })],
      [W[5], makeFunder(motherWallet, madeAt - 158, { fundedSol: 1.4 })],
      [W[6], makeFunder(FIXEDFLOAT, madeAt - 600, { fundedSol: 2.2 })],
      [W[7], makeFunder(FIXEDFLOAT, madeAt - 480, { fundedSol: 1.8 })],
    ]),
  });

  // analyzedHolders counts ONLY real holders (8), excluding the 3 injected 0% hubs
  assert.equal(report.analyzedHolders, 8);
  assert.equal(report.nodes.length, 11);
  assert.equal(report.clusters.length, 3);

  const byAddr = new Map(report.nodes.map((n) => [n.address, n]));

  // Verify sells, fundedSol, and firstSlot preserved on holder nodes
  assert.equal(byAddr.get(W[0])?.sells, 2);
  assert.equal(byAddr.get(W[0])?.firstSlot, birthSlot + 15);
  assert.equal(byAddr.get(W[3])?.fundedSol, 1.8);

  // Cluster 1: Distributor hub (15%)
  const distCluster = report.clusters[0];
  assert.equal(distCluster.kind, "transfer");
  assert.equal(distCluster.root, distributor);
  assert.equal(distCluster.rootLabel, "Distributor");
  assert.equal(distCluster.count, 3);
  assert.deepEqual(distCluster.wallets, [W[0], W[1], W[2]]);
  assert.equal(distCluster.totalPct, 15);
  assert.equal(byAddr.get(distributor)?.isHub, true);
  assert.equal(byAddr.get(distributor)?.hubLabel, "Distributor");
  assert.ok(byAddr.get(distributor)?.roles.includes("distributor"));
  assert.equal(byAddr.get(distributor)?.clusterId, distCluster.id);

  const distEdges = report.edges.filter((e) => e.from === distributor && e.kind === "transfer");
  assert.equal(distEdges.length, 3);
  assert.ok(distEdges.every((e) => e.directed === true && e.pct !== null && e.slot !== null));

  // Cluster 2: Mother wallet radial hub (11%, 42s window, 4.8 SOL total)
  const motherCluster = report.clusters[1];
  assert.equal(motherCluster.kind, "funder");
  assert.equal(motherCluster.root, motherWallet);
  assert.equal(motherCluster.rootLabel, "Mother wallet");
  assert.equal(motherCluster.count, 3);
  assert.deepEqual(motherCluster.wallets, [W[3], W[4], W[5]]);
  assert.equal(motherCluster.windowSec, 42);
  assert.equal(motherCluster.totalFundedSol, 4.8);
  assert.equal(motherCluster.evidence, "3 wallets funded in 42s · 4.8 SOL total");
  assert.equal(byAddr.get(motherWallet)?.isHub, true);
  assert.equal(byAddr.get(motherWallet)?.hubLabel, "Mother wallet");

  const motherEdges = report.edges.filter((e) => e.from === motherWallet && e.kind === "funder");
  assert.equal(motherEdges.length, 3);
  assert.ok(motherEdges.every((e) => e.directed === true && typeof e.sol === "number" && e.sol > 0));

  // Cluster 3: Entity hub (FixedFloat burst, 4.5%)
  const ffCluster = report.clusters[2];
  assert.equal(ffCluster.kind, "bridge");
  assert.equal(ffCluster.root, FIXEDFLOAT);
  assert.equal(ffCluster.rootLabel, "FixedFloat");
  assert.equal(ffCluster.count, 2);
  assert.deepEqual(ffCluster.wallets, [W[6], W[7]]);
  assert.equal(ffCluster.windowSec, 120);
  assert.equal(ffCluster.totalFundedSol, 4);
  assert.equal(byAddr.get(FIXEDFLOAT)?.isHub, true);
  assert.equal(byAddr.get(FIXEDFLOAT)?.hubLabel, "FixedFloat");
  const ffEdges = report.edges.filter((e) => e.from === FIXEDFLOAT && e.kind === "bridge");
  assert.equal(ffEdges.length, 2);
  assert.ok(ffEdges.every((e) => e.directed === true));
});

test("analyzeForensics detects synchronized post-launch same-slot buy waves (3+ non-creator wallets)", () => {
  const birthSlot = 380_000_000;
  const report = analyzeForensics({
    creator: CREATOR,
    birthSlot,
    madeAt: 1_760_000_000,
    holders: [
      { address: CREATOR, pct: 3, firstSlot: birthSlot + 5, buys: 1 }, // creator excluded from sync wave
      { address: W[0], pct: 5, firstSlot: birthSlot + 5, buys: 1 },
      { address: W[1], pct: 4, firstSlot: birthSlot + 5, buys: 1 },
      { address: W[2], pct: 3.5, firstSlot: birthSlot + 5, buys: 1 },
      // Only 2 wallets in slot +12 -> must NOT form a sync wave
      { address: W[3], pct: 2.5, firstSlot: birthSlot + 12, buys: 1 },
      { address: W[4], pct: 2, firstSlot: birthSlot + 12, buys: 1 },
      // 3 wallets in late slot +40 -> forms a second sync wave
      { address: W[5], pct: 2, firstSlot: birthSlot + 40, buys: 1 },
      { address: W[6], pct: 1.5, firstSlot: birthSlot + 40, buys: 1 },
      { address: W[7], pct: 1, firstSlot: birthSlot + 40, buys: 1 },
    ],
  });

  assert.equal(report.clusters.length, 2);
  assert.equal(report.clusters[0].kind, "sync");
  assert.equal(report.clusters[0].label, "Same-slot buy wave");
  assert.equal(report.clusters[0].evidence, "3 wallets bought in slot +5");
  assert.equal(report.clusters[0].count, 3);
  assert.equal(report.clusters[0].totalPct, 12.5);
  assert.deepEqual(report.clusters[0].wallets, [W[0], W[1], W[2]]);

  assert.equal(report.clusters[1].kind, "sync");
  assert.equal(report.clusters[1].evidence, "3 wallets bought in slot +40");
  assert.deepEqual(report.clusters[1].wallets, [W[5], W[6], W[7]]);

  assert.deepEqual(report.syncWaves, {
    count: 6,
    pct: 17,
    wallets: [W[0], W[1], W[2], W[5], W[6], W[7]],
  });

  const byAddr = new Map(report.nodes.map((n) => [n.address, n]));
  assert.equal(byAddr.get(CREATOR)?.roles.includes("sync"), false);
  assert.equal(byAddr.get(W[3])?.roles.includes("sync"), false);
  assert.equal(byAddr.get(W[4])?.roles.includes("sync"), false);
  assert.ok(report.edges.every((e) => e.kind === "sync" && e.slot !== null));
});

test("analyzeForensics computes deduplicated cabalPct across overlapping roles and excludes solo non-cabal holders & hubs", () => {
  const birthSlot = 390_000_000;
  const madeAt = 1_760_000_000;
  const motherWallet = testWallet(950);
  const gpWallet = testWallet(951);
  const p1 = testWallet(952);
  const p2 = testWallet(953);

  const report = analyzeForensics({
    creator: CREATOR,
    birthSlot,
    madeAt,
    supply: 1_000_000,
    hasWholeBuysData: true,
    holders: [
      // Creator: 4% (in cabal)
      { address: CREATOR, pct: 4, firstSlot: birthSlot, buys: 1 },
      // Overlapping bundler + hidden + hop2 + cluster: 6% (must count ONCE, not 4x!)
      { address: W[0], pct: 6, firstSlot: birthSlot, buys: 0, receivedPct: 6 },
      // Second hop2 holder: 3% (in cabal)
      { address: W[1], pct: 3, firstSlot: birthSlot + 50, buys: 1 },
      // Delayed solo holder (+3): 2.5% (in cabal)
      { address: W[2], pct: 2.5, firstSlot: birthSlot + 3, buys: 1 },
      // Mother-wallet clustered pair: 2% + 1.5% = 3.5% (in cabal)
      { address: W[3], pct: 2, firstSlot: birthSlot + 60, buys: 1 },
      { address: W[4], pct: 1.5, firstSlot: birthSlot + 61, buys: 1 },
      // Non-cabal solo fresh OKX buyer: 5% (NOT in cabal!)
      { address: W[5], pct: 5, firstSlot: birthSlot + 100, buys: 1 },
      // Non-cabal solo FixedFloat buyer (not clustered): 4% (NOT in cabal!)
      { address: W[6], pct: 4, firstSlot: birthSlot + 120, buys: 1 },
      // Non-cabal clean retail holder: 8% (NOT in cabal!)
      { address: W[7], pct: 8, firstSlot: birthSlot + 200, buys: 2 },
    ],
    transfers: [{ from: CREATOR, to: W[0], amount: 60_000, slot: birthSlot }],
    funders: new Map<string, SolFunderInfo>([
      [W[0], makeFunder(p1, madeAt - 500)],
      [W[1], makeFunder(p2, madeAt - 450)],
      [W[3], makeFunder(motherWallet, madeAt - 300)],
      [W[4], makeFunder(motherWallet, madeAt - 280)],
      [W[5], makeFunder(OKX_1, madeAt - 1_200)],
      [W[6], makeFunder(FIXEDFLOAT, madeAt - 200_000)],
    ]),
    grandparents: new Map<string, SolFunderInfo>([
      [p1, makeFunder(gpWallet, madeAt - 5_000)],
      [p2, makeFunder(gpWallet, madeAt - 4_800)],
    ]),
  });

  // Verify W[0] holds overlapping roles yet cabalPct never double-counts it
  const w0 = report.nodes.find((n) => n.address === W[0])!;
  assert.ok(w0.roles.includes("bundler"));
  assert.ok(w0.roles.includes("hidden"));
  assert.ok(w0.roles.includes("hop2"));
  assert.ok(w0.roles.includes("cluster"));

  // Cabal union = CREATOR (4) + W[0] (6) + W[1] (3) + W[2] (2.5) + W[3] (2) + W[4] (1.5) = 19%
  assert.equal(report.cabalPct, 19);
  // Excludes W[5] (5%), W[6] (4%), W[7] (8%), and 0%-share injected hubs (gpWallet, motherWallet)
  assert.ok(report.nodes.some((n) => n.isHub && n.address === gpWallet));
  assert.ok(report.nodes.some((n) => n.isHub && n.address === motherWallet));
  assert.equal(report.analyzedHolders, 9);
});

test("parseNodeForensics decodes zero-RPC Blood SVM funders (1-hop, 2-hop, KNOWN_FUNDERS) and mint/LP safety", () => {
  const parent = testWallet(700);
  const parsed = parseNodeForensics({
    whole: 1,
    birthSlot: 512_000_000,
    maker: CREATOR,
    supply: 1_000_000_000,
    wallets: [[W[0], 50_000_000, 512_000_000, 1, 0, 0, 1]],
    transfers: [],
    funders: [
      [W[0], parent, 2.5, 1_798_470_000, 511_999_000],
      [parent, BINANCE_1, 14.0, 1_798_469_500, 511_998_000],
      [CREATOR, CHANGENOW, 3.2, 1_798_469_800, 511_998_500],
      // Invalid rows ignored cleanly
      ["bad", parent, 1.0, 1_798_470_000, 1],
      [W[1], W[1], 1.0, 1_798_470_000, 1],
      [W[2], SYSTEM_PROGRAM, 1.0, 1_798_470_000, 1],
    ],
    safety: {
      mintable: false,
      freezable: false,
      mutable: false,
      transferFeePct: 2.5,
      permanentDelegate: true,
      transferHook: false,
      defaultFrozen: false,
      closeAuthority: false,
      lockKind: "burned",
      locked: 100,
      lpMint: W[10],
    },
  });

  assert.ok(parsed);
  assert.equal(parsed.funders?.size, 3);

  const w0Funder = parsed.funders?.get(W[0]);
  assert.equal(w0Funder?.funder, parent);
  assert.equal(w0Funder?.fundedSol, 2.5);
  assert.equal(w0Funder?.fundedAt, 1_798_470_000);
  assert.equal(w0Funder?.funderKind, "wallet");
  assert.equal(w0Funder?.funderLabel, null);

  const parentFunder = parsed.funders?.get(parent);
  assert.equal(parentFunder?.funder, BINANCE_1);
  assert.equal(parentFunder?.funderKind, "cex");
  assert.equal(parentFunder?.funderLabel, "Binance");

  const creatorFunder = parsed.funders?.get(CREATOR);
  assert.equal(creatorFunder?.funder, CHANGENOW);
  assert.equal(creatorFunder?.funderKind, "bridge");
  assert.equal(creatorFunder?.funderLabel, "ChangeNOW");

  assert.deepEqual(parsed.safety, {
    mintable: false,
    freezable: false,
    mutable: false,
    transferFeePct: 2.5,
    permanentDelegate: true,
    transferHook: false,
    defaultFrozen: false,
    closeAuthority: false,
    lockKind: "burned",
    locked: 100,
    lpMint: W[10],
  });
});
