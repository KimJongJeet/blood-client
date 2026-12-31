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
import { base58, decodeBase58 } from "../src/lib/base58.ts";
import {
  BLOOD_RPC_METHODS,
  type BloodRpcDeps,
  buildRpcCapabilitySummary,
  createBloodRpcDispatcher,
  encodeSimulateBundle,
  HybridStateCache,
  parseRpcEnvelope,
  parseSvmSimulateBundle,
  RPC_ERR,
  SYSTEM_PROGRAM_ID,
} from "../src/lib/blood-rpc.ts";
import {
  getJitoTipAccounts,
  isValidJitoBundleId,
  JITO_BLOCK_ENGINE_REGIONS,
  JITO_TIP_ACCOUNTS,
  jitoGetBundleStatuses,
  jitoGetInflightBundleStatuses,
  jitoSendBundle,
  jitoSendTransaction,
  parseRelayBundleResponse,
  parseRelayRpcResponse,
  parseRelayTxResponse,
  resetJitoCooldownsForTest,
} from "../src/lib/jito.ts";

const BLOCKHASH_A = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N";
const MEMO_V2 = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

const BUNDLE_ID_A = "a".repeat(64);
const BUNDLE_ID_B = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const BUNDLE_ID_C = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
const BUNDLE_ID_D = "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff";
const BUNDLE_ID_E = "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899";
const BUNDLE_ID_F = "99887766554433221100ffeeddccbbaa99887766554433221100ffeeddccbbaa";

const TEST_REGIONS = [
  "https://region-a.block-engine.jito.wtf",
  "https://region-b.block-engine.jito.wtf",
  "https://region-c.block-engine.jito.wtf",
] as const;

const OFFICIAL_MAINNET_JITO_TIP_ACCOUNTS = [
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
] as const;

function buildSignedLegacyTx(memoText = "blood-jito-legacy"): {
  bytes: Uint8Array;
  base64: string;
  base58: string;
  signature: string;
} {
  const payer = Keypair.generate();
  const tx = new Transaction({
    feePayer: payer.publicKey,
    recentBlockhash: BLOCKHASH_A,
  });
  tx.add(
    new TransactionInstruction({
      programId: MEMO_V2,
      keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: false }],
      data: Buffer.from(memoText, "utf8"),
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

function buildSignedV0Tx(lamports = 1_000): {
  bytes: Uint8Array;
  base64: string;
  base58: string;
  signature: string;
} {
  const payer = Keypair.generate();
  const recipient = Keypair.generate().publicKey;
  const messageV0 = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: BLOCKHASH_A,
    instructions: [
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: recipient,
        lamports,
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

function buildUnsignedV0Tx(): { base64: string; base58: string } {
  const payer = Keypair.generate();
  const messageV0 = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: BLOCKHASH_A,
    instructions: [
      new TransactionInstruction({
        programId: MEMO_V2,
        keys: [],
        data: Buffer.from("unsigned-jito-tx", "utf8"),
      }),
    ],
  }).compileToV0Message();
  const tx = new VersionedTransaction(messageV0);
  const bytes = new Uint8Array(tx.serialize());
  return {
    base64: Buffer.from(bytes).toString("base64"),
    base58: base58(bytes),
  };
}

function createMockDeps(overrides: Partial<BloodRpcDeps> = {}) {
  const rpcLog: { method: string; params: unknown[] }[] = [];
  const cache = overrides.cache ?? new HybridStateCache(100, 10_000);
  let clock = 1_750_000_000_000;

  const deps: BloodRpcDeps = {
    async readNodeLive() {
      return { slot: 360_500_000, passed: 9_820, missed: 4, nodes: 1_120 };
    },
    async fetchNodeBlockhash() {
      return { slot: 360_500_000, blockhash: BLOCKHASH_A, left: 148, valid_until_slot: 360_500_150 };
    },
    async fetchNodeBlockhashValid(hash: string) {
      return { valid: hash === BLOCKHASH_A, slot: 360_500_000, left: hash === BLOCKHASH_A ? 140 : 0 };
    },
    async giveToNode() {
      return true;
    },
    async readMarketJson() {
      return null;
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
    cache,
    advanceClock(ms: number) {
      clock += ms;
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// 1. getTipAccounts & JITO_TIP_ACCOUNTS
// ---------------------------------------------------------------------------

test("JITO_TIP_ACCOUNTS and getJitoTipAccounts expose all 8 unique valid 32-byte mainnet Jito tip pubkeys", () => {
  assert.equal(JITO_TIP_ACCOUNTS.length, 8);
  assert.equal(JITO_BLOCK_ENGINE_REGIONS.length, 5);
  assert.deepEqual([...JITO_TIP_ACCOUNTS], [...OFFICIAL_MAINNET_JITO_TIP_ACCOUNTS]);

  const seen = new Set<string>();
  for (const addr of JITO_TIP_ACCOUNTS) {
    assert.equal(seen.has(addr), false, `Duplicate tip account: ${addr}`);
    seen.add(addr);
    const raw = decodeBase58(addr);
    assert.equal(raw.length, 32, `Tip account must decode to 32 bytes: ${addr}`);
    assert.equal(new PublicKey(addr).toBase58(), addr);
  }
  assert.equal(seen.size, 8);

  // getJitoTipAccounts returns a fresh mutable copy without mutating the frozen constant
  const copy = getJitoTipAccounts();
  assert.deepEqual(copy, [...JITO_TIP_ACCOUNTS]);
  copy.pop();
  assert.equal(JITO_TIP_ACCOUNTS.length, 8);
});

test("dispatcher serves getTipAccounts at 0 RPC from blood-node and rejects non-empty params with -32602", async () => {
  const { deps, rpcLog } = createMockDeps();
  const dispatcher = createBloodRpcDispatcher(deps);

  // No params
  const resNoParams = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "getTipAccounts",
  });
  assert.equal(resNoParams.source, "blood-node");
  assert.equal(resNoParams.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  assert.ok("result" in resNoParams.response);
  assert.deepEqual(resNoParams.response.result, [...OFFICIAL_MAINNET_JITO_TIP_ACCOUNTS]);

  // Empty array params
  const resEmptyArr = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getTipAccounts",
    params: [],
  });
  assert.equal(resEmptyArr.source, "blood-node");
  assert.equal(resEmptyArr.rpcCalls, 0);
  assert.ok("result" in resEmptyArr.response);
  assert.equal((resEmptyArr.response.result as string[]).length, 8);

  // Invalid non-empty array params -> -32602
  const resExtraArr = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "getTipAccounts",
    params: ["unexpected"],
  });
  assert.equal(resExtraArr.source, "blood-node");
  assert.equal(resExtraArr.rpcCalls, 0);
  assert.ok("error" in resExtraArr.response);
  assert.equal(resExtraArr.response.error.code, RPC_ERR.INVALID_PARAMS);

  // Invalid object params -> -32602
  const resObj = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 4,
    method: "getTipAccounts",
    params: { commitment: "confirmed" },
  });
  assert.equal(resObj.source, "blood-node");
  assert.equal(resObj.rpcCalls, 0);
  assert.ok("error" in resObj.response);
  assert.equal(resObj.response.error.code, RPC_ERR.INVALID_PARAMS);
  assert.equal(rpcLog.length, 0);
});

// ---------------------------------------------------------------------------
// 2. jitoSendBundle Multi-Region Engine (web/src/lib/jito.ts)
// ---------------------------------------------------------------------------

test("jitoSendBundle round-robins across configured regions on consecutive calls", async () => {
  resetJitoCooldownsForTest();
  const tx = buildSignedLegacyTx("rr");
  const calledUrls: string[] = [];

  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    calledUrls.push(url);
    return jsonResponse({ jsonrpc: "2.0", id: 1, result: BUNDLE_ID_A });
  }) as typeof fetch;

  const r1 = await jitoSendBundle([tx.base58], "base58", {
    regions: TEST_REGIONS,
    fetchImpl: mockFetch,
  });
  const r2 = await jitoSendBundle([tx.base58], "base58", {
    regions: TEST_REGIONS,
    fetchImpl: mockFetch,
  });
  const r3 = await jitoSendBundle([tx.base58], "base58", {
    regions: TEST_REGIONS,
    fetchImpl: mockFetch,
  });
  const r4 = await jitoSendBundle([tx.base58], "base58", {
    regions: TEST_REGIONS,
    fetchImpl: mockFetch,
  });

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(r4.ok, true);
  if (r1.ok && r2.ok && r3.ok && r4.ok) {
    assert.equal(r1.region, TEST_REGIONS[0]);
    assert.equal(r2.region, TEST_REGIONS[1]);
    assert.equal(r3.region, TEST_REGIONS[2]);
    assert.equal(r4.region, TEST_REGIONS[0]);
  }
  assert.deepEqual(calledUrls, [
    `${TEST_REGIONS[0]}/api/v1/bundles`,
    `${TEST_REGIONS[1]}/api/v1/bundles`,
    `${TEST_REGIONS[2]}/api/v1/bundles`,
    `${TEST_REGIONS[0]}/api/v1/bundles`,
  ]);
});

test("jitoSendBundle fails over on HTTP 429 and skips the throttled region on cooldown", async () => {
  resetJitoCooldownsForTest();
  const tx = buildSignedLegacyTx("429-failover");
  const calledOrigins: string[] = [];

  const mockFetch = (async (input: string | URL | Request) => {
    const url = String(input);
    const origin = new URL(url).origin;
    calledOrigins.push(origin);
    if (origin === TEST_REGIONS[0]) {
      return jsonResponse(
        { jsonrpc: "2.0", id: 1, error: { code: -32097, message: "Too many requests" } },
        429,
      );
    }
    return jsonResponse({ jsonrpc: "2.0", id: 1, result: BUNDLE_ID_A });
  }) as typeof fetch;

  // Call 1: cursor starts at region-a -> 429 -> fails over to region-b
  const first = await jitoSendBundle([tx.base58], "base58", {
    regions: TEST_REGIONS,
    fetchImpl: mockFetch,
  });
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.equal(first.bundleId, BUNDLE_ID_A);
    assert.equal(first.region, TEST_REGIONS[1]);
  }
  assert.deepEqual(calledOrigins, [TEST_REGIONS[0], TEST_REGIONS[1]]);

  // Advance cursor back around to index 0 across 3 more calls: region-a must remain skipped!
  calledOrigins.length = 0;
  for (let i = 0; i < 3; i++) {
    const next = await jitoSendBundle([tx.base58], "base58", {
      regions: TEST_REGIONS,
      fetchImpl: mockFetch,
    });
    assert.equal(next.ok, true);
  }
  assert.equal(calledOrigins.includes(TEST_REGIONS[0]), false);
  assert.deepEqual(calledOrigins, [TEST_REGIONS[1], TEST_REGIONS[2], TEST_REGIONS[1]]);
});

test("jitoSendBundle fails over on HTTP 503 and puts failing region on cooldown", async () => {
  resetJitoCooldownsForTest();
  const tx = buildSignedV0Tx();
  const calledOrigins: string[] = [];

  const mockFetch = (async (input: string | URL | Request) => {
    const origin = new URL(String(input)).origin;
    calledOrigins.push(origin);
    if (origin === TEST_REGIONS[0]) {
      return new Response("<html><body>503 Service Temporarily Unavailable</body></html>", {
        status: 503,
        headers: { "content-type": "text/html" },
      });
    }
    return jsonResponse({ jsonrpc: "2.0", id: 1, result: BUNDLE_ID_B });
  }) as typeof fetch;

  const res = await jitoSendBundle([tx.base64], "base64", {
    regions: TEST_REGIONS,
    fetchImpl: mockFetch,
  });
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.equal(res.bundleId, BUNDLE_ID_B);
    assert.equal(res.region, TEST_REGIONS[1]);
  }
  assert.deepEqual(calledOrigins, [TEST_REGIONS[0], TEST_REGIONS[1]]);

  // Subsequent calls across full ring skip region-a while cooled down
  calledOrigins.length = 0;
  for (let i = 0; i < 3; i++) {
    const next = await jitoSendBundle([tx.base64], "base64", {
      regions: TEST_REGIONS,
      fetchImpl: mockFetch,
    });
    assert.equal(next.ok, true);
  }
  assert.equal(calledOrigins.includes(TEST_REGIONS[0]), false);
});

test("jitoSendBundle fails over on Jito -32097 JSON-RPC rate-limit error and skips throttled region on next call", async () => {
  resetJitoCooldownsForTest();
  const tx = buildSignedLegacyTx("rpc-32097");
  const calledOrigins: string[] = [];

  const mockFetch = (async (input: string | URL | Request) => {
    const origin = new URL(String(input)).origin;
    calledOrigins.push(origin);
    if (origin === TEST_REGIONS[0]) {
      return jsonResponse({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32097, message: "Network congested. Globally rate limited." },
      });
    }
    return jsonResponse({ jsonrpc: "2.0", id: 1, result: BUNDLE_ID_C });
  }) as typeof fetch;

  // Call 1: region-a returns HTTP 200 with JSON-RPC -32097 -> fails over to region-b
  const first = await jitoSendBundle([tx.base58], "base58", {
    regions: [TEST_REGIONS[0], TEST_REGIONS[1]],
    fetchImpl: mockFetch,
  });
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.equal(first.bundleId, BUNDLE_ID_C);
    assert.equal(first.region, TEST_REGIONS[1]);
  }
  assert.deepEqual(calledOrigins, [TEST_REGIONS[0], TEST_REGIONS[1]]);

  // Call 2 (cursor index 1 -> region-b) and Call 3 (cursor index 0 -> region-a skipped -> region-b)
  calledOrigins.length = 0;
  const second = await jitoSendBundle([tx.base58], "base58", {
    regions: [TEST_REGIONS[0], TEST_REGIONS[1]],
    fetchImpl: mockFetch,
  });
  const third = await jitoSendBundle([tx.base58], "base58", {
    regions: [TEST_REGIONS[0], TEST_REGIONS[1]],
    fetchImpl: mockFetch,
  });
  assert.equal(second.ok, true);
  assert.equal(third.ok, true);
  assert.deepEqual(calledOrigins, [TEST_REGIONS[1], TEST_REGIONS[1]]);
});

test("jitoSendBundle returns immediately without retrying on Jito application error (-32602)", async () => {
  resetJitoCooldownsForTest();
  const tx = buildSignedLegacyTx("bad-tx");
  let fetchCount = 0;

  const mockFetch = (async () => {
    fetchCount++;
    return jsonResponse({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32602, message: "Bundle contains invalid transaction at index 0" },
    });
  }) as typeof fetch;

  const res = await jitoSendBundle([tx.base58], "base58", {
    regions: TEST_REGIONS,
    fetchImpl: mockFetch,
  });

  assert.equal(fetchCount, 1, "Application error (-32602) must NOT retry other regions");
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, -32602);
    assert.match(res.message, /invalid transaction/i);
  }
});

test("jitoSendBundle injects x-jito-auth header when uuid is supplied and never leaks UUID or endpoint URL in errors", async () => {
  resetJitoCooldownsForTest();
  const tx = buildSignedLegacyTx("auth-test");
  const syntheticUuid = "11111111-2222-3333-4444-555555555555";
  const observedHeaders: Record<string, string>[] = [];

  // 1. Header present when uuid supplied, omitted when not supplied
  const okFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    observedHeaders.push({ ...((init?.headers as Record<string, string>) ?? {}) });
    return jsonResponse({ jsonrpc: "2.0", id: 1, result: BUNDLE_ID_A });
  }) as typeof fetch;

  const withUuid = await jitoSendBundle([tx.base58], "base58", {
    uuid: syntheticUuid,
    regions: [TEST_REGIONS[0]],
    fetchImpl: okFetch,
  });
  assert.equal(withUuid.ok, true);
  assert.equal(observedHeaders[0]["x-jito-auth"], syntheticUuid);

  const withoutUuid = await jitoSendBundle([tx.base58], "base58", {
    regions: [TEST_REGIONS[0]],
    fetchImpl: okFetch,
  });
  assert.equal(withoutUuid.ok, true);
  assert.equal("x-jito-auth" in observedHeaders[1], false);

  // 2. Application error containing UUID + full Jito URL must be redacted
  const leakingRpcErrFetch = (async () => {
    return jsonResponse({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: -32602,
        message: `Rejected at ${TEST_REGIONS[0]}/api/v1/bundles for x-jito-auth=${syntheticUuid} (${syntheticUuid})`,
      },
    });
  }) as typeof fetch;

  const rpcErrRes = await jitoSendBundle([tx.base58], "base58", {
    uuid: syntheticUuid,
    regions: [TEST_REGIONS[0]],
    fetchImpl: leakingRpcErrFetch,
  });
  assert.equal(rpcErrRes.ok, false);
  if (!rpcErrRes.ok) {
    assert.equal(rpcErrRes.message.includes(syntheticUuid), false);
    assert.equal(rpcErrRes.message.includes(TEST_REGIONS[0]), false);
    assert.equal(rpcErrRes.message.includes("block-engine.jito.wtf"), false);
  }

  // 3. Thrown network error containing UUID + endpoint URL must be redacted
  resetJitoCooldownsForTest();
  const leakingNetworkFetch = (async () => {
    throw new Error(
      `connect ECONNREFUSED ${TEST_REGIONS[1]}/api/v1/bundles?uuid=${syntheticUuid}`,
    );
  }) as typeof fetch;

  const netErrRes = await jitoSendBundle([tx.base58], "base58", {
    uuid: syntheticUuid,
    regions: [TEST_REGIONS[1]],
    fetchImpl: leakingNetworkFetch,
  });
  assert.equal(netErrRes.ok, false);
  if (!netErrRes.ok) {
    assert.equal(netErrRes.message.includes(syntheticUuid), false);
    assert.equal(netErrRes.message.includes(TEST_REGIONS[1]), false);
    assert.equal(netErrRes.message.includes("block-engine.jito.wtf"), false);
  }
});

test("jitoSendBundle sends [encodedTxs] for base58 and [encodedTxs, { encoding: 'base64' }] for base64", async () => {
  resetJitoCooldownsForTest();
  const tx1 = buildSignedLegacyTx("enc-1");
  const tx2 = buildSignedV0Tx();
  const payloads: { method: string; params: unknown[] }[] = [];

  const mockFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    payloads.push({ method: body.method, params: body.params });
    return jsonResponse({ jsonrpc: "2.0", id: 1, result: BUNDLE_ID_A });
  }) as typeof fetch;

  const b58Res = await jitoSendBundle([tx1.base58, tx2.base58], "base58", {
    regions: [TEST_REGIONS[0]],
    fetchImpl: mockFetch,
  });
  assert.equal(b58Res.ok, true);

  const b64Res = await jitoSendBundle([tx1.base64, tx2.base64], "base64", {
    regions: [TEST_REGIONS[0]],
    fetchImpl: mockFetch,
  });
  assert.equal(b64Res.ok, true);

  assert.equal(payloads.length, 2);
  assert.equal(payloads[0].method, "sendBundle");
  assert.deepEqual(payloads[0].params, [[tx1.base58, tx2.base58]]);
  assert.equal(payloads[1].method, "sendBundle");
  assert.deepEqual(payloads[1].params, [[tx1.base64, tx2.base64], { encoding: "base64" }]);
});

test("jitoSendTransaction, jitoGetBundleStatuses, jitoGetInflightBundleStatuses, and isValidJitoBundleId format paths and params accurately", async () => {
  resetJitoCooldownsForTest();
  const tx = buildSignedV0Tx();
  const calls: { path: string; method: string; params: unknown[] }[] = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(input));
    const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    calls.push({ path: `${parsed.pathname}${parsed.search}`, method: body.method, params: body.params });
    if (body.method === "sendTransaction") {
      return jsonResponse({ jsonrpc: "2.0", id: 1, result: tx.signature });
    }
    return jsonResponse({ jsonrpc: "2.0", id: 1, result: { context: { slot: 360_500_000 }, value: [] } });
  }) as typeof fetch;

  const txDefault = await jitoSendTransaction(tx.base64, "base64", {
    regions: [TEST_REGIONS[0]],
    fetchImpl: mockFetch,
  });
  assert.equal(txDefault.ok, true);

  const txBundleOnly = await jitoSendTransaction(tx.base58, "base58", {
    regions: [TEST_REGIONS[0]],
    fetchImpl: mockFetch,
    bundleOnly: true,
  });
  assert.equal(txBundleOnly.ok, true);

  const statuses = await jitoGetBundleStatuses([BUNDLE_ID_A], {
    regions: [TEST_REGIONS[0]],
    fetchImpl: mockFetch,
  });
  assert.equal(statuses.ok, true);

  const inflight = await jitoGetInflightBundleStatuses([BUNDLE_ID_A, BUNDLE_ID_B], {
    regions: [TEST_REGIONS[0]],
    fetchImpl: mockFetch,
  });
  assert.equal(inflight.ok, true);

  assert.deepEqual(calls, [
    { path: "/api/v1/transactions", method: "sendTransaction", params: [tx.base64, { encoding: "base64" }] },
    {
      path: "/api/v1/transactions?bundleOnly=true",
      method: "sendTransaction",
      params: [tx.base58, { encoding: "base58" }],
    },
    { path: "/api/v1/getBundleStatuses", method: "getBundleStatuses", params: [[BUNDLE_ID_A]] },
    {
      path: "/api/v1/getInflightBundleStatuses",
      method: "getInflightBundleStatuses",
      params: [[BUNDLE_ID_A, BUNDLE_ID_B]],
    },
  ]);

  assert.equal(isValidJitoBundleId(BUNDLE_ID_A), true);
  assert.equal(isValidJitoBundleId(BUNDLE_ID_A.toUpperCase()), true);
  assert.equal(isValidJitoBundleId("a".repeat(63)), false);
  assert.equal(isValidJitoBundleId("a".repeat(65)), false);
  assert.equal(isValidJitoBundleId("g".repeat(64)), false);
  assert.equal(isValidJitoBundleId(null), false);
});

// ---------------------------------------------------------------------------
// 3. sendBundle Dispatcher Validation & Routing
// ---------------------------------------------------------------------------

test("sendBundle rejects empty array, >5 txs, non-string entries, malformed bytes, unsigned txs, and unsupported encodings with -32602 without calling jitoSendBundle", async () => {
  const validTxs = Array.from({ length: 6 }, (_, i) => buildSignedLegacyTx(`valid-${i}`));
  const unsigned = buildUnsignedV0Tx();
  let jitoCalls = 0;

  const { deps, rpcLog } = createMockDeps({
    async jitoSendBundle() {
      jitoCalls++;
      return { ok: true, bundleId: BUNDLE_ID_A, region: TEST_REGIONS[0] };
    },
  });
  const dispatcher = createBloodRpcDispatcher(deps);

  const invalidCases: { label: string; params: unknown[] }[] = [
    { label: "empty array", params: [[]] },
    { label: ">5 transactions", params: [validTxs.map((t) => t.base58)] },
    { label: "non-array params[0]", params: [validTxs[0].base58] },
    { label: "non-string numeric entry", params: [[12345]] },
    { label: "non-string null entry", params: [[validTxs[0].base58, null]] },
    { label: "empty string entry", params: [[""]] },
    { label: "malformed base58 bytes", params: [["not-valid-base58-0OIl"]] },
    { label: "malformed base64 bytes", params: [["@@@not-base64@@@"], { encoding: "base64" }] },
    { label: "garbage decodable bytes (base64)", params: [[Buffer.from("hello world").toString("base64")], { encoding: "base64" }] },
    { label: "unsigned v0 tx (base58 default)", params: [[unsigned.base58]] },
    { label: "unsigned v0 tx (base64)", params: [[unsigned.base64], { encoding: "base64" }] },
    { label: "unsupported encoding hex", params: [[validTxs[0].base64], { encoding: "hex" }] },
    { label: "non-object config param", params: [[validTxs[0].base58], "base58"] },
    { label: "base64 tx sent under default base58 encoding", params: [[validTxs[0].base64]] },
  ];

  for (let i = 0; i < invalidCases.length; i++) {
    const tc = invalidCases[i];
    const outcome = await dispatcher.dispatchSingle({
      jsonrpc: "2.0",
      id: i + 1,
      method: "sendBundle",
      params: tc.params,
    });
    assert.equal(outcome.rpcCalls, 0, `${tc.label}: rpcCalls must be 0`);
    assert.ok("error" in outcome.response, `${tc.label}: expected JSON-RPC error`);
    assert.equal(
      outcome.response.error.code,
      RPC_ERR.INVALID_PARAMS,
      `${tc.label}: expected -32602`,
    );
  }

  assert.equal(jitoCalls, 0, "jitoSendBundle must never be called on invalid bundles");
  assert.equal(rpcLog.length, 0, "upstream RPC must never be called for sendBundle");
});

test("sendBundle accepts 1-5 valid signed Solana transactions in base58 (default) and base64 at 0 RPC", async () => {
  const tx1 = buildSignedLegacyTx("b-1");
  const tx2 = buildSignedV0Tx(2_000);
  const tx3 = buildSignedLegacyTx("b-3");
  const tx4 = buildSignedV0Tx(4_000);
  const tx5 = buildSignedLegacyTx("b-5");
  const seenCalls: { encodedTxs: readonly string[]; encoding: string }[] = [];

  const { deps, rpcLog } = createMockDeps({
    async jitoSendBundle(encodedTxs, encoding) {
      seenCalls.push({ encodedTxs: [...encodedTxs], encoding });
      const bundleIds = [BUNDLE_ID_A, BUNDLE_ID_C, BUNDLE_ID_B];
      return {
        ok: true,
        bundleId: bundleIds[seenCalls.length - 1] ?? BUNDLE_ID_B,
        region: TEST_REGIONS[0],
      };
    },
  });
  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. Single tx in default base58 encoding
  const singleB58 = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "sendBundle",
    params: [[tx1.base58]],
  });
  assert.equal(singleB58.source, "blood-jito");
  assert.equal(singleB58.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  assert.ok("result" in singleB58.response);
  assert.equal(singleB58.response.result, BUNDLE_ID_A);

  // 2. Explicit base58 encoding with 2 txs
  const twoB58 = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "sendBundle",
    params: [[tx1.base58, tx2.base58], { encoding: "base58" }],
  });
  assert.equal(twoB58.source, "blood-jito");
  assert.equal(twoB58.rpcCalls, 0);
  assert.ok("result" in twoB58.response);

  // 3. Five mixed legacy + v0 txs in base64 encoding
  const fiveB64 = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "sendBundle",
    params: [[tx1.base64, tx2.base64, tx3.base64, tx4.base64, tx5.base64], { encoding: "base64" }],
  });
  assert.equal(fiveB64.source, "blood-jito");
  assert.equal(fiveB64.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  assert.ok("result" in fiveB64.response);
  assert.equal(fiveB64.response.result, BUNDLE_ID_B);

  assert.equal(seenCalls.length, 3);
  assert.deepEqual(seenCalls[0], { encodedTxs: [tx1.base58], encoding: "base58" });
  assert.deepEqual(seenCalls[1], { encodedTxs: [tx1.base58, tx2.base58], encoding: "base58" });
  assert.deepEqual(seenCalls[2], {
    encodedTxs: [tx1.base64, tx2.base64, tx3.base64, tx4.base64, tx5.base64],
    encoding: "base64",
  });
});

// ---------------------------------------------------------------------------
// 4. getBundleStatuses & getInflightBundleStatuses + Blood State NVMe Cross-Verification
// ---------------------------------------------------------------------------

test("getBundleStatuses and getInflightBundleStatuses reject invalid bundle IDs with -32602 and forward valid IDs at 0 RPC", async () => {
  const statusCalls: string[][] = [];
  const inflightCalls: string[][] = [];

  const { deps, rpcLog } = createMockDeps({
    async jitoGetBundleStatuses(bundleIds) {
      statusCalls.push([...bundleIds]);
      return {
        ok: true,
        region: TEST_REGIONS[0],
        result: {
          context: { slot: 360_500_050 },
          value: [
            {
              bundle_id: bundleIds[0],
              transactions: [],
              slot: 360_500_049,
              confirmation_status: "confirmed",
              err: { Ok: null },
            },
          ],
        },
      };
    },
    async jitoGetInflightBundleStatuses(bundleIds) {
      inflightCalls.push([...bundleIds]);
      return {
        ok: true,
        region: TEST_REGIONS[1],
        result: {
          context: { slot: 360_500_051 },
          value: bundleIds.map((bundle_id) => ({
            bundle_id,
            status: "Pending",
            landed_slot: null,
          })),
        },
      };
    },
  });
  const dispatcher = createBloodRpcDispatcher(deps);

  const invalidParamsList: unknown[][] = [
    [[]],
    [[BUNDLE_ID_A, BUNDLE_ID_B, BUNDLE_ID_C, BUNDLE_ID_D, BUNDLE_ID_E, BUNDLE_ID_F]],
    [["not-a-64-hex-bundle-id"]],
    [["a".repeat(63)]],
    [["a".repeat(65)]],
    [["z".repeat(64)]],
    [[12345]],
    [BUNDLE_ID_A],
  ];

  for (const method of ["getBundleStatuses", "getInflightBundleStatuses"] as const) {
    for (let i = 0; i < invalidParamsList.length; i++) {
      const outcome = await dispatcher.dispatchSingle({
        jsonrpc: "2.0",
        id: `${method}-invalid-${i}`,
        method,
        params: invalidParamsList[i],
      });
      assert.equal(outcome.rpcCalls, 0);
      assert.ok("error" in outcome.response);
      assert.equal(outcome.response.error.code, RPC_ERR.INVALID_PARAMS);
    }
  }

  assert.equal(statusCalls.length, 0);
  assert.equal(inflightCalls.length, 0);

  // Valid getBundleStatuses (up to 5 IDs, including uppercase hex)
  const validStatus = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 100,
    method: "getBundleStatuses",
    params: [[BUNDLE_ID_A.toUpperCase(), BUNDLE_ID_B]],
  });
  assert.equal(validStatus.source, "blood-jito");
  assert.equal(validStatus.rpcCalls, 0);
  assert.ok("result" in validStatus.response);
  assert.deepEqual(statusCalls, [[BUNDLE_ID_A.toUpperCase(), BUNDLE_ID_B]]);

  // Valid getInflightBundleStatuses
  const validInflight = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 101,
    method: "getInflightBundleStatuses",
    params: [[BUNDLE_ID_A, BUNDLE_ID_B, BUNDLE_ID_C, BUNDLE_ID_D, BUNDLE_ID_E]],
  });
  assert.equal(validInflight.source, "blood-jito");
  assert.equal(validInflight.rpcCalls, 0);
  assert.ok("result" in validInflight.response);
  assert.equal(
    (validInflight.response.result as { value: unknown[] }).value.length,
    5,
  );
  assert.deepEqual(inflightCalls, [
    [BUNDLE_ID_A, BUNDLE_ID_B, BUNDLE_ID_C, BUNDLE_ID_D, BUNDLE_ID_E],
  ]);
  assert.equal(rpcLog.length, 0);
});

test("getBundleStatuses names a bundle that Jito has forgotten only once the result of every one in it is known", async () => {
  const tx1 = buildSignedLegacyTx("nvme-bundle-1");
  const tx2 = buildSignedV0Tx(5_000);
  const passed = (slot: number) => ({ slot, confirmations: null, err: null, status: { Ok: null }, confirmationStatus: "finalized" });
  const written = new Map<string, unknown>();
  const { deps } = createMockDeps({
    async jitoSendBundle() {
      return { ok: true, bundleId: BUNDLE_ID_A, region: TEST_REGIONS[0] };
    },
    async jitoGetBundleStatuses() {
      return { ok: true, region: TEST_REGIONS[0], result: { context: { slot: 360_500_005 }, value: [] } };
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      assert.equal(method, "getSignatureStatuses");
      return { context: { slot: 360_500_020 }, value: (params[0] as string[]).map((sig) => written.get(sig) ?? null) } as T;
    },
  });
  const dispatcher = createBloodRpcDispatcher(deps);
  const sent = await dispatcher.dispatchSingle({ jsonrpc: "2.0", id: 1, method: "sendBundle", params: [[tx1.base64, tx2.base64], { encoding: "base64" }] });
  assert.equal("result" in sent.response && sent.response.result, BUNDLE_ID_A);
  const statuses = async () => {
    const { response, source } = await dispatcher.dispatchSingle({ jsonrpc: "2.0", id: 2, method: "getBundleStatuses", params: [[BUNDLE_ID_A]] });
    return { source, result: "result" in response && response.result };
  };
  const nothing = { source: "blood-jito", result: { context: { slot: 360_500_005 }, value: [] } };
  const bundle = { bundle_id: BUNDLE_ID_A, transactions: [tx1.signature, tx2.signature], slot: 360_500_016, confirmation_status: "confirmed" };

  // Of none, then of one of the two there is a result.
  assert.deepEqual(await statuses(), nothing);
  written.set(tx1.signature, { ...passed(360_500_016), confirmations: 0, confirmationStatus: "processed" });
  assert.deepEqual(await statuses(), nothing);
  // The other one is in a block as well, but nobody can say how it ended.
  written.set(tx2.signature, null);
  assert.deepEqual(await statuses(), nothing);

  // The whole bundle is only as far as the last one of them.
  written.set(tx2.signature, passed(360_500_016));
  const landed = (more: object) => ({ source: "rpc-fallback", result: { context: { slot: 360_500_020 }, value: [{ ...bundle, err: { Ok: null }, ...more }] } });
  assert.deepEqual(await statuses(), landed({ confirmation_status: "processed" }));
  written.set(tx1.signature, passed(360_500_016));
  assert.deepEqual(await statuses(), landed({}));
  const err = { InstructionError: [1, { Custom: 6_001 }] };
  written.set(tx2.signature, { ...passed(360_500_016), err, status: { Err: err } });
  assert.deepEqual(await statuses(), { source: "rpc-fallback", result: { context: { slot: 360_500_020 }, value: [{ ...bundle, err: { Err: err } }] } });
});

// ---------------------------------------------------------------------------
// 5. sendTransaction with { jito: true } & { bundleOnly: true }
// ---------------------------------------------------------------------------

test("sendTransaction with { bundleOnly: true } routes ONLY to jitoSendTransaction(..., true) and NEVER falls back to QUIC or public RPC", async () => {
  const txOk = buildSignedV0Tx(10_000);
  const txFail = buildSignedLegacyTx("bundle-only-fail");
  let quicCalls = 0;
  let acceptJito = true;
  const jitoTxCalls: { encodedTx: string; encoding: string; bundleOnly?: boolean }[] = [];

  const { deps, rpcLog } = createMockDeps({
    async giveToNode() {
      quicCalls++;
      return true;
    },
    async jitoSendTransaction(encodedTx, encoding, bundleOnly) {
      jitoTxCalls.push({ encodedTx, encoding, bundleOnly });
      if (!acceptJito) {
        return { ok: false, code: -32097, message: "Jito Block Engine rate limit exceeded" };
      }
      return { ok: true, signature: txOk.signature, region: TEST_REGIONS[0] };
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      return txFail.signature as T;
    },
  });
  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. Success path: base58 + bundleOnly: true -> routes only to Jito
  const okRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "sendTransaction",
    params: [txOk.base58, { encoding: "base58", bundleOnly: true }],
  });
  assert.equal(okRes.source, "blood-jito");
  assert.equal(okRes.rpcCalls, 0);
  assert.equal(quicCalls, 0, "bundleOnly must NEVER leak tx to QUIC");
  assert.equal(rpcLog.length, 0, "bundleOnly must NEVER leak tx to public RPC");
  assert.ok("result" in okRes.response);
  assert.equal(okRes.response.result, txOk.signature);
  assert.deepEqual(jitoTxCalls[0], {
    encodedTx: txOk.base58,
    encoding: "base58",
    bundleOnly: true,
  });

  // 2. Failure path: Jito rejects -> STILL never calls QUIC or public RPC (0 RPC)
  acceptJito = false;
  const failRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "sendTransaction",
    params: [txFail.base64, { encoding: "base64", bundleOnly: true }],
  });
  assert.equal(failRes.source, "blood-jito");
  assert.equal(failRes.rpcCalls, 0);
  assert.equal(quicCalls, 0, "bundleOnly failure must NEVER fall back to QUIC");
  assert.equal(rpcLog.length, 0, "bundleOnly failure must NEVER fall back to public RPC");
  assert.ok("error" in failRes.response);
  assert.equal(failRes.response.error.code, -32097);
  assert.deepEqual(jitoTxCalls[1], {
    encodedTx: txFail.base64,
    encoding: "base64",
    bundleOnly: true,
  });
});

test("sendTransaction with { jito: true } fans out to Blood QUIC + Jito in parallel and strips jito/bundleOnly before fallback", async () => {
  const tx1 = buildSignedLegacyTx("fanout-jito-wins");
  const tx2 = buildSignedV0Tx(2_500);
  const tx3 = buildSignedLegacyTx("fanout-fallback");

  let quicCalls = 0;
  let jitoCalls = 0;
  let quicBehavior: () => Promise<boolean> = async () => false;
  let jitoBehavior: () => Promise<
    { ok: true; signature: string; region: string } | { ok: false; code: number; message: string }
  > = async () => ({ ok: false, code: -32000, message: "Jito unavailable" });

  const { deps, rpcLog } = createMockDeps({
    async giveToNode() {
      quicCalls++;
      return quicBehavior();
    },
    async jitoSendTransaction(_encodedTx, _encoding, bundleOnly) {
      jitoCalls++;
      assert.equal(bundleOnly, false, "dual-rail jito:true must pass bundleOnly=false");
      return jitoBehavior();
    },
    async rpcCall<T>(method: string, ...params: unknown[]): Promise<T> {
      rpcLog.push({ method, params });
      if (method === "sendTransaction") return tx3.signature as T;
      throw new Error(`Unexpected ${method}`);
    },
  });
  const dispatcher = createBloodRpcDispatcher(deps);

  // 1. Parallel fan-out: QUIC declines, Jito accepts -> succeeds at 0 RPC from blood-jito
  quicBehavior = async () => false;
  jitoBehavior = async () => ({ ok: true, signature: tx1.signature, region: TEST_REGIONS[0] });
  const jitoWins = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "sendTransaction",
    params: [tx1.base64, { encoding: "base64", jito: true }],
  });
  assert.equal(quicCalls, 1, "giveToNode must be called in parallel");
  assert.equal(jitoCalls, 1, "jitoSendTransaction must be called in parallel");
  assert.equal(jitoWins.source, "blood-jito");
  assert.equal(jitoWins.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  assert.equal("result" in jitoWins.response && jitoWins.response.result, tx1.signature);

  // 2. Parallel fan-out: Jito fails, QUIC accepts -> succeeds at 0 RPC from blood-quic
  quicBehavior = async () => true;
  jitoBehavior = async () => ({ ok: false, code: -32097, message: "Rate limited" });
  const quicWins = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "sendTransaction",
    params: [tx2.base58, { encoding: "base58", jito: true }],
  });
  assert.equal(quicCalls, 2);
  assert.equal(jitoCalls, 2);
  assert.equal(quicWins.source, "blood-quic");
  assert.equal(quicWins.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  assert.equal("result" in quicWins.response && quicWins.response.result, tx2.signature);

  // 3. Both QUIC and Jito fail -> falls back to upstream RPC with jito/bundleOnly/bloodOnly stripped
  quicBehavior = async () => false;
  jitoBehavior = async () => ({ ok: false, code: -32000, message: "Jito offline" });
  const fallbackRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "sendTransaction",
    params: [
      tx3.base58,
      {
        encoding: "base58",
        jito: true,
        bundleOnly: false,
        bloodOnly: false,
        skipPreflight: true,
        preflightCommitment: "processed",
        maxRetries: 3,
        minContextSlot: 360_000_000,
      },
    ],
  });
  assert.equal(quicCalls, 3);
  assert.equal(jitoCalls, 3);
  assert.equal(fallbackRes.source, "rpc-fallback");
  assert.equal(fallbackRes.rpcCalls, 1);
  assert.equal(rpcLog.length, 1);
  assert.equal(rpcLog[0].method, "sendTransaction");
  assert.equal(rpcLog[0].params[0], tx3.base64);

  const forwardedCfg = rpcLog[0].params[1] as Record<string, unknown>;
  assert.equal("jito" in forwardedCfg, false, "jito flag must be stripped before RPC fallback");
  assert.equal("bundleOnly" in forwardedCfg, false, "bundleOnly flag must be stripped before RPC fallback");
  assert.equal("bloodOnly" in forwardedCfg, false, "bloodOnly flag must be stripped before RPC fallback");
  assert.deepEqual(forwardedCfg, {
    encoding: "base64",
    skipPreflight: true,
    preflightCommitment: "processed",
    maxRetries: 3,
    minContextSlot: 360_000_000,
  });

  // 4. Both QUIC and Jito fail with bloodOnly: true -> returns SEND_ERROR at 0 RPC without fallback
  const bloodOnlyFail = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 4,
    method: "sendTransaction",
    params: [tx3.base64, { encoding: "base64", jito: true, bloodOnly: true }],
  });
  assert.equal(bloodOnlyFail.rpcCalls, 0);
  assert.equal(rpcLog.length, 1, "bloodOnly: true must suppress RPC fallback");
  assert.ok("error" in bloodOnlyFail.response);
  assert.equal(bloodOnlyFail.response.error.code, RPC_ERR.SEND_ERROR);

  // 5. True parallel race: slower rail stays pending while faster rail resolves immediately
  let releaseSlowQuic!: (value: boolean) => void;
  quicBehavior = () =>
    new Promise<boolean>((resolve) => {
      releaseSlowQuic = resolve;
    });
  jitoBehavior = async () => ({ ok: true, signature: tx1.signature, region: TEST_REGIONS[1] });
  const racedRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 5,
    method: "sendTransaction",
    params: [tx1.base64, { encoding: "base64", jito: true }],
  });
  assert.equal(racedRes.source, "blood-jito");
  assert.equal(racedRes.rpcCalls, 0);
  assert.equal("result" in racedRes.response && racedRes.response.result, tx1.signature);
  releaseSlowQuic(true);
});

test("Jito methods return NOT_CONFIGURED (-32004) at 0 RPC when Jito relay deps are omitted", async () => {
  const tx = buildSignedLegacyTx("no-jito-deps");
  const { deps, rpcLog } = createMockDeps();
  const dispatcher = createBloodRpcDispatcher(deps);

  const sendBundleRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "sendBundle",
    params: [[tx.base58]],
  });
  assert.equal(sendBundleRes.rpcCalls, 0);
  assert.ok("error" in sendBundleRes.response);
  assert.equal(sendBundleRes.response.error.code, RPC_ERR.NOT_CONFIGURED);

  const statusRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getBundleStatuses",
    params: [[BUNDLE_ID_A]],
  });
  assert.equal(statusRes.rpcCalls, 0);
  assert.ok("error" in statusRes.response);
  assert.equal(statusRes.response.error.code, RPC_ERR.NOT_CONFIGURED);

  const inflightRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "getInflightBundleStatuses",
    params: [[BUNDLE_ID_A]],
  });
  assert.equal(inflightRes.rpcCalls, 0);
  assert.ok("error" in inflightRes.response);
  assert.equal(inflightRes.response.error.code, RPC_ERR.NOT_CONFIGURED);

  const bundleOnlyRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 4,
    method: "sendTransaction",
    params: [tx.base64, { encoding: "base64", bundleOnly: true }],
  });
  assert.equal(bundleOnlyRes.rpcCalls, 0);
  assert.ok("error" in bundleOnlyRes.response);
  assert.equal(bundleOnlyRes.response.error.code, RPC_ERR.NOT_CONFIGURED);
  assert.equal(rpcLog.length, 0);
});

// ---------------------------------------------------------------------------
// 6. simulateBundle: Binary Wire Codec, Validation, Execution & 0-RPC NVMe Hydration
// ---------------------------------------------------------------------------

test("encodeSimulateBundle encodes [count: u8] + [len: u32 LE + bytes]... accurately", () => {
  // Empty bundle -> 1 byte count = 0
  const empty = encodeSimulateBundle([]);
  assert.equal(empty.byteLength, 1);
  assert.equal(empty[0], 0);

  // Single synthetic payload
  const sample = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01]);
  const single = encodeSimulateBundle([sample]);
  assert.equal(single.byteLength, 1 + 4 + sample.byteLength);
  assert.equal(single[0], 1);
  const singleView = new DataView(single.buffer, single.byteOffset, single.byteLength);
  assert.equal(singleView.getUint32(1, true), 5);
  assert.deepEqual([...single.subarray(5)], [...sample]);

  // 3 real Solana transactions (legacy + v0 + legacy)
  const tx1 = buildSignedLegacyTx("wire-1");
  const tx2 = buildSignedV0Tx(12_345);
  const tx3 = buildSignedLegacyTx("wire-3");
  const txs = [tx1.bytes, tx2.bytes, tx3.bytes];
  const encoded = encodeSimulateBundle(txs);

  const expectedLen = 1 + txs.reduce((sum, tx) => sum + 4 + tx.byteLength, 0);
  assert.equal(encoded.byteLength, expectedLen);
  assert.equal(encoded[0], 3);

  const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  let offset = 1;
  for (let i = 0; i < txs.length; i++) {
    const recordLen = view.getUint32(offset, true);
    assert.equal(recordLen, txs[i].byteLength, `tx[${i}] length header mismatch`);
    offset += 4;
    const recordBytes = encoded.subarray(offset, offset + recordLen);
    assert.deepEqual([...recordBytes], [...txs[i]], `tx[${i}] raw wire bytes mismatch`);
    offset += recordLen;
  }
  assert.equal(offset, encoded.byteLength);
});

test("simulateBundle rejects 0 txs, >5 txs, and invalid params with -32602 at 0 RPC without calling Blood SVM", async () => {
  const validTxs = Array.from({ length: 6 }, (_, i) => buildSignedLegacyTx(`sim-val-${i}`));
  let svmCalls = 0;

  const { deps, rpcLog } = createMockDeps({
    async postMarketJson() {
      svmCalls++;
      return { slot: 360_500_200, sure: true, totalUnitsConsumed: 0, failedIndex: null, results: [] };
    },
  });
  const dispatcher = createBloodRpcDispatcher(deps);

  const invalidCases: { label: string; params: unknown }[] = [
    { label: "missing params", params: undefined },
    { label: "empty array params", params: [] },
    { label: "0 txs (array format)", params: [[]] },
    { label: "0 txs (object-in-array format)", params: [{ encodedTransactions: [] }] },
    { label: "0 txs (direct object format)", params: { encodedTransactions: [] } },
    { label: ">5 txs (array format)", params: [validTxs.map((t) => t.base64)] },
    {
      label: ">5 txs (object-in-array format)",
      params: [{ encodedTransactions: validTxs.map((t) => t.base64) }],
    },
    { label: "invalid params[0] string", params: [validTxs[0].base64] },
    { label: "object missing encodedTransactions", params: [{ transactions: [validTxs[0].base64] }] },
    { label: "non-object config params[1]", params: [[validTxs[0].base64], "base64"] },
    { label: "unsupported encoding hex", params: [[validTxs[0].base64], { encoding: "hex" }] },
    { label: "non-string tx entry", params: [[12345]] },
    { label: "empty string tx entry", params: [[""]] },
    {
      label: "corrupt tx bytes",
      params: [{ encodedTransactions: [Buffer.from("not-a-solana-tx").toString("base64")] }],
    },
    {
      label: "base64 tx with explicit base58 encoding",
      params: [[validTxs[0].base64], { encoding: "base58" }],
    },
  ];

  for (let i = 0; i < invalidCases.length; i++) {
    const tc = invalidCases[i];
    const outcome = await dispatcher.dispatchSingle({
      jsonrpc: "2.0",
      id: `sim-invalid-${i}`,
      method: "simulateBundle",
      ...(tc.params !== undefined ? { params: tc.params } : {}),
    });
    assert.equal(outcome.rpcCalls, 0, `${tc.label}: rpcCalls must be 0`);
    assert.equal(outcome.source, "blood-svm", `${tc.label}: source should be blood-svm`);
    assert.ok("error" in outcome.response, `${tc.label}: expected JSON-RPC error`);
    assert.equal(
      outcome.response.error.code,
      RPC_ERR.INVALID_PARAMS,
      `${tc.label}: expected -32602`,
    );
  }

  assert.equal(svmCalls, 0, "postMarketJson must never be called on invalid simulateBundle params");
  assert.equal(rpcLog.length, 0, "upstream RPC must never be called on invalid simulateBundle params");

  // Omitted postMarketJson returns NOT_CONFIGURED (-32004) at 0 RPC
  const { deps: unconfiguredDeps } = createMockDeps();
  const unconfiguredDispatcher = createBloodRpcDispatcher(unconfiguredDeps);
  const notCfgRes = await unconfiguredDispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: "sim-not-cfg",
    method: "simulateBundle",
    params: [{ encodedTransactions: [validTxs[0].base64] }],
  });
  assert.equal(notCfgRes.rpcCalls, 0);
  assert.ok("error" in notCfgRes.response);
  assert.equal(notCfgRes.response.error.code, RPC_ERR.NOT_CONFIGURED);
});

test("simulateBundle accepts both { encodedTransactions: [...] } object format and [tx1, tx2] array format at 0 RPC (source: blood-svm)", async () => {
  const tx1 = buildSignedLegacyTx("sim-ok-1");
  const tx2 = buildSignedV0Tx(7_500);
  const observedPosts: { path: string; body: Uint8Array }[] = [];

  const { deps, rpcLog } = createMockDeps({
    async postMarketJson(path, body) {
      assert.ok(body instanceof Uint8Array, "simulate-bundle body must be binary Uint8Array");
      observedPosts.push({ path, body });
      return {
        slot: 360_500_310,
        sure: true,
        totalUnitsConsumed: 18_450,
        failedIndex: null,
        results: [
          {
            err: null,
            logs: ["Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr invoke [1]", "Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr success"],
            unitsConsumed: 6_200,
            loadedAccountsDataSize: 512,
            returnData: null,
            innerInstructions: [],
          },
          {
            err: null,
            logs: ["Program 11111111111111111111111111111111 invoke [1]", "Program 11111111111111111111111111111111 success"],
            unitsConsumed: 12_250,
            loadedAccountsDataSize: 1024,
            returnData: { programId: SYSTEM_PROGRAM_ID, data: ["AQID", "base64"] },
            innerInstructions: [{ index: 0, instructions: [] }],
          },
        ],
        missing: [],
        stale: [],
      };
    },
  });
  const dispatcher = createBloodRpcDispatcher(deps);
  const expectedWire = encodeSimulateBundle([tx1.bytes, tx2.bytes]);

  // 1. Standard Jito object-in-array format: [{ encodedTransactions: [...] }]
  const objInArr = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "simulateBundle",
    params: [{ encodedTransactions: [tx1.base64, tx2.base64] }],
  });
  assert.equal(objInArr.source, "blood-svm");
  assert.equal(objInArr.rpcCalls, 0);
  assert.ok("result" in objInArr.response);
  assert.deepEqual(objInArr.response.result, {
    context: { apiVersion: "blood-svm", slot: 360_500_310 },
    value: {
      summary: "succeeded",
      transactionResults: [
        {
          err: null,
          logs: [
            "Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr invoke [1]",
            "Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr success",
          ],
          unitsConsumed: 6_200,
          returnData: null,
          innerInstructions: null,
        },
        {
          err: null,
          logs: [
            "Program 11111111111111111111111111111111 invoke [1]",
            "Program 11111111111111111111111111111111 success",
          ],
          unitsConsumed: 12_250,
          returnData: { programId: SYSTEM_PROGRAM_ID, data: ["AQID", "base64"] },
          innerInstructions: null,
        },
      ],
      totalUnitsConsumed: 18_450,
    },
  });

  // 2. Direct object params format: { encodedTransactions: [...] }
  const directObj = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "simulateBundle",
    params: { encodedTransactions: [tx1.base64, tx2.base64] },
  });
  assert.equal(directObj.source, "blood-svm");
  assert.equal(directObj.rpcCalls, 0);
  assert.ok("result" in directObj.response);
  assert.equal((directObj.response.result as { value: { summary: unknown } }).value.summary, "succeeded");

  // 3. Array shorthand format: [[tx1, tx2], { encoding: "base58", innerInstructions: true }]
  const arrFmt = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 3,
    method: "simulateBundle",
    params: [[tx1.base58, tx2.base58], { encoding: "base58", innerInstructions: true }],
  });
  assert.equal(arrFmt.source, "blood-svm");
  assert.equal(arrFmt.rpcCalls, 0);
  assert.ok("result" in arrFmt.response);
  const arrVal = (arrFmt.response.result as {
    value: {
      summary: unknown;
      totalUnitsConsumed: number;
      transactionResults: { innerInstructions: unknown }[];
    };
  }).value;
  assert.equal(arrVal.summary, "succeeded");
  assert.equal(arrVal.totalUnitsConsumed, 18_450);
  assert.deepEqual(arrVal.transactionResults[1].innerInstructions, [{ index: 0, instructions: [] }]);

  assert.equal(observedPosts.length, 3);
  assert.equal(observedPosts[0].path, "/market/rpc/simulate-bundle");
  assert.deepEqual([...observedPosts[0].body], [...expectedWire]);
  assert.equal(observedPosts[1].path, "/market/rpc/simulate-bundle");
  assert.deepEqual([...observedPosts[1].body], [...expectedWire]);
  assert.equal(observedPosts[2].path, "/market/rpc/simulate-bundle?inner=1");
  assert.deepEqual([...observedPosts[2].body], [...expectedWire]);
  assert.equal(rpcLog.length, 0);
});

test("simulateBundle formats mid-bundle failure with summary.failed.error.TransactionFailure, exact failedIndex, txSignature, and partial results", async () => {
  const tx1 = buildSignedLegacyTx("fail-step-0-ok");
  const tx2 = buildSignedV0Tx(999_999);
  const tx3 = buildSignedLegacyTx("fail-step-2-skipped");
  const tx2Err = { InstructionError: [0, { Custom: 6001 }] };

  const { deps, rpcLog } = createMockDeps({
    async postMarketJson(path) {
      assert.equal(path, "/market/rpc/simulate-bundle");
      return {
        slot: 360_500_400,
        sure: true,
        total_units_consumed: 21_100,
        failed_index: 1,
        results: [
          {
            err: null,
            logs: ["Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr success"],
            units_consumed: 5_100,
          },
          {
            err: tx2Err,
            logs: ["Program log: SlippageToleranceExceeded", "Program failed: custom program error: 0x1771"],
            units_consumed: 16_000,
          },
        ],
        missing: [],
        stale: [],
      };
    },
  });
  const dispatcher = createBloodRpcDispatcher(deps);

  const outcome = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: "mid-fail",
    method: "simulateBundle",
    params: [{ encodedTransactions: [tx1.base64, tx2.base64, tx3.base64] }],
  });

  assert.equal(outcome.source, "blood-svm");
  assert.equal(outcome.rpcCalls, 0);
  assert.equal(rpcLog.length, 0);
  assert.ok("result" in outcome.response);
  assert.deepEqual(outcome.response.result, {
    context: { apiVersion: "blood-svm", slot: 360_500_400 },
    value: {
      summary: {
        failed: {
          error: {
            TransactionFailure: [1, tx2Err],
          },
          txSignature: tx2.signature,
        },
      },
      transactionResults: [
        {
          err: null,
          logs: ["Program MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr success"],
          unitsConsumed: 5_100,
          returnData: null,
          innerInstructions: null,
        },
        {
          err: tx2Err,
          logs: [
            "Program log: SlippageToleranceExceeded",
            "Program failed: custom program error: 0x1771",
          ],
          unitsConsumed: 16_000,
          returnData: null,
          innerInstructions: null,
        },
      ],
      totalUnitsConsumed: 21_100,
    },
  });

  // Also check parseSvmSimulateBundle infers failedIndex when omitted
  const inferred = parseSvmSimulateBundle({
    slot: 100,
    sure: true,
    results: [
      { err: null, logs: [], unitsConsumed: 1000 },
      { err: { Custom: 42 }, logs: ["boom"], unitsConsumed: 2500 },
    ],
  });
  assert.ok(inferred);
  assert.equal(inferred.failedIndex, 1);
  assert.equal(inferred.totalUnitsConsumed, 3500);
});

test("simulateBundle hydrates cold accounts from Blood State NVMe (POST /state/accounts -> /market/rpc/seed -> retry) at 0 RPC", async () => {
  const tx1 = buildSignedLegacyTx("nvme-cold-1");
  const tx2 = buildSignedV0Tx(3_000);
  const k1 = Keypair.generate().publicKey.toBase58();
  const k2 = Keypair.generate().publicKey.toBase58();

  const callOrder: string[] = [];
  let simAttempts = 0;
  const observedSeedPayloads: Uint8Array[] = [];
  let observedStateBody = "";

  const { deps, rpcLog, cache } = createMockDeps({
    async postMarketJson(path, body) {
      callOrder.push(`market:${path}`);
      if (path === "/market/rpc/simulate-bundle") {
        simAttempts++;
        if (simAttempts === 1) {
          return {
            slot: 360_500_500,
            sure: false,
            totalUnitsConsumed: 0,
            failedIndex: null,
            results: [],
            missing: [k1, k2],
            stale: [],
          };
        }
        return {
          slot: 360_500_502,
          sure: true,
          totalUnitsConsumed: 9_400,
          failedIndex: null,
          results: [
            { err: null, logs: ["tx1 ok"], unitsConsumed: 4_200 },
            { err: null, logs: ["tx2 ok"], unitsConsumed: 5_200 },
          ],
          missing: [],
          stale: [],
        };
      }
      if (path === "/market/rpc/seed") {
        assert.ok(body instanceof Uint8Array, "seed payload must be binary Uint8Array");
        observedSeedPayloads.push(body);
        return { ok: true, seeded: 2 };
      }
      return null;
    },
    async postStateJson(path, body) {
      callOrder.push(`state:${path}`);
      if (path === "/state/accounts" && typeof body === "string") {
        observedStateBody = body;
        return {
          slot: 360_500_501,
          accounts: [
            {
              slot: 360_500_501,
              known: true,
              sure: true,
              stale: false,
              account: {
                lamports: 1_500_000_000,
                owner: SYSTEM_PROGRAM_ID,
                executable: false,
                space: 0,
                dataBase64: "",
              },
            },
            {
              slot: 360_500_501,
              known: true,
              sure: true,
              stale: false,
              account: null,
            },
          ],
        };
      }
      return null;
    },
  });
  const dispatcher = createBloodRpcDispatcher(deps);

  const outcome = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: "nvme-hydrate",
    method: "simulateBundle",
    params: [{ encodedTransactions: [tx1.base64, tx2.base64] }],
  });

  assert.equal(outcome.rpcCalls, 0, "NVMe cold-account hydration must consume 0 upstream RPC calls");
  assert.equal(rpcLog.length, 0, "upstream RPC must never be invoked when NVMe resolves all missing keys");
  assert.equal(outcome.source, "blood-state");
  assert.equal(simAttempts, 2);
  assert.equal(observedStateBody, `${k1}\n${k2}`);
  assert.equal(observedSeedPayloads.length, 1);
  assert.ok(observedSeedPayloads[0].byteLength > 10);
  assert.deepEqual(callOrder, [
    "market:/market/rpc/simulate-bundle",
    "state:/state/accounts",
    "market:/market/rpc/seed",
    "market:/market/rpc/simulate-bundle",
  ]);
  assert.ok("result" in outcome.response);
  assert.deepEqual(outcome.response.result, {
    context: { apiVersion: "blood-svm", slot: 360_500_502 },
    value: {
      summary: "succeeded",
      transactionResults: [
        { err: null, logs: ["tx1 ok"], unitsConsumed: 4_200, returnData: null, innerInstructions: null },
        { err: null, logs: ["tx2 ok"], unitsConsumed: 5_200, returnData: null, innerInstructions: null },
      ],
      totalUnitsConsumed: 9_400,
    },
  });

  // Hydrated accounts should also be warm in the hybrid LRU cache
  assert.equal(cache.getAccount(k1, 1_750_000_000_000)?.value?.lamports, 1_500_000_000);
  assert.deepEqual(cache.getAccount(k2, 1_750_000_000_000), { slot: 360_500_501, value: null });
});

// ---------------------------------------------------------------------------
// 7. Amsterdam 3.62 ms Jito Relay Routing & Transparent Failover
// ---------------------------------------------------------------------------

test("Amsterdam Jito Relay routes bundles, txs, statuses, and inflight queries relay-first and transparently fails over to direct Jito regions when offline", async () => {
  resetJitoCooldownsForTest();
  const tx1 = buildSignedLegacyTx("ams-relay-1");
  const tx2 = buildSignedV0Tx(4_200);
  const relayCalls: { path: string; body: Record<string, unknown> }[] = [];
  const directCalls: string[] = [];

  const mockDirectFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(input));
    const body = JSON.parse(String(init?.body)) as { method: string };
    directCalls.push(`${parsed.origin}${parsed.pathname}:${body.method}`);
    if (body.method === "sendBundle") {
      return jsonResponse({ jsonrpc: "2.0", id: 1, result: BUNDLE_ID_D });
    }
    if (body.method === "sendTransaction") {
      return jsonResponse({ jsonrpc: "2.0", id: 1, result: tx2.signature });
    }
    return jsonResponse({
      jsonrpc: "2.0",
      id: 1,
      result: { context: { slot: 360_500_600 }, value: [] },
    });
  }) as typeof fetch;

  // 1. Relay healthy: returns Amsterdam result directly without touching direct Jito regions
  const healthyRelay = async (path: string, body: string) => {
    relayCalls.push({ path, body: JSON.parse(body) as Record<string, unknown> });
    if (path === "/state/jito/bundles") {
      return { ok: true, bundleId: BUNDLE_ID_A, region: "amsterdam-relay" };
    }
    if (path === "/state/jito/transactions") {
      return { ok: true, signature: tx2.signature, bundleId: BUNDLE_ID_B, region: "amsterdam-relay" };
    }
    if (path === "/state/jito/statuses" || path === "/state/jito/inflight") {
      return {
        ok: true,
        region: "amsterdam-relay",
        result: { context: { slot: 360_500_601 }, value: [{ bundle_id: BUNDLE_ID_A, status: "Landed" }] },
      };
    }
    return null;
  };

  const bRes = await jitoSendBundle([tx1.base64], "base64", {
    relay: healthyRelay,
    regions: TEST_REGIONS,
    fetchImpl: mockDirectFetch,
  });
  assert.deepEqual(bRes, { ok: true, bundleId: BUNDLE_ID_A, region: "amsterdam-relay" });

  const tRes = await jitoSendTransaction(tx2.base64, "base64", {
    relay: healthyRelay,
    bundleOnly: true,
    regions: TEST_REGIONS,
    fetchImpl: mockDirectFetch,
  });
  assert.deepEqual(tRes, {
    ok: true,
    signature: tx2.signature,
    bundleId: BUNDLE_ID_B,
    region: "amsterdam-relay",
  });

  const sRes = await jitoGetBundleStatuses([BUNDLE_ID_A], {
    relay: healthyRelay,
    regions: TEST_REGIONS,
    fetchImpl: mockDirectFetch,
  });
  assert.equal(sRes.ok, true);
  if (sRes.ok) assert.equal(sRes.region, "amsterdam-relay");

  const iRes = await jitoGetInflightBundleStatuses([BUNDLE_ID_A], {
    relay: healthyRelay,
    regions: TEST_REGIONS,
    fetchImpl: mockDirectFetch,
  });
  assert.equal(iRes.ok, true);
  if (iRes.ok) assert.equal(iRes.region, "amsterdam-relay");

  assert.equal(directCalls.length, 0, "Direct Jito regions must not be called when Amsterdam relay succeeds");
  assert.deepEqual(relayCalls, [
    { path: "/state/jito/bundles", body: { transactions: [tx1.base64], encoding: "base64" } },
    {
      path: "/state/jito/transactions",
      body: { transaction: tx2.base64, encoding: "base64", bundleOnly: true },
    },
    { path: "/state/jito/statuses", body: { bundleIds: [BUNDLE_ID_A] } },
    { path: "/state/jito/inflight", body: { bundleIds: [BUNDLE_ID_A] } },
  ]);

  // 2. Relay returns structured Jito application error -> returned directly (no duplicate direct call)
  const appErrRelay = async () => ({
    ok: false,
    code: -32602,
    message: "Bundle simulation rejected at https://amsterdam.mainnet.block-engine.jito.wtf/api/v1/bundles",
  });
  const appErrRes = await jitoSendBundle([tx1.base64], "base64", {
    relay: appErrRelay,
    regions: TEST_REGIONS,
    fetchImpl: mockDirectFetch,
  });
  assert.equal(appErrRes.ok, false);
  if (!appErrRes.ok) {
    assert.equal(appErrRes.code, -32602);
    assert.equal(appErrRes.message.includes("block-engine.jito.wtf"), false);
  }
  assert.equal(directCalls.length, 0);

  // 3. Relay offline (returns null or throws) -> transparently fails over to direct multi-region Jito
  const offlineRelay = async () => null;
  const throwingRelay = async () => {
    throw new Error("ECONNREFUSED 127.0.0.1:4792");
  };

  const bFailover = await jitoSendBundle([tx1.base58], "base58", {
    relay: offlineRelay,
    regions: TEST_REGIONS,
    fetchImpl: mockDirectFetch,
  });
  assert.equal(bFailover.ok, true);
  if (bFailover.ok) {
    assert.equal(bFailover.bundleId, BUNDLE_ID_D);
    assert.equal(bFailover.region, TEST_REGIONS[0]);
  }

  const tFailover = await jitoSendTransaction(tx2.base64, "base64", {
    relay: throwingRelay,
    bundleOnly: true,
    regions: TEST_REGIONS,
    fetchImpl: mockDirectFetch,
  });
  assert.equal(tFailover.ok, true);
  if (tFailover.ok) {
    assert.equal(tFailover.signature, tx2.signature);
    assert.equal(tFailover.region, TEST_REGIONS[1]);
  }

  const sFailover = await jitoGetBundleStatuses([BUNDLE_ID_A], {
    relay: offlineRelay,
    regions: TEST_REGIONS,
    fetchImpl: mockDirectFetch,
  });
  assert.equal(sFailover.ok, true);

  const iFailover = await jitoGetInflightBundleStatuses([BUNDLE_ID_A], {
    relay: throwingRelay,
    regions: TEST_REGIONS,
    fetchImpl: mockDirectFetch,
  });
  assert.equal(iFailover.ok, true);
  assert.equal(directCalls.length, 4);

  // 4. Relay parsers reject malformed responses cleanly and sanitize secret UUIDs
  const secretUuid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  assert.equal(parseRelayBundleResponse(null), null);
  assert.equal(parseRelayBundleResponse({ ok: true, bundleId: "" }), null);
  assert.equal(parseRelayTxResponse({ ok: true, signature: "" }), null);
  assert.equal(parseRelayRpcResponse({ ok: true }), null);
  const redacted = parseRelayBundleResponse(
    { ok: false, code: -32097, message: `Rate limited for uuid=${secretUuid}` },
    secretUuid,
  );
  assert.ok(redacted && !redacted.ok);
  assert.equal(redacted.message.includes(secretUuid), false);
});

test("a no to a transaction counts only if nobody before it may have taken it", async () => {
  const tx = buildSignedLegacyTx("silent-1");
  const no = () => Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "transaction could not be decoded" } }, { status: 400 });
  const tooMany = () => new Response("rate limit exceeded", { status: 429 });
  const brokeOff = () => {
    throw new TypeError("socket hang up");
  };
  /** The code that is left when the regions answer like this one after the other, and the relay after so many milliseconds. */
  const codeOf = async (answers: (() => Response)[], relayTakes?: number) => {
    resetJitoCooldownsForTest();
    const sent = await jitoSendTransaction(tx.base64, "base64", {
      bundleOnly: true,
      timeoutMs: 400,
      regions: TEST_REGIONS.slice(0, answers.length),
      fetchImpl: (async () => answers.shift()!()) as typeof fetch,
      ...(relayTakes !== undefined && { relay: () => new Promise((resolve) => setTimeout(resolve, relayTakes, null)) }),
    });
    return sent.ok ? "sent" : sent.code;
  };
  assert.equal(await codeOf([no]), -32602);
  assert.equal(await codeOf([tooMany, no]), -32602);
  assert.equal(await codeOf([brokeOff, no]), -32000);
  assert.equal(await codeOf([brokeOff, tooMany]), -32000);
  // The relay was not there at all, or it ran out of time.
  assert.equal(await codeOf([no], 0), -32602);
  assert.equal(await codeOf([no], 600), -32000);
  assert.equal(await codeOf([tooMany], 600), -32000);
});

test("sendTransaction with { bundleOnly: true } remembers the relay's bundleId, so that getBundleStatuses finds its result", async () => {
  const tx = buildSignedV0Tx(8_000);
  const { deps } = createMockDeps({
    async jitoSendTransaction(_encodedTx, _encoding, bundleOnly) {
      assert.equal(bundleOnly, true);
      return {
        ok: true,
        signature: tx.signature,
        bundleId: BUNDLE_ID_E,
        region: "amsterdam-relay",
      };
    },
    async jitoGetBundleStatuses() {
      return {
        ok: true,
        region: "amsterdam-relay",
        result: { context: { slot: 360_500_700 }, value: [] },
      };
    },
    async readMarketJson(path) {
      if (path !== `/market/explorer/tx/${tx.signature}`) return null;
      return { tx: { sig: tx.signature, slot: 360_500_708, ok: true, units: 450 } };
    },
    async rpcCall<T>(): Promise<T> {
      return { context: { slot: 360_500_710 }, value: [null] } as T;
    },
  });
  const dispatcher = createBloodRpcDispatcher(deps);

  const sendRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 1,
    method: "sendTransaction",
    params: [tx.base64, { encoding: "base64", bundleOnly: true }],
  });
  assert.equal(sendRes.source, "blood-jito");
  assert.equal(sendRes.rpcCalls, 0);
  assert.equal("result" in sendRes.response && sendRes.response.result, tx.signature);

  const statusRes = await dispatcher.dispatchSingle({
    jsonrpc: "2.0",
    id: 2,
    method: "getBundleStatuses",
    params: [[BUNDLE_ID_E]],
  });
  assert.equal(statusRes.source, "blood-svm");
  assert.ok("result" in statusRes.response);
  assert.deepEqual(statusRes.response.result, {
    context: { slot: 360_500_710 },
    value: [
      {
        bundle_id: BUNDLE_ID_E,
        transactions: [tx.signature],
        slot: 360_500_708,
        // Nobody but our engine has said it yet.
        confirmation_status: "processed",
        err: { Ok: null },
      },
    ],
  });
});

// ---------------------------------------------------------------------------
// 8. buildRpcCapabilitySummary & Batch Integration
// ---------------------------------------------------------------------------

test("buildRpcCapabilitySummary advertises all 30 methods including simulateBundle and Jito bundle suite", () => {
  const summary = buildRpcCapabilitySummary();
  assert.equal(summary.methods.length, 30);
  assert.equal(BLOOD_RPC_METHODS.length, 30);
  for (const method of [
    "sendBundle",
    "simulateBundle",
    "getBundleStatuses",
    "getInflightBundleStatuses",
    "getTipAccounts",
  ] as const) {
    assert.ok(
      summary.methods.includes(method),
      `Capability summary must include ${method}`,
    );
    assert.ok(
      BLOOD_RPC_METHODS.includes(method),
      `BLOOD_RPC_METHODS must include ${method}`,
    );
  }
  assert.equal(summary.methods.length, BLOOD_RPC_METHODS.length);
});

test("JSON-RPC batch envelope combines getTipAccounts and getInflightBundleStatuses cleanly at 0 RPC", async () => {
  const { deps, rpcLog } = createMockDeps({
    async jitoGetInflightBundleStatuses(bundleIds) {
      return {
        ok: true,
        region: TEST_REGIONS[0],
        result: {
          context: { slot: 360_500_100 },
          value: bundleIds.map((bundle_id) => ({
            bundle_id,
            status: "Landed",
            landed_slot: 360_500_099,
          })),
        },
      };
    },
  });
  const dispatcher = createBloodRpcDispatcher(deps);
  const envelope = parseRpcEnvelope([
    { jsonrpc: "2.0", id: "tips", method: "getTipAccounts" },
    { jsonrpc: "2.0", id: "inflight", method: "getInflightBundleStatuses", params: [[BUNDLE_ID_A]] },
  ]);

  const outcome = await dispatcher.dispatchEnvelope(envelope);
  assert.equal(outcome.batch, true);
  assert.equal(outcome.rpcCalls, 0);
  assert.equal(outcome.source, "mixed");
  assert.equal(rpcLog.length, 0);

  const items = outcome.body as { id: string; result: unknown }[];
  assert.equal(items.length, 2);
  assert.equal((items[0].result as string[]).length, 8);
  assert.equal(
    ((items[1].result as { value: { status: string }[] }).value[0]).status,
    "Landed",
  );
});
