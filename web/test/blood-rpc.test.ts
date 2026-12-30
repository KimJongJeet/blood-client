import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { base58 } from "../src/lib/base58.ts";
import {
  BLOOD_RPC_CORS_HEADERS,
  BLOOD_RPC_METHODS,
  BLOOD_SOLANA_CORE_VERSION,
  BLOOD_SSE_ENDPOINT,
  BLOOD_WS_ENDPOINT,
  BLOOD_WS_SUBSCRIPTIONS,
  type BloodRpcDeps,
  buildRpcCapabilitySummary,
  createBloodRpcDispatcher,
  decodeSignedTransaction,
  decodeSplMintAccount,
  decodeTransactionBytes,
  deriveAssociatedTokenAddress,
  encodeSeedBatch,
  encodeSplTokenAccountBase64,
  envelopeContainsMethod,
  formatDasAsset,
  formatDasAssetsByOwner,
  formatStateBlockAsRpc,
  formatStateTokenAccountsByOwner,
  formatStateTxAsRpc,
  formatTokenAccountsByOwner,
  formatTokenUiAmountString,
  HybridStateCache,
  makeFeeTierQuote,
  MAX_BATCH_SIZE,
  mergeBloodSources,
  microLamportsToSolFor200kCu,
  normalizeRpcPriorityFees,
  parseNodeBlockhash,
  parseNodeBlockhashValid,
  parseNodeLiveInfo,
  parseRpcEnvelope,
  parseStateBlock,
  parseStateSignatures,
  parseStateStatusesBatch,
  parseStateTokens,
  parseStateTx,
  parseSvmAccount,
  parseSvmAsset,
  parseSvmBalance,
  parseSvmEpoch,
  parseSvmFees,
  parseSvmSimulate,
  parseSvmStatusesBatch,
  parseSvmTokens,
  RPC_ERR,
  sanitizeErrorMessage,
  sliceAccountBase64,
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  toFeesOracleResponse,
  toPriorityFeeEstimate,
  toRecentPrioritizationFees,
} from "../src/lib/blood-rpc.ts";
import { MASK_KIND, ORIGIN } from "../src/lib/trade-origin.ts";

const WALLET_A = "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE";
const WALLET_B = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const WALLET_C = "7xH9W2u7EJdvoDxmheTrCL46TMByQAVMNXrAEUy77Bbi";
const BINANCE_HOT = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9";
const MINT_A = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const MINT_B = "BjdvnudrRnjvpiBEoG3uevey841WArmYy35rry3opump";
const POOL_A = "8uKzq9nHjHtuvGxMTRybhtrx9pqs4nXxpFyLhwDhduuK";
const BLOCKHASH_A = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N";
const SIG_A = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const SIG_B = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAnRqrDCn4ZGs1oCAktWBgee5Z1z7Q2t7M6tE5wG4qT9n1a";
const SIG_C = "3mX9pL2vQ8rN5tY7wB4cK6jH1fD8sA2gP9eU3zM5xC7vN2bR4kW6qT8yF1hJ3dG5sL9pV2mN4cX6zB8rK1wQ7eA2";
const MEMO_V2 = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

function buildSignedLegacyTx(): { bytes: Uint8Array; base64: string; base58: string; signature: string } {
  const payer = Keypair.generate();
  const tx = new Transaction({
    feePayer: payer.publicKey,
    recentBlockhash: BLOCKHASH_A,
  });
  // Arbitrary non-DEX instruction (Memo v2) to prove general write path accepts any Solana program.
  tx.add(
    new TransactionInstruction({
      programId: MEMO_V2,
      keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: false }],
      data: Buffer.from("blood-rpc-general-write-path", "utf8"),
    }),
  );
  tx.sign(payer);
  const bytes = new Uint8Array(tx.serialize());
  const signature = base58(tx.signature!);
  return {
    bytes,
    base64: Buffer.from(bytes).toString("base64"),
    base58: base58(bytes),
    signature,
  };
}

function buildSignedV0Tx(): { bytes: Uint8Array; base64: string; base58: string; signature: string } {
  const payer = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  const messageV0 = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: BLOCKHASH_A,
    instructions: [
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: recipient,
        lamports: 1_000,
      }),
    ],
  }).compileToV0Message();
  const tx = new VersionedTransaction(messageV0);
  tx.sign([payer]);
  const bytes = new Uint8Array(tx.serialize());
  const signature = base58(tx.signatures[0]);
  return {
    bytes,
    base64: Buffer.from(bytes).toString("base64"),
    base58: base58(bytes),
    signature,
  };
}

function buildUnsignedV0TxBase64(): string {
  const payer = Keypair.generate();
  const messageV0 = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: BLOCKHASH_A,
    instructions: [
      new TransactionInstruction({
        programId: MEMO_V2,
        keys: [],
        data: Buffer.from("unsigned", "utf8"),
      }),
    ],
  }).compileToV0Message();
  const tx = new VersionedTransaction(messageV0);
  return Buffer.from(tx.serialize()).toString("base64");
}

function buildSplMintBase64(opts: {
  mintAuthority: string | null;
  supply: bigint;
  decimals: number;
  freezeAuthority: string | null;
}): string {
  const buf = Buffer.alloc(82, 0);
  if (opts.mintAuthority) {
    buf.writeUInt32LE(1, 0);
    new PublicKey(opts.mintAuthority).toBuffer().copy(buf, 4);
  }
  buf.writeBigUInt64LE(opts.supply, 36);
  buf[44] = opts.decimals;
  buf[45] = 1; // isInitialized
  if (opts.freezeAuthority) {
    buf.writeUInt32LE(1, 46);
    new PublicKey(opts.freezeAuthority).toBuffer().copy(buf, 50);
  }
  return buf.toString("base64");
}

function createMockDeps(overrides: Partial<BloodRpcDeps> = {}) {
  const rpcLog: { method: string; params: unknown[] }[] = [];
  const marketMap = new Map<string, unknown>();
  const cache = overrides.cache ?? new HybridStateCache(100, 10_000);
  let clock = 1_750_000_000_000;

  const deps: BloodRpcDeps = {
    async readNodeLive() {
      return { slot: 350_000_120, passed: 9_820, missed: 4, nodes: 1_120 };
    },
    async fetchNodeBlockhash() {
      return { slot: 350_000_120, blockhash: BLOCKHASH_A, left: 148, valid_until_slot: 350_000_270 };
    },
    async fetchNodeBlockhashValid(hash: string) {
      return { valid: hash === BLOCKHASH_A, slot: 350_000_120, left: hash === BLOCKHASH_A ? 140 : 0 };
    },
    async giveToNode() {
      return true;
    },
    async seenByNode() {
      return null;
    },
    async readMarketJson(path: string) {
      return marketMap.has(path) ? marketMap.get(path) : null;
    },
    async readAbout() {
      return null;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      throw new Error(`Unexpected upstream RPC call: ${method}`);
    },
    cache,
    now: () => clock,
    ...overrides,
  };

  return {
    deps,
    rpcLog,
    marketMap,
    cache,
    advanceClock(ms: number) {
      clock += ms;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. JSON-RPC 2.0 Envelope, Capability, CORS & Error Sanitization Tests
// ---------------------------------------------------------------------------

test("parseRpcEnvelope validates single requests, batches up to 10, mixed valid/invalid items, and rejects malformed envelopes", () => {
  const single = parseRpcEnvelope({ jsonrpc: "2.0", id: 1, method: "getHealth" });
  assert.equal(single.ok, true);
  assert.equal(single.batch, false);
  assert.equal(single.items.length, 1);
  assert.equal(single.items[0].ok, true);

  // Batch with 1 valid + 1 invalid sibling preserves JSON-RPC 2.0 per-item semantics
  const mixedBatch = parseRpcEnvelope([
    { jsonrpc: "2.0", id: "a", method: "getSlot" },
    { jsonrpc: "1.0", id: "b", method: "getSlot" },
    { jsonrpc: "2.0", id: { bad: true }, method: "getSlot" },
  ]);
  assert.equal(mixedBatch.ok, true);
  assert.equal(mixedBatch.batch, true);
  assert.equal(mixedBatch.items[0].ok, true);
  assert.equal(mixedBatch.items[1].ok, false);
  if (!mixedBatch.items[1].ok) {
    assert.equal(mixedBatch.items[1].response.error.code, RPC_ERR.INVALID_REQUEST);
    assert.equal(mixedBatch.items[1].response.id, "b");
  }
  assert.equal(mixedBatch.items[2].ok, false);
  if (!mixedBatch.items[2].ok) {
    assert.equal(mixedBatch.items[2].response.error.code, RPC_ERR.INVALID_REQUEST);
    assert.equal(mixedBatch.items[2].response.id, null);
  }

  // Empty batch rejected
  const emptyBatch = parseRpcEnvelope([]);
  assert.equal(emptyBatch.ok, false);
  if (!emptyBatch.ok) assert.equal(emptyBatch.response.error.code, RPC_ERR.INVALID_REQUEST);

  // Over-limit batch (> 10) rejected
  const hugeBatch = parseRpcEnvelope(
    Array.from({ length: MAX_BATCH_SIZE + 1 }, (_, i) => ({
      jsonrpc: "2.0",
      id: i,
      method: "getHealth",
    })),
  );
  assert.equal(hugeBatch.ok, false);
  if (!hugeBatch.ok) assert.equal(hugeBatch.response.error.code, RPC_ERR.INVALID_REQUEST);

  // Non-object envelope rejected
  const primitive = parseRpcEnvelope("not-an-object");
  assert.equal(primitive.ok, false);

  // Named object params (DAS / Helius style) accepted; primitive params rejected
  const dasReq = parseRpcEnvelope({
    jsonrpc: "2.0",
    id: 42,
    method: "getAsset",
    params: { id: MINT_A },
  });
  assert.equal(dasReq.ok, true);
  assert.equal(dasReq.items[0].ok, true);

  const badParams = parseRpcEnvelope({
    jsonrpc: "2.0",
    id: 43,
    method: "getBalance",
    params: "not-array-or-object",
  });
  assert.equal(badParams.ok, true);
  assert.equal(badParams.items[0].ok, false);
  if (!badParams.items[0].ok) {
    assert.equal(badParams.items[0].response.error.code, RPC_ERR.INVALID_PARAMS);
  }

  // Method detection for sendTransaction rate-limit gating
  const sendBatch = parseRpcEnvelope([
    { jsonrpc: "2.0", id: 1, method: "getLatestBlockhash" },
    { jsonrpc: "2.0", id: 2, method: "sendTransaction", params: ["AAAA"] },
  ]);
  assert.equal(envelopeContainsMethod(sendBatch, "sendTransaction"), true);
  assert.equal(envelopeContainsMethod(single, "sendTransaction"), false);
});

test("buildRpcCapabilitySummary, CORS headers, source merging, and error sanitization match exact contract", () => {
  const summary = buildRpcCapabilitySummary();
  assert.equal(summary.name, "Blood RPC");
  assert.equal(summary.protocol, "JSON-RPC 2.0");
  assert.equal(summary.version, BLOOD_SOLANA_CORE_VERSION);
  assert.equal(summary.wsEndpoint, BLOOD_WS_ENDPOINT);
  assert.equal(
    BLOOD_WS_ENDPOINT,
    process.env.NEXT_PUBLIC_WS_URL?.trim() || "wss://rpc.bloodclient.app/ws",
  );
  assert.doesNotMatch(BLOOD_WS_ENDPOINT, /fly\.dev/i);
  assert.deepEqual(summary.wsSubscriptions, [
    "slotSubscribe",
    "blockSubscribe",
    "signatureSubscribe",
    "accountSubscribe",
    "logsSubscribe",
    "programSubscribe",
  ]);
  assert.equal(summary.wsSubscriptions.length, 6);
  for (const sub of [
    "slotSubscribe",
    "blockSubscribe",
    "signatureSubscribe",
    "accountSubscribe",
    "logsSubscribe",
    "programSubscribe",
  ]) {
    assert.ok(summary.wsSubscriptions.includes(sub));
    assert.ok(BLOOD_WS_SUBSCRIPTIONS.includes(sub));
  }
  assert.equal(summary.sseEndpoint, BLOOD_SSE_ENDPOINT);
  assert.equal(summary.methods.length, 30);
  for (const required of [
    "getHealth",
    "getVersion",
    "getSlot",
    "getBlockHeight",
    "getEpochInfo",
    "getLatestBlockhash",
    "isBlockhashValid",
    "getRecentPrioritizationFees",
    "getPriorityFeeEstimate",
    "sendTransaction",
    "simulateTransaction",
    "getSignatureStatuses",
    "getSignaturesForAddress",
    "getBalance",
    "getAccountInfo",
    "getMultipleAccounts",
    "getTokenAccountsByOwner",
    "getBlock",
    "getTransaction",
    "getAsset",
    "getAssetsByOwner",
    "sendBundle",
    "simulateBundle",
    "getBundleStatuses",
    "getInflightBundleStatuses",
    "getTipAccounts",
    "blood_getPriorityFees",
    "blood_getExplorerOverview",
    "blood_getFundingAncestry",
    "blood_getTerminalSpoofs",
  ]) {
    assert.ok(BLOOD_RPC_METHODS.includes(required as (typeof BLOOD_RPC_METHODS)[number]));
  }

  assert.equal(BLOOD_RPC_CORS_HEADERS["Access-Control-Allow-Origin"], "*");
  assert.equal(BLOOD_RPC_CORS_HEADERS["Access-Control-Allow-Methods"], "POST, GET, OPTIONS");
  assert.equal(BLOOD_RPC_CORS_HEADERS["Access-Control-Allow-Headers"], "Content-Type");
  assert.equal(
    BLOOD_RPC_CORS_HEADERS["Access-Control-Expose-Headers"],
    "X-Blood-Source, X-Blood-Rpc-Calls, X-Blood-Latency-Ms",
  );

  assert.equal(mergeBloodSources([]), "blood-node");
  assert.equal(mergeBloodSources(["blood-svm", "blood-svm"]), "blood-svm");
  assert.equal(mergeBloodSources(["blood-svm", "rpc-fallback"]), "mixed");

  // Secret & URL redaction
  const leaked = sanitizeErrorMessage(
    "Upstream failed at https://mainnet.helius-rpc.com/?api-key=supersecret123 with send-key=abc999",
  );
  assert.ok(!leaked.includes("supersecret123"));
  assert.ok(!leaked.includes("abc999"));
  assert.ok(!leaked.includes("helius-rpc.com"));
});

// ---------------------------------------------------------------------------
// 2. Priority Fee Oracle & Node Parsers Tests
// ---------------------------------------------------------------------------

test("priority fee math, Blood SVM fee parser, RPC normalizer, and Helius priority levels are exact", () => {
  assert.equal(microLamportsToSolFor200kCu(0), 0);
  assert.equal(microLamportsToSolFor200kCu(50_000), 0.00001);
  assert.equal(microLamportsToSolFor200kCu(1_000_000), 0.0002);
  assert.deepEqual(makeFeeTierQuote(50_000), {
    microLamportsPerCu: 50_000,
    solPer200kCu: 0.00001,
  });

  const parsed = parseSvmFees({
    at: 1_750_000_000,
    slot: 350_000_200,
    account: MINT_A,
    window: 2,
    samples: 185,
    tiers: {
      min: 1_000,
      economy: 5_000,
      standard: 25_000,
      fast: 80_000,
      turbo: 250_000,
      ultra: 900_000,
      max: 1_500_000,
    },
    recent: [
      { slot: 350_000_199, at: 1_750_000_000, txs: 410, paid: 90, min: 1_000, p50: 20_000, p75: 60_000, p90: 200_000, p99: 800_000, max: 1_200_000 },
      { slot: 350_000_200, at: 1_750_000_001, txs: 430, paid: 95, min: 1_500, p50: 30_000, p75: 95_000, p90: 280_000, p99: 950_000, max: 1_500_000 },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed.at, 1_750_000_000_000);
  assert.equal(parsed.slot, 350_000_200);
  assert.equal(parsed.account, MINT_A);
  assert.deepEqual(toRecentPrioritizationFees(parsed), [
    { slot: 350_000_199, prioritizationFee: 20_000 },
    { slot: 350_000_200, prioritizationFee: 30_000 },
  ]);

  const estDefault = toPriorityFeeEstimate(parsed);
  assert.equal(estDefault.priorityFeeEstimate, 25_000);
  assert.equal(estDefault.source, "blood-svm");
  assert.deepEqual(estDefault.priorityFeeLevels, {
    min: 1_000,
    low: 5_000,
    medium: 25_000,
    high: 80_000,
    veryHigh: 250_000,
    unsafeMax: 1_500_000,
  });
  assert.equal(toPriorityFeeEstimate(parsed, "High").priorityFeeEstimate, 80_000);
  assert.equal(toPriorityFeeEstimate(parsed, "VeryHigh").priorityFeeEstimate, 250_000);
  assert.equal(toPriorityFeeEstimate(parsed, "UnsafeMax").priorityFeeEstimate, 1_500_000);
  assert.equal(toPriorityFeeEstimate(parsed, "Low").priorityFeeEstimate, 5_000);
  assert.equal(toPriorityFeeEstimate(parsed, "Min").priorityFeeEstimate, 1_000);

  const apiPayload = toFeesOracleResponse(parsed, "blood-svm");
  assert.equal(apiPayload.source, "blood-svm");
  assert.equal(apiPayload.tiers.fast.microLamportsPerCu, 80_000);
  assert.equal(apiPayload.tiers.fast.solPer200kCu, 0.000016);

  // RPC fallback normalizer
  const fallback = normalizeRpcPriorityFees(
    [
      { slot: 102, prioritizationFee: 100_000 },
      { slot: 100, prioritizationFee: 0 },
      { slot: 101, prioritizationFee: 20_000 },
      { slot: 103, prioritizationFee: 50_000 },
    ],
    99,
    null,
  );
  assert.equal(fallback.slot, 103);
  assert.equal(fallback.recent.length, 4);
  assert.equal(fallback.recent[0].slot, 100);
  assert.equal(fallback.tiers.min, 0);
  assert.equal(fallback.tiers.max, 100_000);
  assert.equal(fallback.tiers.standard, 50_000);

  // Blood Node live & blockhash parsers
  assert.deepEqual(parseNodeLiveInfo({ slot: 350_000_500, passed: 10, missed: 1, nodes: 800 }), {
    slot: 350_000_500,
    blockHeight: null,
    passed: 10,
    missed: 1,
    nodes: 800,
  });
  assert.deepEqual(
    parseNodeBlockhash({ slot: 350_000_500, blockhash: BLOCKHASH_A, left: 145 }),
    {
      slot: 350_000_500,
      blockhash: BLOCKHASH_A,
      left: 145,
      validUntilSlot: 350_000_645,
    },
  );
  assert.deepEqual(
    parseNodeBlockhash({
      slot: 350_000_500,
      blockhash: BLOCKHASH_A,
      left: 145,
      valid_until_slot: 350_000_650,
    }),
    {
      slot: 350_000_500,
      blockhash: BLOCKHASH_A,
      left: 145,
      validUntilSlot: 350_000_650,
    },
  );
  assert.deepEqual(parseNodeBlockhashValid({ valid: true, slot: 350_000_501, left: 120 }), {
    valid: true,
    slot: 350_000_501,
    left: 120,
  });
});

// ---------------------------------------------------------------------------
// 3. Hybrid LRU Account-State Cache & Binary Codecs Tests
// ---------------------------------------------------------------------------

test("HybridStateCache enforces LRU eviction, TTL expiration, and distinguishes balance-only vs full account entries", () => {
  const cache = new HybridStateCache(2, 10_000);
  const t0 = 1_000_000;

  // Balance-only entry must NOT satisfy getAccount()
  cache.setBalance(WALLET_A, 100, 5_000_000_000, t0);
  assert.deepEqual(cache.getBalance(WALLET_A, t0 + 1000), { slot: 100, lamports: 5_000_000_000 });
  assert.equal(cache.getAccount(WALLET_A, t0 + 1000), null);

  // Full account entry satisfies BOTH getAccount() and getBalance()
  cache.setAccount(
    WALLET_B,
    101,
    {
      data: ["AQID", "base64"],
      executable: false,
      lamports: 9_000_000,
      owner: SYSTEM_PROGRAM_ID,
      rentEpoch: 0,
      space: 3,
    },
    t0 + 1_000,
  );
  assert.deepEqual(cache.getBalance(WALLET_B, t0 + 2_000), { slot: 101, lamports: 9_000_000 });
  assert.equal(cache.getAccount(WALLET_B, t0 + 2_000)?.value?.owner, SYSTEM_PROGRAM_ID);

  // Touch WALLET_A so WALLET_B becomes least recently used, then insert WALLET_C -> evicts WALLET_B
  assert.ok(cache.getBalance(WALLET_A, t0 + 2_500));
  cache.setAccount(WALLET_C, 102, null, t0 + 3_000);
  assert.equal(cache.size, 2);
  assert.equal(cache.getAccount(WALLET_B, t0 + 3_001), null);
  assert.deepEqual(cache.getAccount(WALLET_C, t0 + 3_001), { slot: 102, value: null });

  // After TTL (> 10s), entries expire
  assert.equal(cache.getBalance(WALLET_A, t0 + 10_001), null);
  assert.equal(cache.getAccount(WALLET_C, t0 + 13_001), null);

  // Base64 slicing helper
  const raw = Buffer.from([10, 20, 30, 40, 50, 60]).toString("base64");
  assert.deepEqual(
    [...Buffer.from(sliceAccountBase64(raw, 2, 3), "base64")],
    [30, 40, 50],
  );
});

test("decodeSignedTransaction accepts Legacy and Versioned v0 transactions in base64/base58 and rejects invalid/unsigned payloads", () => {
  const legacy = buildSignedLegacyTx();
  const decLegacyB64 = decodeSignedTransaction(legacy.base64);
  assert.equal(decLegacyB64.ok, true);
  if (decLegacyB64.ok) {
    assert.equal(decLegacyB64.tx.signature, legacy.signature);
    assert.equal(decLegacyB64.tx.encoding, "base64");
    assert.equal(decLegacyB64.tx.wireBytes.byteLength, legacy.bytes.byteLength);
  }

  const decLegacyB58 = decodeSignedTransaction(legacy.base58, { encoding: "base58", bloodOnly: true });
  assert.equal(decLegacyB58.ok, true);
  if (decLegacyB58.ok) {
    assert.equal(decLegacyB58.tx.signature, legacy.signature);
    assert.equal(decLegacyB58.tx.bloodOnly, true);
    assert.equal(decLegacyB58.tx.base64, legacy.base64);
  }

  const v0 = buildSignedV0Tx();
  const decV0 = decodeSignedTransaction(v0.base64, { encoding: "base64", skipPreflight: true });
  assert.equal(decV0.ok, true);
  if (decV0.ok) {
    assert.equal(decV0.tx.signature, v0.signature);
    assert.equal(decV0.tx.skipPreflight, true);
  }

  // Reject all-zero unsigned tx
  const unsigned = decodeSignedTransaction(buildUnsignedV0TxBase64());
  assert.equal(unsigned.ok, false);

  // Reject oversized (> 1232 bytes)
  const oversized = decodeSignedTransaction(Buffer.alloc(1_233, 1).toString("base64"));
  assert.equal(oversized.ok, false);

  // Reject unsupported encoding
  const badEnc = decodeSignedTransaction(legacy.base64, { encoding: "hex" });
  assert.equal(badEnc.ok, false);

  // Reject garbage non-transaction bytes
  const garbage = decodeSignedTransaction(Buffer.from("hello world").toString("base64"));
  assert.equal(garbage.ok, false);
});

test("SPL Token Account base64 encoder, SPL Mint decoder, and DAS formatters produce spec-accurate structures", () => {
  // SPL Token Account 165-byte layout round-trip
  const b64 = encodeSplTokenAccountBase64(MINT_A, WALLET_A, "123456789012");
  const raw = Buffer.from(b64, "base64");
  assert.equal(raw.length, 165);
  assert.equal(new PublicKey(raw.subarray(0, 32)).toBase58(), MINT_A);
  assert.equal(new PublicKey(raw.subarray(32, 64)).toBase58(), WALLET_A);
  assert.equal(raw.readBigUInt64LE(64), 123_456_789_012n);
  assert.equal(raw[108], 1); // Initialized

  // SPL Mint 82-byte layout round-trip
  const mintB64 = buildSplMintBase64({
    mintAuthority: WALLET_A,
    supply: 1_000_000_000_000_000n,
    decimals: 6,
    freezeAuthority: null,
  });
  const decodedMint = decodeSplMintAccount(Buffer.from(mintB64, "base64"), TOKEN_2022_PROGRAM_ID);
  assert.ok(decodedMint);
  assert.equal(decodedMint.mintAuthority, WALLET_A);
  assert.equal(decodedMint.freezeAuthority, null);
  assert.equal(decodedMint.supply, 1_000_000_000_000_000n);
  assert.equal(decodedMint.decimals, 6);
  assert.equal(decodedMint.tokenProgram, TOKEN_2022_PROGRAM_ID);

  // Reject non-token owner or short buffer
  assert.equal(decodeSplMintAccount(Buffer.from(mintB64, "base64"), SYSTEM_PROGRAM_ID), null);
  assert.equal(decodeSplMintAccount(Buffer.alloc(40), TOKEN_PROGRAM_ID), null);

  // Token accounts filter + jsonParsed formatting
  const svmTokens = parseSvmTokens(
    {
      slot: 350_000_300,
      owner: WALLET_A,
      tokens: [
        {
          mint: MINT_A,
          symbol: "SNKY",
          name: "Sneaky",
          amountRaw: "500000000",
          decimals: 6,
          uiAmount: 500,
          priceUsd: 0.02,
          valueUsd: 10,
          tokenProgram: TOKEN_PROGRAM_ID,
        },
        {
          mint: MINT_B,
          symbol: "BLD",
          name: "Blood",
          amountRaw: "2000000",
          decimals: 6,
          uiAmount: 2,
          priceUsd: 1.5,
          valueUsd: 3,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        },
      ],
    },
    WALLET_A,
  );
  assert.ok(svmTokens);
  const byMint = formatTokenAccountsByOwner(svmTokens, { mint: MINT_A }, "jsonParsed");
  assert.equal(byMint.value.length, 1);
  assert.equal(byMint.value[0].pubkey, deriveAssociatedTokenAddress(WALLET_A, MINT_A, TOKEN_PROGRAM_ID));
  const parsedTokenData = byMint.value[0].account.data;
  assert.ok(!Array.isArray(parsedTokenData));
  assert.equal(parsedTokenData.parsed.info.tokenAmount.amount, "500000000");

  const byProgram = formatTokenAccountsByOwner(svmTokens, { programId: TOKEN_2022_PROGRAM_ID }, "base64");
  assert.equal(byProgram.value.length, 1);
  assert.equal(byProgram.value[0].account.owner, TOKEN_2022_PROGRAM_ID);

  // DAS formatters
  const svmAsset = parseSvmAsset({
    slot: 350_000_300,
    found: true,
    id: MINT_A,
    name: "Sneaky Coin",
    symbol: "SNKY",
    uri: "https://ipfs.io/ipfs/QmTestHash123456",
    decimals: 6,
    supply: 1_000_000_000,
    priceUsd: 0.025,
    marketCapUsd: 25_000_000,
    holders: 4_200,
    creator: WALLET_B,
    tokenProgram: TOKEN_PROGRAM_ID,
    mintAuthority: null,
    freezeAuthority: null,
    curve: 100,
    pool: POOL_A,
    bonded: true,
    whole: true,
    extensions: [],
  });
  assert.ok(svmAsset);
  const das = formatDasAsset(svmAsset, {
    name: "Sneaky Coin",
    symbol: "SNKY",
    description: "Zero-RPC native coin",
    image: "https://ipfs.filebase.io/ipfs/QmImage123.png",
    links: { site: "https://bloodclient.app", x: null, telegram: null, discord: null },
  });
  assert.equal(das.interface, "FungibleToken");
  assert.equal(das.id, MINT_A);
  assert.equal(das.content.metadata.description, "Zero-RPC native coin");
  assert.equal(das.content.links.image, "https://ipfs.filebase.io/ipfs/QmImage123.png");
  assert.equal(das.content.links.external_url, "https://bloodclient.app");
  assert.equal(das.token_info.price_info?.price_per_token, 0.025);
  assert.equal(das.token_info.price_info?.currency, "USDC");
  assert.equal(das.blood_forensics?.bonded, true);
  assert.equal(das.blood_forensics?.holders, 4_200);

  const owned = formatDasAssetsByOwner(svmTokens, 2, 1);
  assert.equal(owned.total, 2);
  assert.equal(owned.page, 2);
  assert.equal(owned.limit, 1);
  assert.equal(owned.items.length, 1);
  assert.equal(owned.items[0].id, MINT_B);
  assert.equal(owned.items[0].ownership.owner, WALLET_A);
});

// ---------------------------------------------------------------------------
// 4. End-to-End Dispatcher Tests for ALL 25 Methods (Zero-RPC, Cache, Fallbacks, Batches)
// ---------------------------------------------------------------------------

/** What the engine says of the chain. Its height is far below the slot, because a slot without a block does not count. */
const epochAt = (slot: number, blockHeight: number | null) => ({
  slot,
  blockHeight,
  epoch: Math.floor(slot / 432_000),
  slotIndex: slot % 432_000,
  slotsInEpoch: 432_000,
  transactionCount: blockHeight === null ? null : 400_000_012_345,
  anchored: blockHeight !== null,
});

test("dispatcher serves getHealth, getVersion, getSlot, getBlockHeight, getLatestBlockhash, and isBlockhashValid at 0 RPC", async () => {
  const { deps, marketMap, rpcLog } = createMockDeps();
  marketMap.set("/market/rpc/epoch", epochAt(350_000_120, 330_000_120));
  const dispatcher = createBloodRpcDispatcher(deps);

  const envelope = parseRpcEnvelope([
    { jsonrpc: "2.0", id: 1, method: "getHealth" },
    { jsonrpc: "2.0", id: 2, method: "getVersion" },
    { jsonrpc: "2.0", id: 3, method: "getSlot" },
    { jsonrpc: "2.0", id: 4, method: "getBlockHeight" },
    { jsonrpc: "2.0", id: 5, method: "getLatestBlockhash" },
    { jsonrpc: "2.0", id: 6, method: "isBlockhashValid", params: [BLOCKHASH_A] },
    { jsonrpc: "2.0", id: 7, method: "isBlockhashValid", params: [MINT_A] },
  ]);

  const outcome = await dispatcher.dispatchEnvelope(envelope);
  assert.equal(outcome.batch, true);
  assert.equal(outcome.source, "mixed");
  assert.equal(outcome.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);

  const res = outcome.body as { id: number; result: unknown }[];
  assert.equal(res[0].result, "ok");
  assert.deepEqual(res[1].result, {
    "solana-core": BLOOD_SOLANA_CORE_VERSION,
    "feature-set": 0,
    "blood-svm": true,
  });
  assert.equal(res[2].result, 350_000_120);
  assert.equal(res[3].result, 330_000_120);
  assert.deepEqual(res[4].result, {
    context: { slot: 350_000_120 },
    value: { blockhash: BLOCKHASH_A, lastValidBlockHeight: 330_000_120 + 148 },
  });
  assert.deepEqual(res[5].result, { context: { slot: 350_000_120 }, value: true });
  assert.deepEqual(res[6].result, { context: { slot: 350_000_120 }, value: false });
});

test("a height that the engine does not know is asked of our RPC, and is never the number of a slot", async () => {
  // A wallet that takes a slot for the last valid height waits for weeks until its transaction counts as lost.
  const hash = { context: { slot: 350_000_118 }, value: { blockhash: MINT_A, lastValidBlockHeight: 330_000_260 } };
  const info = { absoluteSlot: 350_000_118, blockHeight: 330_000_118, epoch: 810, slotIndex: 80_118, slotsInEpoch: 432_000, transactionCount: 1 };
  const answers: Record<string, unknown> = { getBlockHeight: 330_000_118, getEpochInfo: info, getLatestBlockhash: hash };
  const ask = async (epoch: unknown, open: boolean, ...params: unknown[]) => {
    const { deps, marketMap, rpcLog } = createMockDeps({
      async rpcCall<T>(method: string, ...args: unknown[]): Promise<T> {
        rpcLog.push({ method, params: args });
        if (!open) throw Object.assign(new Error("Epoch is not known yet"), { code: -32_016 });
        return answers[method] as T;
      },
    });
    if (epoch) marketMap.set("/market/rpc/epoch", epoch);
    const dispatcher = createBloodRpcDispatcher(deps);
    const said = [];
    for (const method of Object.keys(answers)) {
      const { response } = await dispatcher.dispatchSingle({ jsonrpc: "2.0", id: 1, method, params });
      said.push("result" in response ? response.result : response.error.code);
    }
    return { said, asked: rpcLog.map(({ method }) => method) };
  };
  // The engine is there and does not know the height, it is not there at all, or it is not sure of the one it has.
  for (const epoch of [epochAt(350_000_120, null), null, { ...epochAt(350_000_120, 350_000_120), anchored: false }]) {
    assert.deepEqual(await ask(epoch, true), { said: [330_000_118, info, hash], asked: Object.keys(answers) });
    // If nobody knows it, the answer says so, with the number that our RPC gives for it.
    assert.deepEqual((await ask(epoch, false)).said, [-32_016, -32_016, -32_016]);
    assert.deepEqual((await ask(epoch, true, { bloodOnly: true })).said.slice(0, 2), [RPC_ERR.SERVER_ERROR, RPC_ERR.SERVER_ERROR]);
  }
});

test("sendTransaction routes general signed legacy & v0 transactions through Blood QUIC first, respects bloodOnly, and falls back cleanly", async () => {
  const legacy = buildSignedLegacyTx();
  const v0 = buildSignedV0Tx();
  let quicCalls = 0;
  let acceptQuic = true;

  const { deps, rpcLog } = createMockDeps({
    async giveToNode(wire) {
      quicCalls++;
      assert.ok(wire.byteLength > 0 && wire.byteLength <= 1_232);
      return acceptQuic;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "sendTransaction") return v0.signature as T;
      throw new Error(`Unexpected ${method}`);
    },
  });
  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. Legacy non-DEX Memo tx accepted by Blood QUIC -> 0 RPC
  const quicHit = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "sendTransaction",
    params: [legacy.base64],
  });
  assert.equal(quicHit.source, "blood-quic");
  assert.equal(quicHit.rpcCalls, 0);
  assert.equal(quicCalls, 1);
  assert.equal(rpcLog.length, 0);
  assert.equal("result" in quicHit.response && quicHit.response.result, legacy.signature);

  // 2. QUIC declines + bloodOnly: true -> -32002 error, 0 RPC
  acceptQuic = false;
  const blocked = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "sendTransaction",
    params: [v0.base58, { encoding: "base58", bloodOnly: true }],
  });
  assert.equal(blocked.source, "blood-quic");
  assert.equal(blocked.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  assert.ok("error" in blocked.response);
  assert.equal(blocked.response.error.code, RPC_ERR.SEND_ERROR);

  // 3. QUIC declines + default (bloodOnly: false) -> falls back to upstream RPC with base64
  const fallback = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "sendTransaction",
    params: [v0.base58, { encoding: "base58", skipPreflight: true }],
  });
  assert.equal(fallback.source, "rpc-fallback");
  assert.equal(fallback.rpcCalls, 1);
  assert.equal(rpcLog.length, 1);
  assert.equal(rpcLog[0].method, "sendTransaction");
  assert.equal(rpcLog[0].params[0], v0.base64);
  assert.equal("result" in fallback.response && fallback.response.result, v0.signature);

  // 4. Unsigned tx rejected with -32602 without calling QUIC or RPC
  const bad = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 4,
    method: "sendTransaction",
    params: [buildUnsignedV0TxBase64()],
  });
  assert.ok("error" in bad.response);
  assert.equal(bad.response.error.code, RPC_ERR.INVALID_PARAMS);
  assert.equal(bad.rpcCalls, 0);
});

test("Hybrid Local Account-State Engine serves getBalance, getAccountInfo, and getMultipleAccounts via Blood SVM -> LRU Cache -> RPC", async () => {
  const { deps, marketMap, rpcLog, advanceClock } = createMockDeps({
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "getBalance") {
        return { context: { slot: 350_000_400 }, value: 4_200_000_000 } as T;
      }
      if (method === "getAccountInfo") {
        return {
          context: { slot: 350_000_401 },
          value: {
            data: [Buffer.from([1, 2, 3, 4, 5, 6]).toString("base64"), "base64"],
            executable: false,
            lamports: 888_000,
            owner: SYSTEM_PROGRAM_ID,
            rentEpoch: 0,
            space: 6,
          },
        } as T;
      }
      if (method === "getMultipleAccounts") {
        const keys = params[0] as string[];
        return {
          context: { slot: 350_000_405 },
          value: keys.map(() => ({
            data: ["AQID", "base64"],
            executable: false,
            lamports: 777_000,
            owner: SYSTEM_PROGRAM_ID,
            rentEpoch: 0,
            space: 3,
          })),
        } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  // Hot balance & account in Blood SVM (known && sure && !stale)
  marketMap.set(`/market/rpc/balance/${WALLET_A}`, {
    slot: 350_000_390,
    known: true,
    sure: true,
    stale: false,
    lamports: 12_500_000_000,
    changedSlot: 350_000_380,
    trackedTokens: 3,
  });
  marketMap.set(`/market/rpc/account/${WALLET_A}`, {
    slot: 350_000_390,
    known: true,
    sure: true,
    stale: false,
    changedSlot: 350_000_380,
    account: {
      lamports: 12_500_000_000,
      owner: SYSTEM_PROGRAM_ID,
      executable: false,
      space: 4,
      dataBase64: Buffer.from([9, 8, 7, 6]).toString("base64"),
    },
  });
  // Cold wallet in Blood SVM (known: false)
  marketMap.set(`/market/rpc/balance/${WALLET_B}`, {
    slot: 350_000_390,
    known: false,
    sure: false,
    stale: true,
    lamports: 0,
    changedSlot: null,
    trackedTokens: 0,
  });

  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. Hot getBalance -> Blood SVM, 0 RPC
  const hotBal = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getBalance",
    params: [WALLET_A],
  });
  assert.equal(hotBal.source, "blood-svm");
  assert.equal(hotBal.rpcCalls, 0);
  assert.deepEqual("result" in hotBal.response && hotBal.response.result, {
    context: { slot: 350_000_390 },
    value: 12_500_000_000,
  });

  // 2. Cold getBalance -> 1 RPC call, populates Hybrid LRU Cache
  const coldBal = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getBalance",
    params: [WALLET_B],
  });
  assert.equal(coldBal.source, "rpc-fallback");
  assert.equal(coldBal.rpcCalls, 1);
  assert.deepEqual("result" in coldBal.response && coldBal.response.result, {
    context: { slot: 350_000_400 },
    value: 4_200_000_000,
  });

  // 3. Second getBalance for WALLET_B within 10s -> Hybrid LRU Cache hit, 0 RPC!
  advanceClock(3_000);
  const cachedBal = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "getBalance",
    params: [WALLET_B],
  });
  assert.equal(cachedBal.source, "blood-hybrid-cache");
  assert.equal(cachedBal.rpcCalls, 0);
  assert.deepEqual("result" in cachedBal.response && cachedBal.response.result, {
    context: { slot: 350_000_400 },
    value: 4_200_000_000,
  });

  // 4. Hot getAccountInfo with dataSlice -> 0 RPC and accurately sliced base64
  const sliced = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 4,
    method: "getAccountInfo",
    params: [WALLET_A, { encoding: "base64", dataSlice: { offset: 1, length: 2 } }],
  });
  assert.equal(sliced.source, "blood-svm");
  assert.equal(sliced.rpcCalls, 0);
  assert.ok("result" in sliced.response);
  const slicedVal = (sliced.response.result as { value: { data: [string, string] } }).value;
  assert.deepEqual([...Buffer.from(slicedVal.data[0], "base64")], [8, 7]);

  // 5. jsonParsed encoding bypasses base64 fast path cleanly -> rpc-fallback
  const parsedAcc = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 5,
    method: "getAccountInfo",
    params: [WALLET_A, { encoding: "jsonParsed" }],
  });
  assert.equal(parsedAcc.source, "rpc-fallback");
  assert.equal(parsedAcc.rpcCalls, 1);

  // 6. Cold getAccountInfo for WALLET_B caches full account, then getMultipleAccounts mixes Blood SVM + Cache + 1 RPC for WALLET_C!
  await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 6,
    method: "getAccountInfo",
    params: [WALLET_B, { encoding: "base64" }],
  });
  const beforeMulti = rpcLog.length;
  const multi = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 7,
    method: "getMultipleAccounts",
    params: [[WALLET_A, WALLET_B, WALLET_C], { encoding: "base64" }],
  });
  assert.equal(multi.source, "mixed");
  assert.equal(multi.rpcCalls, 1);
  assert.equal(rpcLog.length, beforeMulti + 1);
  // Only WALLET_C was sent to upstream RPC!
  assert.deepEqual(rpcLog[rpcLog.length - 1].params[0], [WALLET_C]);
  assert.ok("result" in multi.response);
  const multiValues = (multi.response.result as { value: { lamports: number }[] }).value;
  assert.equal(multiValues[0].lamports, 12_500_000_000);
  assert.equal(multiValues[1].lamports, 888_000);
  assert.equal(multiValues[2].lamports, 777_000);
});

test("getSignatureStatuses checks Blood Node /sent and Blood SVM /explorer/tx first and only calls RPC for missing signatures", async () => {
  const { deps, marketMap, rpcLog } = createMockDeps({
    async seenByNode(sig) {
      if (sig === SIG_A) return { leaders: 4, slot: 350_000_510, ms: 340, over: false };
      return null;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "getSignatureStatuses") {
        assert.deepEqual(params[0], [SIG_C]);
        return {
          context: { slot: 350_000_515 },
          value: [
            {
              slot: 350_000_499,
              confirmations: null,
              err: null,
              status: { Ok: null },
              confirmationStatus: "finalized",
            },
          ],
        } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  marketMap.set(`/market/explorer/tx/${SIG_B}`, {
    sig: SIG_B,
    slot: 350_000_512,
    at: 1_750_000_000,
    ok: true,
    kind: 1,
    signer: WALLET_A,
    mint: MINT_A,
  });

  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. Both SIG_A (Blood Node) & SIG_B (Blood SVM) -> 0 RPC!
  const zeroRpc = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getSignatureStatuses",
    params: [[SIG_A, SIG_B]],
  });
  assert.equal(zeroRpc.rpcCalls, 0);
  assert.equal(zeroRpc.source, "mixed");
  assert.equal(rpcLog.length, 0);
  assert.ok("result" in zeroRpc.response);
  const pair = (zeroRpc.response.result as { value: { slot: number; confirmationStatus: string }[] }).value;
  assert.equal(pair[0].slot, 350_000_510);
  assert.equal(pair[1].slot, 350_000_512);
  assert.equal(pair[0].confirmationStatus, "confirmed");

  // 2. Mix of SIG_A, SIG_B, and missing SIG_C -> only SIG_C sent to RPC (1 call total)
  const mixed = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getSignatureStatuses",
    params: [[SIG_A, SIG_B, SIG_C]],
  });
  assert.equal(mixed.rpcCalls, 1);
  assert.equal(mixed.source, "mixed");
  assert.ok("result" in mixed.response);
  const triple = (mixed.response.result as { value: { slot: number; confirmationStatus: string }[] }).value;
  assert.equal(triple[0].slot, 350_000_510);
  assert.equal(triple[1].slot, 350_000_512);
  assert.equal(triple[2].slot, 350_000_499);
  assert.equal(triple[2].confirmationStatus, "finalized");
});

test("getRecentPrioritizationFees, getPriorityFeeEstimate, getTokenAccountsByOwner, and the short forms of getBlock and getTransaction serve 0 RPC from Blood SVM", async () => {
  const { deps, marketMap, rpcLog } = createMockDeps();

  marketMap.set("/market/rpc/fees", {
    at: 1_750_000_000,
    slot: 350_000_600,
    account: null,
    window: 1,
    samples: 50,
    tiers: { min: 1_000, economy: 4_000, standard: 15_000, fast: 60_000, turbo: 180_000, ultra: 500_000, max: 900_000 },
    recent: [{ slot: 350_000_600, at: 1_750_000_000, txs: 300, paid: 50, min: 1_000, p50: 15_000, p75: 60_000, p90: 180_000, p99: 500_000, max: 900_000 }],
  });
  marketMap.set(`/market/rpc/tokens/${WALLET_A}`, {
    slot: 350_000_600,
    owner: WALLET_A,
    tokens: [
      {
        mint: MINT_A,
        symbol: "SNKY",
        name: "Sneaky",
        amountRaw: "99000000",
        decimals: 6,
        uiAmount: 99,
        priceUsd: 0.1,
        valueUsd: 9.9,
        tokenProgram: TOKEN_PROGRAM_ID,
      },
    ],
  });
  marketMap.set("/market/explorer/block/350000600", {
    block: {
      slot: 350_000_600,
      parent: 350_000_599,
      at: 1_750_000_000,
      txCount: 250,
      ran: 250,
      passed: 248,
      execUs: 920,
      births: 1,
      swaps: 14,
      fundings: 2,
      maskedCount: 1,
      hash: BLOCKHASH_A,
    },
    txs: [
      { sig: SIG_A, slot: 350_000_600, at: 1_750_000_000, ok: true, kind: 1, signer: WALLET_A, mint: MINT_A, symbol: "SNKY", sol: 1.2, usd: 180 },
      { sig: SIG_B, slot: 350_000_600, at: 1_750_000_000, ok: true, kind: 4, signer: WALLET_A, mint: null, symbol: null, sol: 1.2, usd: 180, units: 0 },
    ],
  });
  marketMap.set(`/market/explorer/tx/${SIG_A}`, {
    sig: SIG_A,
    slot: 350_000_600,
    at: 1_750_000_000,
    ok: true,
    kind: 1,
    signer: WALLET_A,
    mint: MINT_A,
    symbol: "SNKY",
    sol: 1.2,
    usd: 180,
    origin: ORIGIN.AXIOM,
    masked: ORIGIN.PHOTON,
    maskKind: MASK_KIND.DUST_FEE,
    units: 42_000,
    fee: 15_000,
  });

  const dispatcher = createBloodRpcDispatcher(deps);
  const env = parseRpcEnvelope([
    { jsonrpc: "2.0", id: 1, method: "getRecentPrioritizationFees" },
    { jsonrpc: "2.0", id: 2, method: "getPriorityFeeEstimate", params: [{ priorityLevel: "high" }] },
    {
      jsonrpc: "2.0",
      id: 3,
      method: "getTokenAccountsByOwner",
      params: [WALLET_A, { mint: MINT_A }, { encoding: "jsonParsed" }],
    },
    { jsonrpc: "2.0", id: 4, method: "getBlock", params: [350_000_600, { transactionDetails: "signatures", bloodOnly: true }] },
    { jsonrpc: "2.0", id: 5, method: "getTransaction", params: [SIG_A, { bloodOnly: true }] },
    { jsonrpc: "2.0", id: 6, method: "getBlock", params: [350_000_600, { bloodOnly: true }] },
  ]);

  const out = await dispatcher.dispatchEnvelope(env);
  assert.equal(out.source, "blood-svm");
  assert.equal(out.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);

  const items = out.body as { result: Record<string, unknown> }[];
  assert.deepEqual(items[0].result, [{ slot: 350_000_600, prioritizationFee: 15_000 }]);
  assert.equal(items[1].result.priorityFeeEstimate, 60_000);
  assert.equal((items[2].result.value as unknown[]).length, 1);
  assert.deepEqual(items[3].result.signatures, [SIG_A, SIG_B]);
  assert.equal(items[4].result.slot, 350_000_600);
  assert.equal((items[4].result.blood as { origin: number }).origin, ORIGIN.AXIOM);
  assert.deepEqual([items[4].result.meta as { err: unknown; fee: number }].map(({ err, fee }) => [err, fee]), [[null, 15_000]]);
  // It does not count blocks here, and the second transaction, a transfer of SOL, it has only read and not run.
  assert.equal(items[5].result.blockHeight, null);
  assert.deepEqual((items[5].result.transactions as { meta: unknown }[]).map(({ meta }) => meta === null), [false, true]);
});

test("DAS getAsset & getAssetsByOwner serve tracked coins at 0 RPC and fall back on-chain for untracked mints", async () => {
  const untrackedMintB64 = buildSplMintBase64({
    mintAuthority: WALLET_C,
    supply: 50_000_000_000n,
    decimals: 6,
    freezeAuthority: null,
  });

  const { deps, marketMap, rpcLog } = createMockDeps({
    async readAbout(mint) {
      if (mint === MINT_A) {
        return {
          name: "Sneaky",
          symbol: "SNKY",
          description: "Tracked on Blood SVM",
          image: "https://ipfs.filebase.io/ipfs/QmSnky.png",
          links: { site: "https://snky.example", x: null, telegram: null, discord: null },
        };
      }
      return {
        name: "External Coin",
        symbol: "EXT",
        description: "Untracked mint fallback",
        image: null,
        links: { site: null, x: null, telegram: null, discord: null },
      };
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "getAccountInfo" && params[0] === MINT_B) {
        return {
          context: { slot: 350_000_700 },
          value: {
            data: [untrackedMintB64, "base64"],
            executable: false,
            lamports: 1_461_600,
            owner: TOKEN_PROGRAM_ID,
            rentEpoch: 0,
            space: 82,
          },
        } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  marketMap.set(`/market/rpc/asset/${MINT_A}`, {
    slot: 350_000_700,
    found: true,
    id: MINT_A,
    name: "Sneaky",
    symbol: "SNKY",
    uri: "https://ipfs.io/ipfs/QmSnkyMeta",
    decimals: 6,
    supply: 1_000_000_000,
    priceUsd: 0.05,
    marketCapUsd: 50_000_000,
    holders: 12_345,
    creator: WALLET_A,
    tokenProgram: TOKEN_PROGRAM_ID,
    mintAuthority: null,
    freezeAuthority: null,
    curve: 100,
    pool: POOL_A,
    bonded: true,
    whole: true,
    extensions: [],
  });
  marketMap.set(`/market/rpc/asset/${MINT_B}`, { slot: 350_000_700, found: false, id: MINT_B });
  marketMap.set(`/market/rpc/tokens/${WALLET_A}`, {
    slot: 350_000_700,
    owner: WALLET_A,
    tokens: [
      {
        mint: MINT_A,
        symbol: "SNKY",
        name: "Sneaky",
        amountRaw: "100000000",
        decimals: 6,
        uiAmount: 100,
        priceUsd: 0.05,
        valueUsd: 5,
        tokenProgram: TOKEN_PROGRAM_ID,
      },
    ],
  });

  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. Tracked mint via named object param -> 0 RPC
  const tracked = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getAsset",
    params: { id: MINT_A },
  });
  assert.equal(tracked.source, "blood-svm");
  assert.equal(tracked.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  assert.ok("result" in tracked.response);
  const assetA = tracked.response.result as {
    interface: string;
    token_info: { price_info: { price_per_token: number } };
    blood_forensics: { holders: number };
  };
  assert.equal(assetA.interface, "FungibleToken");
  assert.equal(assetA.token_info.price_info.price_per_token, 0.05);
  assert.equal(assetA.blood_forensics.holders, 12_345);

  // 2. Untracked mint -> on-chain SPL mint fallback (1 RPC)
  const untracked = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getAsset",
    params: [MINT_B],
  });
  assert.equal(untracked.source, "rpc-fallback");
  assert.equal(untracked.rpcCalls, 1);
  assert.ok("result" in untracked.response);
  const assetB = untracked.response.result as {
    token_info: { supply: number; mint_authority: string; decimals: number };
    content: { metadata: { name: string } };
  };
  assert.equal(assetB.token_info.supply, 50_000);
  assert.equal(assetB.token_info.mint_authority, WALLET_C);
  assert.equal(assetB.token_info.decimals, 6);
  assert.equal(assetB.content.metadata.name, "External Coin");

  // 3. getAssetsByOwner -> 0 RPC
  const owned = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "getAssetsByOwner",
    params: { ownerAddress: WALLET_A, page: 1, limit: 10 },
  });
  assert.equal(owned.source, "blood-svm");
  assert.equal(owned.rpcCalls, 0);
  assert.ok("result" in owned.response);
  const pageRes = owned.response.result as { total: number; items: { id: string }[] };
  assert.equal(pageRes.total, 1);
  assert.equal(pageRes.items[0].id, MINT_A);
});

test("Blood-native bonus methods (blood_getPriorityFees, blood_getExplorerOverview, blood_getFundingAncestry, blood_getTerminalSpoofs) return 0-RPC intelligence", async () => {
  const { deps, marketMap, rpcLog } = createMockDeps();

  marketMap.set("/market/rpc/fees", {
    at: 1_750_000_000,
    slot: 350_000_800,
    account: null,
    window: 1,
    samples: 40,
    tiers: { min: 500, economy: 2_000, standard: 10_000, fast: 40_000, turbo: 120_000, ultra: 400_000, max: 800_000 },
    recent: [],
  });
  marketMap.set("/market/explorer/overview", {
    at: 1_750_000_000,
    solPrice: 150,
    slot: 350_000_800,
    blocks: [],
    txs: [],
    fundings: [],
  });
  marketMap.set(`/market/explorer/address/${WALLET_A}`, {
    address: WALLET_A,
    kind: "wallet",
    fundingChain: [
      [WALLET_A, WALLET_B, 2.5, 1_750_000_000, 350_000_100],
      [WALLET_B, BINANCE_HOT, 10.0, 1_749_990_000, 349_990_000],
    ],
    fundedChildren: [[WALLET_C, 0.5, 1_750_000_050, 350_000_200]],
    terminals: [
      [ORIGIN.CUSTOM_BOT, 12, 5],
      [ORIGIN.BLOOD, 3, 0],
    ],
    maskEvents: [[ORIGIN.CUSTOM_BOT, ORIGIN.AXIOM, MASK_KIND.DUST_FEE, 5]],
    positions: [],
    trades: [],
  });

  const dispatcher = createBloodRpcDispatcher(deps);
  const env = parseRpcEnvelope([
    { jsonrpc: "2.0", id: 1, method: "blood_getPriorityFees" },
    { jsonrpc: "2.0", id: 2, method: "blood_getExplorerOverview" },
    { jsonrpc: "2.0", id: 3, method: "blood_getFundingAncestry", params: [WALLET_A] },
    { jsonrpc: "2.0", id: 4, method: "blood_getTerminalSpoofs", params: [WALLET_A] },
    { jsonrpc: "2.0", id: 5, method: "doesNotExistMethod" },
  ]);

  const out = await dispatcher.dispatchEnvelope(env);
  assert.equal(out.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);

  const items = out.body as ({ result: Record<string, unknown> } | { error: { code: number } })[];
  assert.ok("result" in items[0]);
  assert.equal((items[0].result.tiers as { standard: { microLamportsPerCu: number } }).standard.microLamportsPerCu, 10_000);

  assert.ok("result" in items[1]);
  assert.equal(items[1].result.slot, 350_000_800);

  assert.ok("result" in items[2]);
  assert.equal(items[2].result.hops, 2);
  assert.equal((items[2].result.rootFunder as { funder: string }).funder, BINANCE_HOT);
  assert.equal((items[2].result.fundedChildren as unknown[]).length, 1);

  assert.ok("result" in items[3]);
  assert.equal(items[3].result.caughtSpoofing, true);
  assert.equal(items[3].result.totalMaskedTrades, 5);
  assert.equal((items[3].result.spoofs as { decoyName: string }[])[0].decoyName, "Axiom");

  assert.ok("error" in items[4]);
  assert.equal(items[4].error.code, RPC_ERR.METHOD_NOT_FOUND);
});

test("parseSvmAccount and parseSvmBalance handle valid, null, and malformed Blood SVM payloads safely", () => {
  const acc = parseSvmAccount({
    slot: 350_000_900,
    known: true,
    sure: true,
    stale: false,
    changedSlot: 350_000_895,
    account: {
      lamports: 1_000_000,
      owner: SYSTEM_PROGRAM_ID,
      executable: false,
      space: 0,
      dataBase64: "",
    },
  });
  assert.ok(acc);
  assert.equal(acc.account?.lamports, 1_000_000);
  assert.equal(acc.stale, false);

  const empty = parseSvmAccount({
    slot: 350_000_900,
    known: true,
    sure: true,
    stale: false,
    changedSlot: null,
    account: null,
  });
  assert.ok(empty);
  assert.equal(empty.account, null);

  assert.equal(parseSvmAccount({ slot: 1 }), null);
  assert.equal(parseSvmBalance({ slot: 1 }), null);

  const bal = parseSvmBalance({
    slot: 350_000_900,
    known: true,
    sure: true,
    stale: false,
    lamports: 2_500_000_000,
    changedSlot: 350_000_890,
    trackedTokens: 4,
  });
  assert.ok(bal);
  assert.equal(bal.lamports, 2_500_000_000);
  assert.equal(bal.trackedTokens, 4);
});

test("dispatcher falls back gracefully to RPC when Blood Node or Blood SVM is restarting", async () => {
  const { deps, rpcLog } = createMockDeps({
    async readNodeLive() {
      return null;
    },
    async fetchNodeBlockhash() {
      return null;
    },
    async fetchNodeBlockhashValid() {
      return null;
    },
    async readMarketJson() {
      return null;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      switch (method) {
        case "getSlot":
          return 351_000_001 as T;
        case "getBlockHeight":
          return 330_000_001 as T;
        case "getLatestBlockhash":
          return { context: { slot: 351_000_001 }, value: { blockhash: BLOCKHASH_A, lastValidBlockHeight: 330_000_151 } } as T;
        case "isBlockhashValid":
          return { context: { slot: 351_000_001 }, value: true } as T;
        case "getRecentPrioritizationFees":
          return [
            { slot: 351_000_000, prioritizationFee: 12_000 },
            { slot: 351_000_001, prioritizationFee: 48_000 },
          ] as T;
        case "getBlock":
          return { parentSlot: 350_999_999, blockhash: BLOCKHASH_A, transactions: [] } as T;
        case "getTransaction":
          return { slot: 350_999_999, meta: { err: null, fee: 5_000 } } as T;
        case "getTokenAccountsByOwner":
          return {
            context: { slot: 351_000_001 },
            value: [
              {
                pubkey: POOL_A,
                account: {
                  owner: TOKEN_PROGRAM_ID,
                  data: {
                    parsed: {
                      info: {
                        mint: MINT_A,
                        tokenAmount: { amount: "5000000", decimals: 6, uiAmount: 5 },
                      },
                    },
                  },
                },
              },
            ],
          } as T;
        default:
          throw new Error(`Unexpected ${method}`);
      }
    },
  });

  const dispatcher = createBloodRpcDispatcher(deps);
  const env = parseRpcEnvelope([
    { jsonrpc: "2.0", id: 1, method: "getSlot" },
    { jsonrpc: "2.0", id: 2, method: "getBlockHeight" },
    { jsonrpc: "2.0", id: 3, method: "getLatestBlockhash" },
    { jsonrpc: "2.0", id: 4, method: "isBlockhashValid", params: [BLOCKHASH_A] },
    { jsonrpc: "2.0", id: 5, method: "getPriorityFeeEstimate", params: [{ priorityLevel: "max" }] },
    { jsonrpc: "2.0", id: 6, method: "getBlock", params: [100] },
    { jsonrpc: "2.0", id: 7, method: "getTransaction", params: [SIG_A] },
    { jsonrpc: "2.0", id: 8, method: "getAssetsByOwner", params: [WALLET_A] },
  ]);

  const out = await dispatcher.dispatchEnvelope(env);
  assert.equal(out.source, "rpc-fallback");
  assert.equal(out.rpcCalls, 8);
  assert.equal(rpcLog.length, 8);
  const items = out.body as { result: unknown }[];
  assert.equal(items[0].result, 351_000_001);
  assert.equal(items[1].result, 330_000_001);
  assert.equal((items[4].result as { priorityFeeEstimate: number; source: string }).priorityFeeEstimate, 48_000);
  assert.equal((items[4].result as { source: string }).source, "rpc-fallback");
  assert.equal((items[7].result as { total: number }).total, 1);
});

test("dispatcher enforces strict -32602 param validation across all methods without burning RPC calls", async () => {
  const { deps, rpcLog } = createMockDeps();
  const dispatcher = createBloodRpcDispatcher(deps);

  const invalidCalls = [
    { jsonrpc: "2.0", id: 1, method: "isBlockhashValid", params: ["not-a-hash!"] },
    { jsonrpc: "2.0", id: 2, method: "getRecentPrioritizationFees", params: [["bad-key!"]] },
    { jsonrpc: "2.0", id: 3, method: "getSignatureStatuses", params: [[]] },
    { jsonrpc: "2.0", id: 4, method: "getBalance", params: ["invalid-addr"] },
    { jsonrpc: "2.0", id: 5, method: "getAccountInfo", params: ["invalid-addr"] },
    { jsonrpc: "2.0", id: 6, method: "getMultipleAccounts", params: [["bad-addr"]] },
    { jsonrpc: "2.0", id: 7, method: "getTokenAccountsByOwner", params: [WALLET_A, { mint: MINT_A, programId: TOKEN_PROGRAM_ID }] },
    { jsonrpc: "2.0", id: 8, method: "getBlock", params: [-5] },
    { jsonrpc: "2.0", id: 9, method: "getTransaction", params: ["too-short"] },
    { jsonrpc: "2.0", id: 10, method: "getAsset", params: { id: "bad!" } },
  ];

  const batch1 = await dispatcher.dispatchEnvelope(parseRpcEnvelope(invalidCalls));
  assert.equal(batch1.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  for (const res of batch1.body as { error: { code: number } }[]) {
    assert.ok("error" in res);
    assert.equal(res.error.code, RPC_ERR.INVALID_PARAMS);
  }

  const extraInvalid = [
    { jsonrpc: "2.0", id: 11, method: "getAssetsByOwner", params: { ownerAddress: "bad!" } },
    { jsonrpc: "2.0", id: 12, method: "blood_getFundingAncestry", params: ["bad!"] },
    { jsonrpc: "2.0", id: 13, method: "blood_getTerminalSpoofs", params: ["bad!"] },
    { jsonrpc: "2.0", id: 14, method: "blood_getPriorityFees", params: ["bad!"] },
  ];
  const batch2 = await dispatcher.dispatchEnvelope(parseRpcEnvelope(extraInvalid));
  assert.equal(batch2.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  for (const res of batch2.body as { error: { code: number } }[]) {
    assert.ok("error" in res);
    assert.equal(res.error.code, RPC_ERR.INVALID_PARAMS);
  }
});

test("stale Blood SVM balance falls through to RPC while known-null Blood SVM account resolves at 0 RPC", async () => {
  const { deps, marketMap, rpcLog } = createMockDeps({
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "getBalance") {
        return { context: { slot: 350_000_999 }, value: 9_999_000 } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  marketMap.set(`/market/rpc/balance/${WALLET_A}`, {
    slot: 350_000_100,
    known: true,
    sure: true,
    stale: true,
    lamports: 1_000,
    changedSlot: 350_000_050,
    trackedTokens: 0,
  });
  marketMap.set(`/market/rpc/account/${WALLET_B}`, {
    slot: 350_000_950,
    known: true,
    sure: true,
    stale: false,
    changedSlot: null,
    account: null,
  });

  const dispatcher = createBloodRpcDispatcher(deps);

  const staleBal = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getBalance",
    params: [WALLET_A],
  });
  assert.equal(staleBal.source, "rpc-fallback");
  assert.equal(staleBal.rpcCalls, 1);
  assert.deepEqual("result" in staleBal.response && staleBal.response.result, {
    context: { slot: 350_000_999 },
    value: 9_999_000,
  });

  const knownNull = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getAccountInfo",
    params: [WALLET_B, { encoding: "base64" }],
  });
  assert.equal(knownNull.source, "blood-svm");
  assert.equal(knownNull.rpcCalls, 0);
  assert.deepEqual("result" in knownNull.response && knownNull.response.result, {
    context: { slot: 350_000_950 },
    value: null,
  });
});

test("getSignaturesForAddress, simulateTransaction, and getEpochInfo enforce validation and route accurately", async () => {
  let liveInfo: unknown = { slot: 350_000_120, blockHeight: 330_000_120, passed: 9_820, missed: 4, nodes: 1_120 };
  const { deps, rpcLog } = createMockDeps({
    async readNodeLive() {
      return liveInfo;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "getSignaturesForAddress") {
        return [{ signature: SIG_A, slot: 350_000_119, err: null }] as T;
      }
      if (method === "simulateTransaction") {
        return {
          context: { slot: 350_000_120 },
          value: { err: null, logs: ["Program log: ok"], unitsConsumed: 12_345 },
        } as T;
      }
      if (method === "getEpochInfo") {
        return {
          absoluteSlot: 350_000_120,
          blockHeight: 330_000_100,
          epoch: 810,
          slotIndex: 80_120,
          slotsInEpoch: 432_000,
          transactionCount: 123_456_789,
        } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. Valid getSignaturesForAddress forwards to upstream RPC
  const sigsRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getSignaturesForAddress",
    params: [WALLET_A, { limit: 25, before: SIG_B }],
  });
  assert.equal(sigsRes.source, "rpc-fallback");
  assert.equal(sigsRes.rpcCalls, 1);
  assert.deepEqual(rpcLog[0], {
    method: "getSignaturesForAddress",
    params: [WALLET_A, { limit: 25, before: SIG_B }],
  });
  assert.ok("result" in sigsRes.response);
  assert.equal((sigsRes.response.result as { signature: string }[])[0].signature, SIG_A);

  // 2. Valid simulateTransaction forwards unsigned or signed payload to upstream RPC
  const unsignedTx = buildUnsignedV0TxBase64();
  const simRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "simulateTransaction",
    params: [unsignedTx, { encoding: "base64", sigVerify: false }],
  });
  assert.equal(simRes.source, "rpc-fallback");
  assert.equal(simRes.rpcCalls, 1);
  assert.deepEqual(rpcLog[1], {
    method: "simulateTransaction",
    params: [unsignedTx, { encoding: "base64", sigVerify: false }],
  });
  assert.ok("result" in simRes.response);
  assert.equal(
    (simRes.response.result as { value: { unitsConsumed: number } }).value.unitsConsumed,
    12_345,
  );

  // 3. getEpochInfo defaults to upstream RPC for finalized blockHeight accuracy
  const epochRpc = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "getEpochInfo",
    params: [{ commitment: "finalized" }],
  });
  assert.equal(epochRpc.source, "rpc-fallback");
  assert.equal(epochRpc.rpcCalls, 1);
  assert.deepEqual(rpcLog[2], {
    method: "getEpochInfo",
    params: [{ commitment: "finalized" }],
  });
  assert.ok("result" in epochRpc.response);
  assert.equal((epochRpc.response.result as { blockHeight: number }).blockHeight, 330_000_100);

  // 4. getEpochInfo with bloodOnly: true synthesizes from Blood Node /live at 0 RPC
  const beforeBloodOnly = rpcLog.length;
  const epochLocal = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 4,
    method: "getEpochInfo",
    params: [{ bloodOnly: true }],
  });
  assert.equal(epochLocal.source, "blood-node");
  assert.equal(epochLocal.rpcCalls, 0);
  assert.equal(rpcLog.length, beforeBloodOnly);
  assert.deepEqual("result" in epochLocal.response && epochLocal.response.result, {
    absoluteSlot: 350_000_120,
    blockHeight: 330_000_120,
    epoch: Math.floor(350_000_120 / 432_000),
    slotIndex: 350_000_120 % 432_000,
    slotsInEpoch: 432_000,
    transactionCount: null,
  });

  // 5. getEpochInfo with bloodOnly: true returns -32000 at 0 RPC when Blood Node is unreachable
  liveInfo = null;
  const epochOffline = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 5,
    method: "getEpochInfo",
    params: [{ bloodOnly: true }],
  });
  assert.equal(epochOffline.source, "blood-node");
  assert.equal(epochOffline.rpcCalls, 0);
  assert.equal(rpcLog.length, beforeBloodOnly);
  assert.ok("error" in epochOffline.response);
  assert.equal(epochOffline.response.error.code, RPC_ERR.SERVER_ERROR);

  // 6. Strict -32602 param validation burns 0 RPC calls
  const invalidCases = [
    { jsonrpc: "2.0" as const, id: 10, method: "getSignaturesForAddress", params: ["bad-addr"] },
    { jsonrpc: "2.0" as const, id: 11, method: "getSignaturesForAddress", params: [WALLET_A, "not-obj"] },
    { jsonrpc: "2.0" as const, id: 12, method: "getSignaturesForAddress", params: [WALLET_A, { limit: 0 }] },
    { jsonrpc: "2.0" as const, id: 13, method: "getSignaturesForAddress", params: [WALLET_A, { limit: 1_001 }] },
    { jsonrpc: "2.0" as const, id: 14, method: "getSignaturesForAddress", params: [WALLET_A, { limit: 12.5 }] },
    { jsonrpc: "2.0" as const, id: 15, method: "simulateTransaction", params: ["   "] },
    { jsonrpc: "2.0" as const, id: 16, method: "simulateTransaction", params: [123] },
    { jsonrpc: "2.0" as const, id: 17, method: "simulateTransaction", params: [unsignedTx, "bad-cfg"] },
    { jsonrpc: "2.0" as const, id: 18, method: "getEpochInfo", params: ["finalized"] },
  ];
  for (const req of invalidCases) {
    const res = await dispatcher.dispatchSingle(req);
    assert.equal(res.rpcCalls, 0);
    assert.ok("error" in res.response);
    assert.equal(res.response.error.code, RPC_ERR.INVALID_PARAMS);
  }
  assert.equal(rpcLog.length, beforeBloodOnly);
});

test("getTransaction and getBlock are whole and come out of our RPC in every encoding, and only bloodOnly takes the engine's short form", async () => {
  const { deps, marketMap, rpcLog } = createMockDeps({
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "getTransaction") {
        return {
          slot: 350_000_600,
          meta: {
            err: null,
            fee: 5_000,
            innerInstructions: [{ index: 0, instructions: [{ programId: TOKEN_PROGRAM_ID }] }],
            preTokenBalances: [{ accountIndex: 1, mint: MINT_A }],
            postTokenBalances: [{ accountIndex: 1, mint: MINT_A }],
          },
          transaction: { signatures: [SIG_A], message: { accountKeys: [] } },
        } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  marketMap.set(`/market/explorer/tx/${SIG_A}`, {
    sig: SIG_A,
    slot: 350_000_600,
    at: 1_750_000_000,
    ok: true,
    kind: 1,
    signer: WALLET_A,
    mint: MINT_A,
    symbol: "SNKY",
    sol: 1.2,
    usd: 180,
  });

  const dispatcher = createBloodRpcDispatcher(deps);

  // The engine knows a trade of it, but not its accounts, and a client could do nothing with that.
  for (const params of [[SIG_A], [SIG_A, { encoding: "json", maxSupportedTransactionVersion: 0 }], [SIG_A, { encoding: "base64" }]]) {
    const whole = await dispatcher.dispatchSingle({ jsonrpc: "2.0", id: 1, method: "getTransaction", params });
    assert.deepEqual([whole.source, whole.rpcCalls, rpcLog.pop()], ["rpc-fallback", 1, { method: "getTransaction", params }]);
  }
  const block = await dispatcher.dispatchSingle({ jsonrpc: "2.0", id: 1, method: "getBlock", params: [350_000_600, { transactionDetails: "none" }] });
  assert.deepEqual([block.source, rpcLog.pop()?.params], ["rpc-fallback", [350_000_600, { transactionDetails: "none" }]]);

  // encoding: "jsonParsed" -> full innerInstructions & token balances
  const parsedRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "getTransaction",
    params: [SIG_A, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }],
  });
  assert.equal(parsedRes.source, "rpc-fallback");
  assert.equal(parsedRes.rpcCalls, 1);
  assert.equal(rpcLog.length, 1);
  assert.deepEqual(rpcLog[0], {
    method: "getTransaction",
    params: [SIG_A, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }],
  });
  assert.ok("result" in parsedRes.response);
  const meta = (parsedRes.response.result as { meta: { innerInstructions: unknown[]; preTokenBalances: unknown[] } }).meta;
  assert.equal(meta.innerInstructions.length, 1);
  assert.equal(meta.preTokenBalances.length, 1);

  // encoding: "jsonParsed" with bloodOnly: true -> stays on Blood SVM at 0 RPC
  const bloodOnlyRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 4,
    method: "getTransaction",
    params: [SIG_A, { encoding: "jsonParsed", bloodOnly: true }],
  });
  assert.equal(bloodOnlyRes.source, "blood-svm");
  assert.equal(bloodOnlyRes.rpcCalls, 0);
  assert.equal(rpcLog.length, 1);
});

test("getMultipleAccounts with noCache: true bypasses LRU cache while still querying live Blood SVM and strips noCache before upstream RPC", async () => {
  const postLog: { path: string; body: string | Uint8Array; timeoutMs?: number }[] = [];
  const { deps, cache, rpcLog } = createMockDeps({
    async postMarketJson(path, body, timeoutMs) {
      postLog.push({ path, body, timeoutMs });
      if (path === "/market/rpc/accounts") {
        const requestedKeys = (body as string).split("\n");
        return {
          slot: 350_000_500,
          accounts: requestedKeys.map((k) =>
            k === WALLET_A
              ? {
                  known: true,
                  sure: true,
                  stale: false,
                  changedSlot: 350_000_490,
                  account: {
                    lamports: 111_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    space: 2,
                    dataBase64: Buffer.from([1, 1]).toString("base64"),
                  },
                }
              : {
                  known: false,
                  sure: false,
                  stale: false,
                  changedSlot: null,
                  account: null,
                },
          ),
        };
      }
      if (path === "/market/rpc/seed") return { ok: true, seeded: 1, slot: 350_000_999 };
      return null;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "getMultipleAccounts") {
        const keys = params[0] as string[];
        return {
          context: { slot: 350_000_999 },
          value: keys.map((_, i) => ({
            data: [Buffer.from([10 + i, 20 + i]).toString("base64"), "base64"],
            executable: false,
            lamports: 5_000_000 + i,
            owner: SYSTEM_PROGRAM_ID,
            rentEpoch: 0,
            space: 2,
          })),
        } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  // WALLET_B is warm in Hybrid LRU Cache (not in Blood SVM).
  cache.setAccount(
    WALLET_B,
    350_000_501,
    {
      data: [Buffer.from([2, 2]).toString("base64"), "base64"],
      executable: false,
      lamports: 222_000,
      owner: SYSTEM_PROGRAM_ID,
      rentEpoch: 0,
      space: 2,
    },
    1_750_000_000_000,
  );

  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. Baseline without noCache -> 1 atomic POST /market/rpc/accounts + LRU cache for WALLET_B -> 0 RPC
  const cachedRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getMultipleAccounts",
    params: [[WALLET_A, WALLET_B], { encoding: "base64" }],
  });
  assert.equal(cachedRes.rpcCalls, 0);
  assert.equal(cachedRes.source, "mixed");
  assert.equal(rpcLog.length, 0);
  assert.equal(postLog.filter((p) => p.path === "/market/rpc/accounts").length, 1);
  assert.equal(postLog[0].body, `${WALLET_A}\n${WALLET_B}`);

  // 2. With noCache: true -> STILL queries live slot-synced Blood SVM (WALLET_A at 0 RPC), bypasses LRU cache for WALLET_B, strips noCache before RPC!
  const freshRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getMultipleAccounts",
    params: [[WALLET_A, WALLET_B], { encoding: "base64", commitment: "processed", noCache: true }],
  });
  assert.equal(postLog.filter((p) => p.path === "/market/rpc/accounts").length, 2);
  assert.equal(freshRes.source, "mixed");
  assert.equal(freshRes.rpcCalls, 1);
  assert.equal(rpcLog.length, 1);
  // Only WALLET_B bypassed LRU and went to RPC; WALLET_A came directly from live Blood SVM!
  assert.deepEqual(rpcLog[0].params[0], [WALLET_B]);
  const sentCfg = rpcLog[0].params[1] as Record<string, unknown>;
  assert.equal("noCache" in sentCfg, false);
  assert.equal(sentCfg.encoding, "base64");
  assert.equal(sentCfg.commitment, "processed");
  assert.ok("result" in freshRes.response);
  const freshBody = freshRes.response.result as {
    context: { slot: number };
    value: { lamports: number }[];
  };
  assert.equal(freshBody.context.slot, 350_000_999);
  assert.equal(freshBody.value[0].lamports, 111_000);
  assert.equal(freshBody.value[1].lamports, 5_000_000);

  // 3. Non-base64 encoding with noCache: true also strips noCache before upstream RPC
  const parsedFresh = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "getMultipleAccounts",
    params: [[WALLET_A], { encoding: "jsonParsed", noCache: true }],
  });
  assert.equal(parsedFresh.source, "rpc-fallback");
  assert.equal(parsedFresh.rpcCalls, 1);
  assert.equal(rpcLog.length, 2);
  const sentParsedCfg = rpcLog[1].params[1] as Record<string, unknown>;
  assert.equal("noCache" in sentParsedCfg, false);
  assert.equal(sentParsedCfg.encoding, "jsonParsed");
});

// ---------------------------------------------------------------------------
// 5. Level 1 Blood RPC Tests (Simulate, Seed, Batch Statuses, Epoch Anchor, Safety Fixes)
// ---------------------------------------------------------------------------

test("simulateTransaction runs 0-RPC via POST /market/rpc/simulate when sure:true, handles ?inner=1, and falls back when sure:false or sigVerify:true", async () => {
  const postLog: { path: string; body: string | Uint8Array; timeoutMs?: number }[] = [];
  let svmSimResponse: unknown = null;

  const { deps, rpcLog } = createMockDeps({
    async postMarketJson(path, body, timeoutMs) {
      postLog.push({ path, body, timeoutMs });
      return svmSimResponse;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "simulateTransaction") {
        return {
          context: { slot: 350_001_050 },
          value: { err: null, logs: ["Program log: rpc-fallback"], unitsConsumed: 55_000 },
        } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  const dispatcher = createBloodRpcDispatcher(deps);
  const unsignedV0 = buildUnsignedV0TxBase64();
  const decoded = decodeTransactionBytes(unsignedV0, { encoding: "base64" });
  assert.equal(decoded.ok, true);

  // 1. Unsigned draft tx with sure: true -> 0 RPC via Blood SVM!
  svmSimResponse = {
    slot: 350_001_000,
    sure: true,
    err: null,
    logs: ["Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr invoke [1]", "Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr success"],
    unitsConsumed: 14_320,
    loadedAccountsDataSize: 4_096,
    returnData: { programId: MEMO_V2.toBase58(), data: ["AQID", "base64"] },
    innerInstructions: [{ index: 0, instructions: [] }],
    missing: [],
    stale: [],
  };

  const simHit = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "simulateTransaction",
    params: [unsignedV0, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true }],
  });
  assert.equal(simHit.source, "blood-svm");
  assert.equal(simHit.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  assert.equal(postLog.length, 1);
  assert.equal(postLog[0].path, "/market/rpc/simulate");
  assert.ok(postLog[0].body instanceof Uint8Array);
  assert.ok("result" in simHit.response);
  assert.deepEqual(simHit.response.result, {
    context: { slot: 350_001_000 },
    value: {
      err: null,
      logs: [
        "Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr invoke [1]",
        "Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr success",
      ],
      accounts: null,
      unitsConsumed: 14_320,
      returnData: { programId: MEMO_V2.toBase58(), data: ["AQID", "base64"] },
      loadedAccountsDataSize: 4_096,
    },
  });

  // 2. innerInstructions: true -> hits /market/rpc/simulate?inner=1 and includes innerInstructions!
  const simInner = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "simulateTransaction",
    params: [unsignedV0, { encoding: "base64", sigVerify: false, innerInstructions: true }],
  });
  assert.equal(simInner.source, "blood-svm");
  assert.equal(simInner.rpcCalls, 0);
  assert.equal(postLog[1].path, "/market/rpc/simulate?inner=1");
  assert.ok("result" in simInner.response);
  assert.deepEqual(
    (simInner.response.result as { value: { innerInstructions: unknown[] } }).value.innerInstructions,
    [{ index: 0, instructions: [] }],
  );

  // 3. Blood SVM returns sure: false (missing account) -> falls back cleanly to upstream RPC!
  svmSimResponse = {
    slot: 350_001_001,
    sure: false,
    err: null,
    logs: [],
    unitsConsumed: 0,
    loadedAccountsDataSize: 0,
    returnData: null,
    innerInstructions: [],
    missing: [WALLET_C],
    stale: [],
  };
  assert.equal(parseSvmSimulate(svmSimResponse)?.sure, false);
  const simMiss = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "simulateTransaction",
    params: [unsignedV0, { encoding: "base64", sigVerify: false }],
  });
  assert.equal(simMiss.source, "rpc-fallback");
  assert.equal(simMiss.rpcCalls, 1);
  assert.equal(rpcLog.length, 1);

  // 4. sigVerify: true or replaceRecentBlockhash: false skips Blood SVM and forwards to upstream RPC
  const postsBeforeStrict = postLog.length;
  const simSigVerify = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 4,
    method: "simulateTransaction",
    params: [unsignedV0, { encoding: "base64", sigVerify: true }],
  });
  const simNoReplace = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 5,
    method: "simulateTransaction",
    params: [unsignedV0, { encoding: "base64", replaceRecentBlockhash: false }],
  });
  assert.equal(postLog.length, postsBeforeStrict);
  assert.equal(simSigVerify.source, "rpc-fallback");
  assert.equal(simNoReplace.source, "rpc-fallback");
  assert.equal(rpcLog.length, 3);
});

test("encodeSeedBatch produces exact binary layout and cold getBalance/getAccountInfo/getMultipleAccounts fire write-through /market/rpc/seed", async () => {
  const dataBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x42]);
  const encoded = encodeSeedBatch(350_123_456, [
    {
      address: WALLET_A,
      account: {
        data: [dataBytes.toString("base64"), "base64"],
        executable: true,
        lamports: 9_876_543_210,
        owner: TOKEN_PROGRAM_ID,
        rentEpoch: 0,
        space: dataBytes.length,
      },
    },
    {
      address: WALLET_B,
      account: null,
    },
  ]);

  // Verify header (10B) + record 1 (78 + 5 = 83B) + record 2 (33B) = 126 bytes
  assert.equal(encoded.byteLength, 10 + 83 + 33);
  const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  assert.equal(view.getBigUint64(0, true), 350_123_456n);
  assert.equal(view.getUint16(8, true), 2);
  // Record 1: present = 1
  assert.equal(new PublicKey(encoded.subarray(10, 42)).toBase58(), WALLET_A);
  assert.equal(encoded[42], 1);
  assert.equal(new PublicKey(encoded.subarray(43, 75)).toBase58(), TOKEN_PROGRAM_ID);
  assert.equal(view.getBigUint64(75, true), 9_876_543_210n);
  assert.equal(encoded[83], 1); // executable = true
  assert.equal(view.getUint32(84, true), 5);
  assert.deepEqual([...encoded.subarray(88, 93)], [0xde, 0xad, 0xbe, 0xef, 0x42]);
  // Record 2: present = 0
  assert.equal(new PublicKey(encoded.subarray(93, 125)).toBase58(), WALLET_B);
  assert.equal(encoded[125], 0);

  // End-to-end fire-and-forget write-through seeding on cold misses
  const seedPayloads: Uint8Array[] = [];
  const { deps } = createMockDeps({
    async postMarketJson(path, body) {
      if (path === "/market/rpc/seed" && body instanceof Uint8Array) {
        seedPayloads.push(body);
        return { ok: true, seeded: 1, slot: 350_200_000 };
      }
      if (path === "/market/rpc/accounts") {
        const count = (body as string).split("\n").length;
        return {
          slot: 350_199_999,
          accounts: Array.from({ length: count }, () => ({
            known: false,
            sure: false,
            stale: false,
            changedSlot: null,
            account: null,
          })),
        };
      }
      return null;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      if (method === "getBalance") {
        return { context: { slot: 350_200_001 }, value: 2_500_000_000 } as T;
      }
      if (method === "getAccountInfo") {
        return {
          context: { slot: 350_200_002 },
          value: {
            data: [Buffer.from([7, 8, 9]).toString("base64"), "base64"],
            executable: false,
            lamports: 1_500_000,
            owner: TOKEN_PROGRAM_ID,
            rentEpoch: 0,
            space: 3,
          },
        } as T;
      }
      if (method === "getMultipleAccounts") {
        const keys = params[0] as string[];
        return {
          context: { slot: 350_200_003 },
          value: keys.map((k) =>
            k === WALLET_C
              ? null
              : {
                  data: ["AA==", "base64"],
                  executable: false,
                  lamports: 500_000,
                  owner: SYSTEM_PROGRAM_ID,
                  rentEpoch: 0,
                  space: 1,
                },
          ),
        } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  const dispatcher = createBloodRpcDispatcher(deps);

  await dispatcher.dispatchSingle({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [WALLET_B] });
  await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getAccountInfo",
    params: [WALLET_A, { encoding: "base64" }],
  });
  await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "getMultipleAccounts",
    params: [[WALLET_C], { encoding: "base64" }],
  });

  assert.equal(seedPayloads.length, 3);
  // Seed 1: getBalance cold wallet -> slot 350_200_001, present=1, lamports=2_500_000_000
  const v1 = new DataView(seedPayloads[0].buffer, seedPayloads[0].byteOffset, seedPayloads[0].byteLength);
  assert.equal(v1.getBigUint64(0, true), 350_200_001n);
  assert.equal(v1.getUint16(8, true), 1);
  assert.equal(new PublicKey(seedPayloads[0].subarray(10, 42)).toBase58(), WALLET_B);
  assert.equal(seedPayloads[0][42], 1);
  assert.equal(v1.getBigUint64(75, true), 2_500_000_000n);
  // Seed 2: getAccountInfo cold account -> slot 350_200_002, data [7,8,9]
  const v2 = new DataView(seedPayloads[1].buffer, seedPayloads[1].byteOffset, seedPayloads[1].byteLength);
  assert.equal(v2.getBigUint64(0, true), 350_200_002n);
  assert.equal(v2.getUint32(84, true), 3);
  assert.deepEqual([...seedPayloads[1].subarray(88, 91)], [7, 8, 9]);
  // Seed 3: getMultipleAccounts absent account -> slot 350_200_003, present=0
  const v3 = new DataView(seedPayloads[2].buffer, seedPayloads[2].byteOffset, seedPayloads[2].byteLength);
  assert.equal(v3.getBigUint64(0, true), 350_200_003n);
  assert.equal(new PublicKey(seedPayloads[2].subarray(10, 42)).toBase58(), WALLET_C);
  assert.equal(seedPayloads[2][42], 0);
});

test("getSignatureStatuses uses single batch POST /market/rpc/statuses instead of N+1 per-signature requests", async () => {
  const postLog: { path: string; body: string | Uint8Array }[] = [];
  let legacyReadCalls = 0;

  const { deps, rpcLog } = createMockDeps({
    async readMarketJson() {
      legacyReadCalls++;
      return null;
    },
    async postMarketJson(path, body) {
      postLog.push({ path, body });
      if (path === "/market/rpc/statuses") {
        const list = (body as string).split("\n");
        return {
          slot: 350_300_010,
          statuses: list.map((s) => {
            if (s === SIG_A) return { found: true, slot: 350_300_005, ok: true };
            if (s === SIG_B) return { found: true, slot: 350_300_008, ok: false };
            return null;
          }),
        };
      }
      return null;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "getSignatureStatuses") {
        assert.deepEqual(params[0], [SIG_C]);
        return {
          context: { slot: 350_300_012 },
          value: [
            {
              slot: 350_300_001,
              confirmations: null,
              err: null,
              status: { Ok: null },
              confirmationStatus: "finalized",
            },
          ],
        } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. All resolved by Blood SVM in 1 single batch POST -> 0 RPC, 0 legacy GETs
  const batchHit = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getSignatureStatuses",
    params: [[SIG_A, SIG_B]],
  });
  assert.equal(batchHit.source, "blood-svm");
  assert.equal(batchHit.rpcCalls, 0);
  assert.equal(legacyReadCalls, 0);
  assert.equal(postLog.length, 1);
  assert.equal(postLog[0].path, "/market/rpc/statuses");
  assert.equal(postLog[0].body, `${SIG_A}\n${SIG_B}`);
  assert.ok("result" in batchHit.response);
  const vals = (
    batchHit.response.result as {
      context: { slot: number };
      value: { slot: number; err: unknown; confirmationStatus: string }[];
    }
  ).value;
  assert.equal(vals[0].slot, 350_300_005);
  assert.equal(vals[0].err, null);
  assert.equal(vals[1].slot, 350_300_008);
  assert.deepEqual(vals[1].err, { Custom: 0 });

  // 2. Partial hit -> only missing SIG_C sent to upstream RPC
  const batchMixed = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getSignatureStatuses",
    params: [[SIG_A, SIG_C]],
  });
  assert.equal(batchMixed.source, "mixed");
  assert.equal(batchMixed.rpcCalls, 1);
  assert.equal(rpcLog.length, 1);
  assert.equal(legacyReadCalls, 0);
  assert.ok(parseSvmStatusesBatch({ slot: 1, statuses: [null] }, 1));
  assert.equal(parseSvmStatusesBatch({ slot: 1, statuses: [] }, 1), null);
});

test("anchored /market/rpc/epoch powers 0-RPC getEpochInfo, getBlockHeight, and exact getLatestBlockhash while keeping finalized exact", async () => {
  const { deps, marketMap, rpcLog } = createMockDeps({
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "getEpochInfo") {
        return {
          absoluteSlot: 350_000_080,
          blockHeight: 330_111_080,
          epoch: 810,
          slotIndex: 80_080,
          slotsInEpoch: 432_000,
          transactionCount: 400_000_000_000,
        } as T;
      }
      if (method === "getBlockHeight") {
        return 330_111_080 as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  marketMap.set("/market/rpc/epoch", {
    slot: 350_000_120,
    blockHeight: 330_111_120,
    epoch: 810,
    slotIndex: 80_120,
    slotsInEpoch: 432_000,
    transactionCount: 400_000_012_345,
    anchored: true,
  });

  const parsedEpoch = parseSvmEpoch(marketMap.get("/market/rpc/epoch"));
  assert.ok(parsedEpoch && parsedEpoch.anchored);

  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. Default & confirmed getEpochInfo -> 0 RPC via Blood SVM
  const epDefault = await dispatcher.dispatchSingle({ jsonrpc: "2.0", id: 1, method: "getEpochInfo" });
  const epConfirmed = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getEpochInfo",
    params: [{ commitment: "confirmed" }],
  });
  assert.equal(epDefault.source, "blood-svm");
  assert.equal(epDefault.rpcCalls, 0);
  assert.equal(epConfirmed.source, "blood-svm");
  assert.equal(epConfirmed.rpcCalls, 0);
  assert.deepEqual("result" in epDefault.response && epDefault.response.result, {
    absoluteSlot: 350_000_120,
    blockHeight: 330_111_120,
    epoch: 810,
    slotIndex: 80_120,
    slotsInEpoch: 432_000,
    transactionCount: 400_000_012_345,
  });

  // 2. getBlockHeight -> real anchored blockHeight (NOT slot!) at 0 RPC
  const bhRes = await dispatcher.dispatchSingle({ jsonrpc: "2.0", id: 3, method: "getBlockHeight" });
  assert.equal(bhRes.source, "blood-svm");
  assert.equal(bhRes.rpcCalls, 0);
  assert.equal("result" in bhRes.response && bhRes.response.result, 330_111_120);

  // 3. getLatestBlockhash -> exact lastValidBlockHeight = epoch.blockHeight + bh.left (330_111_120 + 148 = 330_111_268)
  const latestBh = await dispatcher.dispatchSingle({ jsonrpc: "2.0", id: 4, method: "getLatestBlockhash" });
  assert.equal(latestBh.source, "blood-node");
  assert.equal(latestBh.rpcCalls, 0);
  assert.deepEqual("result" in latestBh.response && latestBh.response.result, {
    context: { slot: 350_000_120 },
    value: {
      blockhash: BLOCKHASH_A,
      lastValidBlockHeight: 330_111_120 + 148,
    },
  });
  assert.equal(rpcLog.length, 0);

  // 4. commitment: "finalized" STILL verifies via upstream RPC unless bloodOnly: true!
  const epFinalized = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 5,
    method: "getEpochInfo",
    params: [{ commitment: "finalized" }],
  });
  assert.equal(epFinalized.source, "rpc-fallback");
  assert.equal(epFinalized.rpcCalls, 1);
  assert.equal(
    "result" in epFinalized.response && (epFinalized.response.result as { blockHeight: number }).blockHeight,
    330_111_080,
  );

  // 5. commitment: "finalized" + bloodOnly: true stays 0 RPC on Blood SVM
  const epFinalizedBloodOnly = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 6,
    method: "getEpochInfo",
    params: [{ commitment: "finalized", bloodOnly: true }],
  });
  assert.equal(epFinalizedBloodOnly.source, "blood-svm");
  assert.equal(epFinalizedBloodOnly.rpcCalls, 0);
  assert.equal(rpcLog.length, 1);
});

test("parseSvmAccount rejects truncated:true and null dataBase64 so large accounts fall back cleanly to RPC", async () => {
  // Top-level truncated: true (batch format)
  const batchTruncated = parseSvmAccount(
    {
      known: true,
      sure: true,
      stale: false,
      truncated: true,
      changedSlot: 350_000_100,
      account: {
        lamports: 9_000_000,
        owner: SYSTEM_PROGRAM_ID,
        executable: true,
        space: 600_000,
        dataBase64: "",
      },
    },
    350_000_200,
  );
  assert.ok(batchTruncated);
  assert.equal(batchTruncated.sure, false);
  assert.equal(batchTruncated.account, null);
  assert.equal(batchTruncated.slot, 350_000_200);

  // Nested account.truncated: true + dataBase64: null (single GET format)
  const singleTruncated = parseSvmAccount({
    slot: 350_000_200,
    known: true,
    sure: true,
    stale: false,
    changedSlot: 350_000_100,
    account: {
      lamports: 9_000_000,
      owner: SYSTEM_PROGRAM_ID,
      executable: true,
      space: 600_000,
      dataBase64: null,
      truncated: true,
    },
  });
  assert.ok(singleTruncated);
  assert.equal(singleTruncated.sure, false);
  assert.equal(singleTruncated.account, null);

  // End-to-end: getAccountInfo falls back to RPC instead of serving empty ""
  const { deps, marketMap, rpcLog } = createMockDeps({
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      return {
        context: { slot: 350_000_205 },
        value: {
          data: [Buffer.from("real-large-account").toString("base64"), "base64"],
          executable: true,
          lamports: 9_000_000,
          owner: SYSTEM_PROGRAM_ID,
          rentEpoch: 0,
          space: 18,
        },
      } as T;
    },
  });
  marketMap.set(`/market/rpc/account/${WALLET_A}`, {
    slot: 350_000_200,
    known: true,
    sure: true,
    stale: false,
    truncated: true,
    changedSlot: 350_000_100,
    account: { lamports: 9_000_000, owner: SYSTEM_PROGRAM_ID, executable: true, space: 600_000, dataBase64: "" },
  });

  const dispatcher = createBloodRpcDispatcher(deps);
  const res = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getAccountInfo",
    params: [WALLET_A, { encoding: "base64" }],
  });
  assert.equal(res.source, "rpc-fallback");
  assert.equal(res.rpcCalls, 1);
  assert.equal(rpcLog.length, 1);
  assert.ok("result" in res.response);
  const val = (res.response.result as { value: { data: [string, string] } }).value;
  assert.equal(Buffer.from(val.data[0], "base64").toString("utf8"), "real-large-account");
});

test("parseSvmAsset parses numeric-string supply & string curve, getAsset passes skipChainRpc:true, and getTokenAccountsByOwner { programId } does not silently drop untracked tokens", async () => {
  // 1. parseSvmAsset handles string u64 supply (base units / 10^decimals) and string pubkey curve
  const parsed = parseSvmAsset({
    slot: 350_000_500,
    found: true,
    id: MINT_A,
    name: "Sneaky",
    symbol: "SNKY",
    uri: "https://ipfs.io/ipfs/QmSnky",
    decimals: 6,
    supply: "1000000000000000",
    priceUsd: 0.02,
    marketCapUsd: 20_000_000,
    holders: 500,
    creator: WALLET_A,
    tokenProgram: TOKEN_PROGRAM_ID,
    mintAuthority: null,
    freezeAuthority: null,
    curve: POOL_A,
    pool: null,
    bonded: 0,
    whole: 1,
    extensions: [],
  });
  assert.ok(parsed);
  assert.equal(parsed.supply, 1_000_000_000);
  assert.equal(parsed.curve, POOL_A);
  const das = formatDasAsset(parsed);
  assert.equal(das.token_info.supply, 1_000_000_000);
  assert.equal(das.blood_forensics?.curve, POOL_A);

  // 2. getAsset calls readAbout with { skipChainRpc: true } for tracked coins
  const aboutCalls: { mint: string; options?: { skipChainRpc?: boolean } }[] = [];
  const { deps, marketMap, rpcLog } = createMockDeps({
    async readAbout(mint, options) {
      aboutCalls.push({ mint, options });
      return null;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "getTokenAccountsByOwner") {
        return {
          context: { slot: 350_000_505 },
          value: [
            { pubkey: POOL_A, account: { owner: TOKEN_PROGRAM_ID, data: ["AA==", "base64"] } },
            { pubkey: WALLET_C, account: { owner: TOKEN_PROGRAM_ID, data: ["AQ==", "base64"] } },
          ],
        } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  marketMap.set(`/market/rpc/asset/${MINT_A}`, {
    slot: 350_000_500,
    found: true,
    id: MINT_A,
    name: "Sneaky",
    symbol: "SNKY",
    uri: "https://ipfs.io/ipfs/QmSnky",
    decimals: 6,
    supply: "1000000000000000",
    curve: POOL_A,
    tokenProgram: TOKEN_PROGRAM_ID,
  });
  marketMap.set(`/market/rpc/tokens/${WALLET_A}`, {
    slot: 350_000_500,
    owner: WALLET_A,
    tokens: [
      {
        mint: MINT_A,
        symbol: "SNKY",
        name: "Sneaky",
        amountRaw: "1000000",
        decimals: 6,
        uiAmount: 1,
        priceUsd: 0.02,
        valueUsd: 0.02,
        tokenProgram: TOKEN_PROGRAM_ID,
      },
    ],
  });

  const dispatcher = createBloodRpcDispatcher(deps);
  const assetRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getAsset",
    params: { id: MINT_A },
  });
  assert.equal(assetRes.source, "blood-svm");
  assert.equal(assetRes.rpcCalls, 0);
  assert.deepEqual(aboutCalls, [{ mint: MINT_A, options: { skipChainRpc: true } }]);

  // 3. getTokenAccountsByOwner with { programId } falls back to upstream RPC so USDC/WSOL are NEVER silently dropped!
  const progRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getTokenAccountsByOwner",
    params: [WALLET_A, { programId: TOKEN_PROGRAM_ID }, { encoding: "base64" }],
  });
  assert.equal(progRes.source, "rpc-fallback");
  assert.equal(progRes.rpcCalls, 1);
  assert.equal(rpcLog.length, 1);
  assert.ok("result" in progRes.response);
  assert.equal((progRes.response.result as { value: unknown[] }).value.length, 2);

  // 4. { programId } with bloodOnly: true explicitly stays 0 RPC on Blood SVM
  const progBloodOnly = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "getTokenAccountsByOwner",
    params: [WALLET_A, { programId: TOKEN_PROGRAM_ID }, { encoding: "base64", bloodOnly: true }],
  });
  assert.equal(progBloodOnly.source, "blood-svm");
  assert.equal(progBloodOnly.rpcCalls, 0);
  assert.equal(rpcLog.length, 1);

  // 5. { mint } query matching a tracked token STILL short-circuits to Blood SVM at 0 RPC
  const mintHit = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 4,
    method: "getTokenAccountsByOwner",
    params: [WALLET_A, { mint: MINT_A }, { encoding: "jsonParsed" }],
  });
  assert.equal(mintHit.source, "blood-svm");
  assert.equal(mintHit.rpcCalls, 0);
  assert.equal(rpcLog.length, 1);
});

// ---------------------------------------------------------------------------
// 6. Level 3 Blood State NVMe Tests (3-Tier Waterfall, Zero-RPC Tokens, Cold Simulate, Dual Seed, Offline Degradation)
// ---------------------------------------------------------------------------

test("Level 3 NVMe resolves cold/stale getBalance, getAccountInfo, and getMultipleAccounts at 0 RPC via POST /state/accounts", async () => {
  const statePostLog: { path: string; body: string | Uint8Array }[] = [];
  const { deps, marketMap, rpcLog } = createMockDeps({
    async postMarketJson(path, body) {
      if (path === "/market/rpc/accounts") {
        const reqKeys = (body as string).split("\n");
        return {
          slot: 360_000_100,
          accounts: reqKeys.map((k) =>
            k === WALLET_A
              ? {
                  known: true,
                  sure: true,
                  stale: false,
                  changedSlot: 360_000_090,
                  account: {
                    lamports: 1_111_000,
                    owner: SYSTEM_PROGRAM_ID,
                    executable: false,
                    space: 0,
                    dataBase64: "",
                  },
                }
              : {
                  known: false,
                  sure: false,
                  stale: false,
                  changedSlot: null,
                  account: null,
                },
          ),
        };
      }
      return null;
    },
    async postStateJson(path, body) {
      statePostLog.push({ path, body });
      if (path === "/state/accounts") {
        const reqKeys = (body as string).split("\n");
        return {
          slot: 360_000_105,
          accounts: reqKeys.map((k) => {
            if (k === WALLET_B) {
              return {
                slot: 360_000_105,
                known: true,
                sure: true,
                stale: false,
                changedSlot: 359_990_000,
                account: {
                  lamports: 7_777_000,
                  owner: TOKEN_PROGRAM_ID,
                  executable: false,
                  space: 4,
                  dataBase64: Buffer.from([11, 22, 33, 44]).toString("base64"),
                },
              };
            }
            if (k === WALLET_C) {
              // Known empty (lamports == 0 / nonexistent in full snapshot) -> sure: true, account: null
              return {
                slot: 360_000_105,
                known: true,
                sure: true,
                stale: false,
                changedSlot: null,
                account: null,
              };
            }
            return {
              slot: 360_000_105,
              known: false,
              sure: false,
              stale: false,
              changedSlot: null,
              account: null,
            };
          }),
        };
      }
      return null;
    },
  });

  // WALLET_B is stale in Blood SVM RAM -> should fall through to Blood State NVMe at 0 RPC!
  marketMap.set(`/market/rpc/balance/${WALLET_B}`, {
    slot: 359_000_000,
    known: true,
    sure: true,
    stale: true,
    lamports: 1,
    changedSlot: 358_000_000,
    trackedTokens: 0,
  });
  marketMap.set(`/market/rpc/account/${WALLET_B}`, {
    slot: 359_000_000,
    known: false,
    sure: false,
    stale: true,
    changedSlot: null,
    account: null,
  });

  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. Stale SVM balance -> Blood State NVMe resolves at 0 RPC!
  const balRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getBalance",
    params: [WALLET_B],
  });
  assert.equal(balRes.source, "blood-state");
  assert.equal(balRes.rpcCalls, 0);
  assert.deepEqual("result" in balRes.response && balRes.response.result, {
    context: { slot: 360_000_105 },
    value: 7_777_000,
  });

  // 2. Cold getAccountInfo with dataSlice -> Blood State NVMe resolves & slices accurately at 0 RPC!
  const accRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getAccountInfo",
    params: [WALLET_B, { encoding: "base64", dataSlice: { offset: 1, length: 2 } }],
  });
  assert.equal(accRes.source, "blood-state");
  assert.equal(accRes.rpcCalls, 0);
  assert.ok("result" in accRes.response);
  const accVal = (accRes.response.result as { value: { data: [string, string]; lamports: number } }).value;
  assert.equal(accVal.lamports, 7_777_000);
  assert.deepEqual([...Buffer.from(accVal.data[0], "base64")], [22, 33]);

  // 3. getMultipleAccounts mixing Blood SVM (WALLET_A) + Blood State NVMe (WALLET_B & known-empty WALLET_C) -> 0 RPC!
  const multiRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "getMultipleAccounts",
    params: [[WALLET_A, WALLET_B, WALLET_C], { encoding: "base64", noCache: true }],
  });
  assert.equal(multiRes.source, "mixed");
  assert.equal(multiRes.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  assert.ok("result" in multiRes.response);
  const vals = (multiRes.response.result as { context: { slot: number }; value: ({ lamports: number } | null)[] }).value;
  assert.equal(vals[0]?.lamports, 1_111_000);
  assert.equal(vals[1]?.lamports, 7_777_000);
  assert.equal(vals[2], null);

  // Confirm only the 2 SVM-missing keys (WALLET_B, WALLET_C) were sent to POST /state/accounts!
  const lastStatePost = statePostLog[statePostLog.length - 1];
  assert.equal(lastStatePost.path, "/state/accounts");
  assert.equal(lastStatePost.body, `${WALLET_B}\n${WALLET_C}`);
});

test("Level 3 NVMe serves getTokenAccountsByOwner at 0 RPC when complete:true (base64 & jsonParsed) and falls through when complete:false", async () => {
  const realTokenBytes = Buffer.from(encodeSplTokenAccountBase64(MINT_A, WALLET_A, "125000000"), "base64");
  const realT22Bytes = Buffer.concat([
    Buffer.from(encodeSplTokenAccountBase64(MINT_B, WALLET_A, "4200000000"), "base64"),
    Buffer.from([2, 7, 0, 0, 0]), // Token-2022 AccountType=2 + ImmutableOwner TLV
  ]);
  const mintBMintB64 = buildSplMintBase64({
    mintAuthority: null,
    supply: 1_000_000_000_000n,
    decimals: 9,
    freezeAuthority: null,
  });

  let stateComplete = true;
  const stateGetPaths: string[] = [];

  const { deps, rpcLog } = createMockDeps({
    async readStateJson(path) {
      stateGetPaths.push(path);
      if (path.startsWith(`/state/tokens/${WALLET_A}`)) {
        return {
          slot: 360_100_000,
          complete: stateComplete,
          tokens: [
            {
              pubkey: POOL_A,
              mint: MINT_A,
              owner: WALLET_A,
              amount: "125000000",
              program: TOKEN_PROGRAM_ID,
              slot: 360_099_990,
              lamports: 2_039_280,
              dataBase64: realTokenBytes.toString("base64"),
              decimals: 6,
            },
            {
              pubkey: WALLET_C,
              mint: MINT_B,
              owner: WALLET_A,
              amount: "4200000000",
              program: TOKEN_2022_PROGRAM_ID,
              slot: 360_099_995,
              lamports: 2_157_600,
              dataBase64: realT22Bytes.toString("base64"),
              // Omit decimals to test 0-RPC mint lookup via POST /state/accounts!
            },
          ],
        };
      }
      return null;
    },
    async postStateJson(path, body) {
      if (path === "/state/accounts") {
        const reqKeys = (body as string).split("\n");
        return {
          slot: 360_100_000,
          accounts: reqKeys.map((k) =>
            k === MINT_B
              ? {
                  slot: 360_100_000,
                  known: true,
                  sure: true,
                  stale: false,
                  changedSlot: 350_000_000,
                  account: {
                    lamports: 1_461_600,
                    owner: TOKEN_2022_PROGRAM_ID,
                    executable: false,
                    space: 82,
                    dataBase64: mintBMintB64,
                  },
                }
              : { known: false, sure: false, stale: false, changedSlot: null, account: null },
          ),
        };
      }
      return null;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "getTokenAccountsByOwner") {
        return { context: { slot: 360_100_010 }, value: [{ pubkey: POOL_A, account: { owner: TOKEN_PROGRAM_ID } }] } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  assert.equal(formatTokenUiAmountString("125000000", 6), "125");
  assert.equal(formatTokenUiAmountString("4200000000", 9), "4.2");
  assert.equal(formatTokenUiAmountString("500", 6), "0.0005");
  assert.equal(parseStateTokens({ slot: 1, complete: true, tokens: [] })?.complete, true);

  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. complete: true + { programId: TOKEN_2022_PROGRAM_ID } + base64 -> real T22 bytes (170B) & real lamports at 0 RPC!
  const t22Base64 = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getTokenAccountsByOwner",
    params: [WALLET_A, { programId: TOKEN_2022_PROGRAM_ID }, { encoding: "base64" }],
  });
  assert.equal(t22Base64.source, "blood-state");
  assert.equal(t22Base64.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  assert.ok("result" in t22Base64.response);
  const t22Val = (
    t22Base64.response.result as {
      context: { slot: number };
      value: { pubkey: string; account: { lamports: number; space: number; owner: string; data: [string, string] } }[];
    }
  ).value;
  assert.equal(t22Val.length, 1);
  assert.equal(t22Val[0].pubkey, WALLET_C);
  assert.equal(t22Val[0].account.lamports, 2_157_600);
  assert.equal(t22Val[0].account.space, 170);
  assert.equal(t22Val[0].account.data[0], realT22Bytes.toString("base64"));

  // 2. complete: true + { mint: MINT_B } + jsonParsed -> resolves decimals=9 from NVMe mint account at 0 RPC!
  const mintParsed = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getTokenAccountsByOwner",
    params: [WALLET_A, { mint: MINT_B }, { encoding: "jsonParsed" }],
  });
  assert.equal(mintParsed.source, "blood-state");
  assert.equal(mintParsed.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  assert.ok("result" in mintParsed.response);
  const parsedItem = (
    mintParsed.response.result as {
      value: {
        pubkey: string;
        account: {
          data: {
            program: string;
            parsed: { info: { tokenAmount: { amount: string; decimals: number; uiAmount: number; uiAmountString: string } } };
          };
        };
      }[];
    }
  ).value[0];
  assert.equal(parsedItem.account.data.program, "spl-token-2022");
  assert.deepEqual(parsedItem.account.data.parsed.info.tokenAmount, {
    amount: "4200000000",
    decimals: 9,
    uiAmount: 4.2,
    uiAmountString: "4.2",
  });

  // 3. complete: false -> gracefully falls through to upstream RPC so partial snapshots never drop untracked tokens!
  stateComplete = false;
  const incompleteRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "getTokenAccountsByOwner",
    params: [WALLET_A, { programId: TOKEN_PROGRAM_ID }, { encoding: "base64" }],
  });
  assert.equal(incompleteRes.source, "rpc-fallback");
  assert.equal(incompleteRes.rpcCalls, 1);
  assert.equal(rpcLog.length, 1);

  // Pure helper direct verification
  const parsedDirect = parseStateTokens({
    slot: 10,
    complete: true,
    tokens: [
      {
        pubkey: POOL_A,
        mint: MINT_A,
        owner: WALLET_A,
        amount: "1000000",
        program: TOKEN_PROGRAM_ID,
        slot: 9,
        lamports: 2_039_280,
        dataBase64: realTokenBytes.toString("base64"),
        decimals: 6,
      },
    ],
  });
  assert.ok(parsedDirect);
  assert.equal(formatStateTokenAccountsByOwner(parsedDirect, { mint: MINT_A }, "base64").value.length, 1);
});

test("Level 3 NVMe resolves getSignatureStatuses via POST /state/statuses across all 3 local tiers before touching RPC", async () => {
  const statePosts: { path: string; body: string | Uint8Array }[] = [];
  const { deps, rpcLog } = createMockDeps({
    async postMarketJson(path, body) {
      if (path === "/market/rpc/statuses") {
        const list = (body as string).split("\n");
        return {
          slot: 360_200_050,
          statuses: list.map((s) => (s === SIG_A ? { found: true, slot: 360_200_045, ok: true } : null)),
        };
      }
      return null;
    },
    async seenByNode(sig) {
      if (sig === SIG_B) return { leaders: 3, slot: 360_200_048, ms: 280, over: false };
      return null;
    },
    async postStateJson(path, body) {
      statePosts.push({ path, body });
      if (path === "/state/statuses") {
        const list = (body as string).split("\n");
        return {
          slot: 360_200_050,
          statuses: list.map((s) =>
            s === SIG_C
              ? {
                  signature: SIG_C,
                  found: true,
                  slot: 355_000_000,
                  err: { InstructionError: [0, { Custom: 42 }] },
                  confirmationStatus: "confirmed",
                }
              : { signature: s, found: false, slot: 0, err: null, confirmationStatus: "confirmed" },
          ),
        };
      }
      return null;
    },
  });

  const dispatcher = createBloodRpcDispatcher(deps);
  const res = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getSignatureStatuses",
    params: [[SIG_A, SIG_B, SIG_C]],
  });

  assert.equal(res.rpcCalls, 0);
  assert.equal(res.source, "mixed");
  assert.equal(rpcLog.length, 0);
  assert.equal(statePosts.length, 1);
  assert.equal(statePosts[0].path, "/state/statuses");
  // Only SIG_C missed both Blood SVM and Blood Node /sent!
  assert.equal(statePosts[0].body, SIG_C);
  assert.ok("result" in res.response);
  const vals = (
    res.response.result as {
      value: { slot: number; err: unknown; status: unknown; confirmationStatus: string }[];
    }
  ).value;
  assert.equal(vals[0].slot, 360_200_045);
  assert.equal(vals[1].slot, 360_200_048);
  assert.equal(vals[2].slot, 355_000_000);
  assert.deepEqual(vals[2].err, { InstructionError: [0, { Custom: 42 }] });
  assert.deepEqual(vals[2].status, { Err: { InstructionError: [0, { Custom: 42 }] } });

  // Pure parser edge check
  assert.equal(parseStateStatusesBatch({ slot: 1, statuses: [] }, 2), null);
});

test("Level 3 NVMe getSignaturesForAddress serves contiguous tip at 0 RPC and falls back honestly on partial history or before cursor", async () => {
  let stateResp: unknown = null;
  const { deps, rpcLog } = createMockDeps({
    async readStateJson(path) {
      if (path.startsWith(`/state/signatures/${WALLET_A}`)) return stateResp;
      return null;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "getSignaturesForAddress") {
        return [{ signature: SIG_C, slot: 340_000_000, err: null, memo: null, blockTime: 1_740_000_000 }] as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. before unset + 2 contiguous recent sigs >= limit(2) -> 0 RPC from blood-state!
  stateResp = {
    slot: 360_300_000,
    complete: false,
    indexedSince: 359_000_000,
    signatures: [
      { signature: SIG_A, slot: 360_299_999, err: null, memo: null, blockTime: 1_750_000_100, confirmationStatus: "confirmed" },
      { signature: SIG_B, slot: 360_299_990, err: null, memo: null, blockTime: 1_750_000_090, confirmationStatus: "confirmed" },
    ],
  };
  assert.equal(parseStateSignatures(stateResp)?.signatures.length, 2);
  const fullTipHit = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getSignaturesForAddress",
    params: [WALLET_A, { limit: 2 }],
  });
  assert.equal(fullTipHit.source, "blood-state");
  assert.equal(fullTipHit.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  assert.equal("result" in fullTipHit.response && (fullTipHit.response.result as unknown[]).length, 2);

  // 2. Partial history (only 2 sigs < limit 10, complete: false) -> honestly falls back to upstream RPC!
  const partialFallback = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getSignaturesForAddress",
    params: [WALLET_A, { limit: 10 }],
  });
  assert.equal(partialFallback.source, "rpc-fallback");
  assert.equal(partialFallback.rpcCalls, 1);
  assert.equal(rpcLog.length, 1);

  // 3. Paginated cursor (`before` set) when complete: false -> honestly falls back to upstream RPC!
  const beforeFallback = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "getSignaturesForAddress",
    params: [WALLET_A, { limit: 2, before: SIG_A }],
  });
  assert.equal(beforeFallback.source, "rpc-fallback");
  assert.equal(beforeFallback.rpcCalls, 1);
  assert.equal(rpcLog.length, 2);

  // 4. complete: true -> serves even when count < limit at 0 RPC!
  stateResp = {
    slot: 360_300_000,
    complete: true,
    indexedSince: 1,
    signatures: [
      { signature: SIG_A, slot: 360_299_999, err: null, memo: null, blockTime: 1_750_000_100, confirmationStatus: "confirmed" },
    ],
  };
  const completeHit = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 4,
    method: "getSignaturesForAddress",
    params: [WALLET_A, { limit: 50 }],
  });
  assert.equal(completeHit.source, "blood-state");
  assert.equal(completeHit.rpcCalls, 0);
  assert.equal(rpcLog.length, 2);
});

test("Level 3 NVMe serves the short forms of getTransaction and getBlock on Blood SVM miss, without an outcome that nobody has written down", async () => {
  const signedLegacy = buildSignedLegacyTx();
  const { deps, rpcLog } = createMockDeps({
    async readStateJson(path) {
      if (path === `/state/tx/${signedLegacy.signature}`) {
        return {
          found: true,
          slot: 358_123_456,
          blockTime: 1_749_500_000,
          fee: 10_000,
          err: null,
          rawBase64: signedLegacy.base64,
          signers: [WALLET_A],
          programs: [MEMO_V2.toBase58()],
        };
      }
      if (path === "/state/block/358123456") {
        return {
          found: true,
          slot: 358_123_456,
          blockhash: BLOCKHASH_A,
          parentSlot: 358_123_455,
          blockTime: 1_749_500_000,
          txCount: 2,
          signatures: [signedLegacy.signature, SIG_B],
        };
      }
      return null;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "getTransaction") {
        return { slot: 358_123_456, meta: { err: null, innerInstructions: [{ index: 0, instructions: [] }] } } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  const parsedTx = parseStateTx({
    found: true,
    slot: 1,
    blockTime: 100,
    fee: 5_000,
    err: null,
    rawBase64: signedLegacy.base64,
    signers: [WALLET_A],
    programs: [MEMO_V2.toBase58()],
  });
  assert.ok(parsedTx);
  const formattedB64 = formatStateTxAsRpc(signedLegacy.signature, parsedTx, "base64");
  assert.equal(formattedB64.meta, null);
  assert.ok(Array.isArray(formattedB64.transaction));
  assert.equal(formattedB64.transaction[1], "base64");
  const parsedBlk = parseStateBlock({
    found: true,
    slot: 10,
    blockhash: BLOCKHASH_A,
    parentSlot: 9,
    blockTime: 100,
    txCount: 1,
    signatures: [SIG_A],
  });
  assert.ok(parsedBlk);
  const formattedBlk = formatStateBlockAsRpc(parsedBlk, "signatures");
  assert.ok("signatures" in formattedBlk);
  assert.deepEqual([formattedBlk.signatures, formattedBlk.blockHeight], [[SIG_A], null]);
  const fullBlk = formatStateBlockAsRpc(parsedBlk);
  assert.deepEqual("transactions" in fullBlk && fullBlk.transactions.map(({ meta }) => meta), [null]);

  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. Default JSON getTransaction -> Blood State NVMe at 0 RPC!
  const txJson = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getTransaction",
    params: [signedLegacy.signature, { bloodOnly: true }],
  });
  assert.equal(txJson.source, "blood-state");
  assert.equal(txJson.rpcCalls, 0);
  assert.ok("result" in txJson.response);
  assert.equal((txJson.response.result as { slot: number }).slot, 358_123_456);

  // 2. base64 getTransaction -> Blood State NVMe raw wire bytes at 0 RPC!
  const txB64 = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getTransaction",
    params: [signedLegacy.signature, { encoding: "base64", bloodOnly: true }],
  });
  assert.equal(txB64.source, "blood-state");
  assert.equal(txB64.rpcCalls, 0);
  assert.deepEqual("result" in txB64.response && (txB64.response.result as { transaction: unknown }).transaction, [
    signedLegacy.base64,
    "base64",
  ]);

  // 3. jsonParsed getTransaction STILL passes through to upstream RPC for full innerInstructions!
  const txParsed = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "getTransaction",
    params: [signedLegacy.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }],
  });
  assert.equal(txParsed.source, "rpc-fallback");
  assert.equal(txParsed.rpcCalls, 1);
  assert.equal(rpcLog.length, 1);

  // 4. Historical getBlock -> Blood State NVMe at 0 RPC!
  const blk = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 4,
    method: "getBlock",
    params: [358_123_456, { transactionDetails: "signatures", bloodOnly: true }],
  });
  assert.equal(blk.source, "blood-state");
  assert.equal(blk.rpcCalls, 0);
  assert.equal(rpcLog.length, 1);
  assert.deepEqual("result" in blk.response && (blk.response.result as { signatures: string[] }).signatures, [
    signedLegacy.signature,
    SIG_B,
  ]);
});

test("Level 3 NVMe hydrates cold simulateTransaction accounts via POST /state/accounts -> /market/rpc/seed -> 1 retry at 0 external RPC", async () => {
  const unsignedV0 = buildUnsignedV0TxBase64();
  let simCalls = 0;
  let seededToSvm = false;
  let nvmeHasAll = true;
  const seedPayloads: Uint8Array[] = [];

  const { deps, rpcLog } = createMockDeps({
    async postMarketJson(path, body) {
      if (path === "/market/rpc/simulate") {
        simCalls++;
        if (!seededToSvm) {
          return {
            slot: 360_400_000,
            sure: false,
            err: null,
            logs: [],
            unitsConsumed: 0,
            loadedAccountsDataSize: 0,
            returnData: null,
            innerInstructions: [],
            missing: [WALLET_A],
            stale: [WALLET_B],
          };
        }
        return {
          slot: 360_400_001,
          sure: true,
          err: null,
          logs: ["Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr invoke [1]", "Program log: hydrated-from-nvme"],
          unitsConsumed: 11_111,
          loadedAccountsDataSize: 1_024,
          returnData: null,
          innerInstructions: [],
          missing: [],
          stale: [],
        };
      }
      if (path === "/market/rpc/seed" && body instanceof Uint8Array) {
        seedPayloads.push(body);
        seededToSvm = true;
        return { ok: true, seeded: 2, slot: 360_400_000 };
      }
      return null;
    },
    async postStateJson(path, body) {
      if (path === "/state/accounts") {
        const keys = (body as string).split("\n");
        return {
          slot: 360_400_000,
          accounts: keys.map((k) => {
            if (k === WALLET_A) {
              return {
                slot: 360_400_000,
                known: true,
                sure: true,
                stale: false,
                changedSlot: 359_500_000,
                account: {
                  lamports: 3_000_000_000,
                  owner: SYSTEM_PROGRAM_ID,
                  executable: false,
                  space: 0,
                  dataBase64: "",
                },
              };
            }
            if (k === WALLET_B && nvmeHasAll) {
              return {
                slot: 360_400_000,
                known: true,
                sure: true,
                stale: false,
                changedSlot: 359_600_000,
                account: null,
              };
            }
            return { slot: 360_400_000, known: false, sure: false, stale: false, changedSlot: null, account: null };
          }),
        };
      }
      return null;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "simulateTransaction") {
        return { context: { slot: 360_400_005 }, value: { err: null, logs: ["Program log: rpc-fallback"] } } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. Cold wallet simulation hydrated from Blood State NVMe -> 0 external RPC!
  const coldSim = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "simulateTransaction",
    params: [unsignedV0, { encoding: "base64", sigVerify: false }],
  });
  assert.equal(coldSim.source, "blood-svm");
  assert.equal(coldSim.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  assert.equal(simCalls, 2);
  assert.equal(seedPayloads.length, 1);
  // Verify binary seed batch sent to Blood SVM has 2 accounts (WALLET_A present=1, WALLET_B present=0)
  const sv = new DataView(seedPayloads[0].buffer, seedPayloads[0].byteOffset, seedPayloads[0].byteLength);
  assert.equal(sv.getUint16(8, true), 2);
  assert.ok("result" in coldSim.response);
  assert.equal((coldSim.response.result as { value: { unitsConsumed: number } }).value.unitsConsumed, 11_111);

  // 2. When NVMe is missing one required account -> skips retry and falls back cleanly to upstream RPC!
  seededToSvm = false;
  nvmeHasAll = false;
  const missSim = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "simulateTransaction",
    params: [unsignedV0, { encoding: "base64", sigVerify: false }],
  });
  assert.equal(missSim.source, "rpc-fallback");
  assert.equal(missSim.rpcCalls, 1);
  assert.equal(rpcLog.length, 1);
  assert.equal(seedPayloads.length, 1);
});

test("Level 3 dual write-through fires identical binary seed batch to BOTH /market/rpc/seed AND /state/seed", async () => {
  const svmSeeds: Uint8Array[] = [];
  const stateSeeds: Uint8Array[] = [];

  const { deps } = createMockDeps({
    async postMarketJson(path, body) {
      if (path === "/market/rpc/seed" && body instanceof Uint8Array) {
        svmSeeds.push(body);
        return { ok: true, seeded: 1, slot: 360_500_000 };
      }
      if (path === "/market/rpc/accounts") {
        const count = (body as string).split("\n").length;
        return {
          slot: 360_499_999,
          accounts: Array.from({ length: count }, () => ({
            known: false,
            sure: false,
            stale: false,
            changedSlot: null,
            account: null,
          })),
        };
      }
      return null;
    },
    async postStateJson(path, body) {
      if (path === "/state/seed" && body instanceof Uint8Array) {
        stateSeeds.push(body);
        return { ok: true, seeded: 1, slot: 360_500_000 };
      }
      if (path === "/state/accounts") {
        const count = (body as string).split("\n").length;
        return {
          slot: 360_499_999,
          accounts: Array.from({ length: count }, () => ({
            known: false,
            sure: false,
            stale: false,
            changedSlot: null,
            account: null,
          })),
        };
      }
      return null;
    },
    async rpcCall<T>(method: string): Promise<T> {
      if (method === "getAccountInfo") {
        return {
          context: { slot: 360_500_001 },
          value: {
            data: [Buffer.from([0xca, 0xfe, 0xba, 0xbe]).toString("base64"), "base64"],
            executable: false,
            lamports: 4_444_000,
            owner: TOKEN_PROGRAM_ID,
            rentEpoch: 0,
            space: 4,
          },
        } as T;
      }
      throw new Error(`Unexpected ${method}`);
    },
  });

  const dispatcher = createBloodRpcDispatcher(deps);
  const res = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getAccountInfo",
    params: [WALLET_A, { encoding: "base64" }],
  });
  assert.equal(res.source, "rpc-fallback");
  assert.equal(res.rpcCalls, 1);
  assert.equal(svmSeeds.length, 1);
  assert.equal(stateSeeds.length, 1);
  assert.deepEqual([...svmSeeds[0]], [...stateSeeds[0]]);
});

test("Level 3 degrades gracefully without errors when /state/* returns null or throws (blood-state restarting)", async () => {
  const { deps, rpcLog } = createMockDeps({
    async readStateJson() {
      throw new Error("503 Service Unavailable");
    },
    async postStateJson() {
      return null;
    },
    async postMarketJson(path) {
      if (path === "/market/rpc/accounts") return null;
      if (path === "/market/rpc/statuses") return null;
      if (path === "/market/rpc/simulate") return null;
      return null;
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      switch (method) {
        case "getBalance":
          return { context: { slot: 360_600_000 }, value: 123_000 } as T;
        case "getAccountInfo":
          return { context: { slot: 360_600_000 }, value: null } as T;
        case "getMultipleAccounts":
          return { context: { slot: 360_600_000 }, value: [null] } as T;
        case "getTokenAccountsByOwner":
          return { context: { slot: 360_600_000 }, value: [] } as T;
        case "getSignatureStatuses":
          return { context: { slot: 360_600_000 }, value: [null] } as T;
        case "getSignaturesForAddress":
          return [] as T;
        case "getBlock":
          return { parentSlot: 360_599_999, blockhash: BLOCKHASH_A, transactions: [] } as T;
        case "getTransaction":
          return { slot: 360_599_999, meta: { err: null, fee: 5_000 } } as T;
        case "simulateTransaction":
          return { context: { slot: 360_600_000 }, value: { err: null, logs: [] } } as T;
        default:
          throw new Error(`Unexpected ${method}`);
      }
    },
  });

  const dispatcher = createBloodRpcDispatcher(deps);
  const env = parseRpcEnvelope([
    { jsonrpc: "2.0", id: 1, method: "getBalance", params: [WALLET_A] },
    { jsonrpc: "2.0", id: 2, method: "getAccountInfo", params: [WALLET_B] },
    { jsonrpc: "2.0", id: 3, method: "getMultipleAccounts", params: [[WALLET_C]] },
    { jsonrpc: "2.0", id: 4, method: "getTokenAccountsByOwner", params: [WALLET_A, { programId: TOKEN_PROGRAM_ID }] },
    { jsonrpc: "2.0", id: 5, method: "getSignatureStatuses", params: [[SIG_A]] },
    { jsonrpc: "2.0", id: 6, method: "getSignaturesForAddress", params: [WALLET_A, { limit: 5 }] },
    { jsonrpc: "2.0", id: 7, method: "getBlock", params: [360_600_000] },
    { jsonrpc: "2.0", id: 8, method: "getTransaction", params: [SIG_A] },
    { jsonrpc: "2.0", id: 9, method: "simulateTransaction", params: [buildUnsignedV0TxBase64()] },
  ]);

  const out = await dispatcher.dispatchEnvelope(env);
  assert.equal(out.source, "rpc-fallback");
  assert.equal(out.rpcCalls, 9);
  assert.equal(rpcLog.length, 9);
  for (const item of out.body as ({ result: unknown } | { error: unknown })[]) {
    assert.ok("result" in item);
  }
});
