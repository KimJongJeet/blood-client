import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseSvmTokens,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "../src/lib/blood-rpc.ts";
import type { Sent } from "../src/lib/journey.ts";
import { type PoolView, SOL_MINT, type Token, USDC_MINT } from "../src/lib/token.ts";
import {
  assembleHeldTokens,
  determineWalletHeaders,
  extractKnownSvmBalance,
  extractWarmSvmBalance,
  hasCompleteSvmTokenMeta,
  hydrateMintsViaSvmDas,
  mergeWalletTokens,
  parseJsonSafe,
  parseSvmDasAsset,
  parseSvmTxStatus,
  resolveHybridBalance,
  resolveHybridTxStatus,
  type RpcParsedTokenAccount,
} from "../src/lib/wallet-hybrid.ts";
import { why } from "../src/lib/why.ts";

const OWNER = "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE";
const MINT_PUMP = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const MINT_NEW = "BjdvnudrRnjvpiBEoG3uevey841WArmYy35rry3opump";
const MINT_T22 = "7xH9W2u7EJdvoDxmheTrCL46TMByQAVMNXrAEUy77Bbi";
const MINT_NFT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const MINT_SHARE = "8uKzq9nHjHtuvGxMTRybhtrx9pqs4nXxpFyLhwDhduuK";
const POOL_ADDR = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9";
const SIG_OK = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const SIG_OTHER = "4sGjMW1sUnHzSxGspuhpqLDx6wiyjNtZAMdL4VZHirAnRqrDCn4ZGs1oCAktWBgee5Z1z7Q2t7M6tE5wG4qT9n1a";

function makeRpcAccount(mint: string, amount: string, decimals: number, owner?: string): RpcParsedTokenAccount {
  return {
    account: {
      ...(owner ? { owner } : {}),
      data: {
        parsed: {
          info: {
            mint,
            tokenAmount: { amount, decimals },
          },
        },
      },
    },
  };
}

test("warm/sure Blood SVM balance skips upstream RPC getBalance (rpcCalls === 0)", async () => {
  let rpcCalled = 0;
  const res = await resolveHybridBalance(
    { slot: 320_100_000, known: true, sure: true, stale: false, lamports: 2_500_000_000, changedSlot: 320_099_990, trackedTokens: 3 },
    async () => {
      rpcCalled++;
      return { value: 9_999_999_999 };
    },
  );

  assert.equal(rpcCalled, 0);
  assert.deepEqual(res, {
    lamports: 2_500_000_000,
    source: "blood-svm",
    rpcCalls: 0,
    staleFallback: false,
  });

  // Zero-lamport warm/sure account is also valid and must skip RPC.
  const zeroRes = await resolveHybridBalance(
    { slot: 320_100_001, known: true, sure: true, stale: false, lamports: 0, trackedTokens: 0 },
    async () => {
      rpcCalled++;
      return { value: 123 };
    },
  );
  assert.equal(rpcCalled, 0);
  assert.equal(zeroRes?.lamports, 0);
  assert.equal(zeroRes?.rpcCalls, 0);
  assert.equal(zeroRes?.source, "blood-svm");
});

test("stale, unknown, or malformed Blood SVM balance falls back cleanly to RPC", async () => {
  const coldCases: unknown[] = [
    null,
    undefined,
    {},
    { slot: 320_100_000, known: false, sure: false, stale: false, lamports: 0 },
    { slot: 320_100_000, known: true, sure: false, stale: true, lamports: 1_000_000 },
    { slot: 320_100_000, known: true, sure: true, stale: true, lamports: 1_000_000 },
    { slot: 320_100_000, known: true, sure: true, stale: false, lamports: -10 },
    { slot: 320_100_000, known: true, sure: true, stale: false, lamports: 12.5 },
    { slot: 320_100_000, known: true, sure: true, stale: false, lamports: "1000" },
  ];

  for (const raw of coldCases) {
    assert.equal(extractWarmSvmBalance(raw), null);
    let rpcCalled = 0;
    const res = await resolveHybridBalance(raw, async () => {
      rpcCalled++;
      return { value: 4_200_000_000 };
    });
    assert.equal(rpcCalled, 1);
    assert.deepEqual(res, {
      lamports: 4_200_000_000,
      source: "rpc-fallback",
      rpcCalls: 1,
      staleFallback: false,
    });
  }

  // Graceful degradation: when RPC fails and Blood SVM holds a stale known balance, use stale known balance.
  const staleRaw = { slot: 320_100_000, known: true, sure: false, stale: true, lamports: 1_750_000_000 };
  assert.equal(extractKnownSvmBalance(staleRaw)?.warm, false);
  const degraded = await resolveHybridBalance(staleRaw, async () => {
    throw new Error("RPC 429");
  });
  assert.deepEqual(degraded, {
    lamports: 1_750_000_000,
    source: "blood-svm",
    rpcCalls: 0,
    staleFallback: true,
  });

  // When both Blood SVM is unknown and RPC fails, return null so the route responds 502.
  const bothDown = await resolveHybridBalance(
    { slot: 320_100_000, known: false, sure: false, stale: false, lamports: 0 },
    async () => {
      throw new Error("RPC offline");
    },
  );
  assert.equal(bothDown, null);
});

test("token merge prefers fresh RPC quantities, overlays live Blood SVM mints, skips redundant facts lookups, and filters NFTs", () => {
  const svmTokens = parseSvmTokens(
    {
      slot: 320_100_010,
      owner: OWNER,
      tokens: [
        // Present on both RPC and Blood SVM -> prefer RPC quantity (2_500_000), keep Blood SVM live metadata/price!
        {
          mint: MINT_PUMP,
          symbol: "SNKY",
          name: "Sneaky",
          amountRaw: "2000000",
          decimals: 6,
          uiAmount: 2,
          priceUsd: 0.5,
          valueUsd: 1,
          tokenProgram: TOKEN_PROGRAM_ID,
        },
        // Brand-new buy only visible on Blood SVM (RPC lagging) -> overlaid with live Token-2022 & price!
        {
          mint: MINT_NEW,
          symbol: "FRESH",
          name: "Fresh Buy",
          amountRaw: "10000000",
          decimals: 6,
          uiAmount: 10,
          priceUsd: 0.25,
          valueUsd: 2.5,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        },
        // Tracked on Blood SVM with priceUsd = 0 -> still asks facts() for price, falls back cleanly if missing.
        {
          mint: MINT_T22,
          symbol: "UNPRICED",
          name: "Unpriced Coin",
          amountRaw: "5000000000",
          decimals: 9,
          uiAmount: 5,
          priceUsd: 0,
          valueUsd: 0,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        },
      ],
    },
    OWNER,
  );
  assert.ok(svmTokens);

  const merged = mergeWalletTokens(
    [
      {
        programId: TOKEN_PROGRAM_ID,
        accounts: [
          // Two accounts for MINT_PUMP that sum to 2_500_000 (overrides SVM's 2_000_000).
          makeRpcAccount(MINT_PUMP, "1500000", 6),
          makeRpcAccount(MINT_PUMP, "1000000", 6),
          // Core token only in RPC -> goes into mintsNeedingFacts.
          makeRpcAccount(USDC_MINT, "50000000", 6),
          // NFT (decimals 0, amount 1) and zero balance must be filtered out.
          makeRpcAccount(MINT_NFT, "1", 0),
          makeRpcAccount(MINT_SHARE, "0", 9),
        ],
      },
      {
        programId: TOKEN_2022_PROGRAM_ID,
        accounts: [makeRpcAccount(MINT_T22, "7000000000", 9)],
      },
    ],
    svmTokens,
  );

  assert.equal(merged.svmContributed, true);
  assert.equal(merged.holdings.has(MINT_NFT), false);
  assert.equal(merged.holdings.has(MINT_SHARE), false);

  // MINT_PUMP: RPC quantity wins (2_500_000), Blood SVM complete metadata avoids facts() lookup!
  const pumpHolding = merged.holdings.get(MINT_PUMP);
  assert.equal(pumpHolding?.amount, 2_500_000n);
  assert.equal(pumpHolding?.source, "merged");
  assert.equal(pumpHolding?.directToken?.symbol, "SNKY");
  assert.equal(pumpHolding?.directToken?.price, 0.5);
  assert.equal(merged.mintsNeedingFacts.includes(MINT_PUMP), false);

  // MINT_NEW: overlaid from Blood SVM at 0 RPC lag, skips facts() lookup!
  const freshHolding = merged.holdings.get(MINT_NEW);
  assert.equal(freshHolding?.amount, 10_000_000n);
  assert.equal(freshHolding?.source, "blood-svm");
  assert.equal(freshHolding?.newer, true);
  assert.equal(freshHolding?.directToken?.symbol, "FRESH");
  assert.equal(merged.mintsNeedingFacts.includes(MINT_NEW), false);

  // MINT_T22: RPC quantity wins (7_000_000_000), needs facts() because SVM priceUsd was 0.
  assert.equal(merged.holdings.get(MINT_T22)?.amount, 7_000_000_000n);
  assert.equal(merged.holdings.get(MINT_T22)?.newer, true);
  assert.deepEqual(merged.mintsNeedingFacts.sort(), [MINT_T22, USDC_MINT].sort());

  const factsByMint = new Map<string, Token>([
    [
      USDC_MINT,
      { mint: USDC_MINT, symbol: "USDC", name: "USD Coin", image: "https://cdn.example/usdc.png", decimals: 6, newer: false, price: 1 },
    ],
    [
      MINT_T22,
      { mint: MINT_T22, symbol: "UNPRICED", name: "Unpriced Coin", image: null, decimals: 9, newer: true, price: 0.1 },
    ],
  ]);

  const held = assembleHeldTokens(merged.holdings, [], factsByMint);
  // Sorted descending by USD value: USDC ($50) > FRESH ($2.50) > SNKY ($1.25) > UNPRICED ($0.70).
  assert.deepEqual(
    held.map((t) => ({ mint: t.mint, amount: t.amount, price: t.price, newer: t.newer })),
    [
      { mint: USDC_MINT, amount: "50000000", price: 1, newer: false },
      { mint: MINT_NEW, amount: "10000000", price: 0.25, newer: true },
      { mint: MINT_PUMP, amount: "2500000", price: 0.5, newer: false },
      { mint: MINT_T22, amount: "7000000000", price: 0.1, newer: true },
    ],
  );
});

test("token merge degrades gracefully when upstream RPC fails and handles AMM LP shares", () => {
  const svmTokens = parseSvmTokens(
    {
      slot: 320_100_020,
      owner: OWNER,
      tokens: [
        {
          mint: MINT_PUMP,
          symbol: "SNKY",
          name: "Sneaky",
          amountRaw: "4000000",
          decimals: 6,
          uiAmount: 4,
          priceUsd: 0.25,
          valueUsd: 1,
          tokenProgram: TOKEN_PROGRAM_ID,
        },
        // Even an unpriced SVM token survives when RPC & facts() are both offline!
        {
          mint: MINT_T22,
          symbol: "OFFLINE",
          name: "Offline Token",
          amountRaw: "2000000000",
          decimals: 9,
          uiAmount: 2,
          priceUsd: 0,
          valueUsd: 0,
          tokenProgram: TOKEN_2022_PROGRAM_ID,
        },
        {
          mint: MINT_SHARE,
          symbol: "",
          name: "",
          amountRaw: "1000000000",
          decimals: 9,
          uiAmount: 1,
          priceUsd: 0,
          valueUsd: 0,
          tokenProgram: TOKEN_PROGRAM_ID,
        },
      ],
    },
    OWNER,
  );
  assert.ok(svmTokens);
  assert.equal(hasCompleteSvmTokenMeta(svmTokens.tokens[0]), true);
  assert.equal(hasCompleteSvmTokenMeta(svmTokens.tokens[1]), false);
  assert.equal(hasCompleteSvmTokenMeta(svmTokens.tokens[2]), false);

  // Both SPL Token and Token-2022 upstream RPC calls failed -> [null, null].
  const merged = mergeWalletTokens([null, null], svmTokens);
  assert.equal(merged.svmContributed, true);

  const pool: PoolView = {
    address: POOL_ADDR,
    fee: 30,
    a: { mint: SOL_MINT, symbol: "SOL", name: "Solana", image: null, decimals: 9, newer: false, price: 200, vault: OWNER, has: "5000000000" },
    b: { mint: USDC_MINT, symbol: "USDC", name: "USD Coin", image: null, decimals: 6, newer: false, price: 1, vault: OWNER, has: "1000000000" },
    sharesMint: MINT_SHARE,
    shares: "10000000000", // 10 shares total -> $2000 / 10 = $200/share
  };

  // Even if facts() returned empty Map during outage, all holdings still render cleanly!
  const held = assembleHeldTokens(merged.holdings, [pool], new Map());
  assert.equal(held.length, 3);
  assert.equal(held[0].mint, MINT_SHARE);
  assert.equal(held[0].pool, POOL_ADDR);
  assert.equal(held[0].symbol, "SOL / USDC");
  assert.equal(held[0].price, 200);
  assert.equal(held[1].mint, MINT_PUMP);
  assert.equal(held[1].amount, "4000000");
  assert.equal(held[2].mint, MINT_T22);
  assert.equal(held[2].newer, true);
  assert.equal(held[2].price, null);
});

test("determineWalletHeaders reports exact X-Blood-Source and X-Blood-Rpc-Calls (0..3)", () => {
  assert.deepEqual(
    determineWalletHeaders({
      balanceSource: "blood-svm",
      balanceRpcCalls: 0,
      rpcTokenProgramsSucceeded: 0,
      svmTokensAvailable: true,
      svmContributed: true,
    }),
    { source: "blood-svm", rpcCalls: 0 },
  );

  assert.deepEqual(
    determineWalletHeaders({
      balanceSource: "blood-svm",
      balanceRpcCalls: 0,
      rpcTokenProgramsSucceeded: 2,
      svmTokensAvailable: true,
      svmContributed: true,
    }),
    { source: "blood-hybrid", rpcCalls: 2 },
  );

  assert.deepEqual(
    determineWalletHeaders({
      balanceSource: "rpc-fallback",
      balanceRpcCalls: 1,
      rpcTokenProgramsSucceeded: 2,
      svmTokensAvailable: true,
      svmContributed: true,
    }),
    { source: "blood-hybrid", rpcCalls: 3 },
  );

  assert.deepEqual(
    determineWalletHeaders({
      balanceSource: "rpc-fallback",
      balanceRpcCalls: 1,
      rpcTokenProgramsSucceeded: 2,
      svmTokensAvailable: false,
      svmContributed: false,
    }),
    { source: "rpc-fallback", rpcCalls: 3 },
  );

  assert.deepEqual(
    determineWalletHeaders({
      balanceSource: "rpc-fallback",
      balanceRpcCalls: 1,
      rpcTokenProgramsSucceeded: 0,
      svmTokensAvailable: true,
      svmContributed: false,
    }),
    { source: "blood-hybrid", rpcCalls: 1 },
  );
});

test("Blood SVM /market/explorer/tx/<sig> ok:true confirms instantly at 0 RPC while ok:false falls through for why() error", async () => {
  const nodeSeen: Sent = { leaders: 4, slot: 320_200_005, ms: 380, over: false };

  // 1. Canonical nested Blood SVM explorer tx payload with ok: true -> instant "done" at 0 RPC!
  let rpcCalled = 0;
  const fastDone = await resolveHybridTxStatus({
    signature: SIG_OK,
    node: nodeSeen,
    svmTxRaw: {
      at: 1_735_450_000,
      sol: 190.5,
      tx: {
        sig: SIG_OK,
        slot: 320_200_005,
        at: 1_735_450_000,
        ok: true,
        kind: 1,
      },
    },
    fetchRpcStatus: async () => {
      rpcCalled++;
      return { status: "done", slot: 320_200_005 };
    },
    explainError: why,
  });

  assert.equal(rpcCalled, 0);
  assert.deepEqual(fastDone, {
    look: { status: "done", slot: 320_200_005, node: nodeSeen },
    source: "blood-svm",
    rpcCalls: 0,
  });

  // 2. Blood SVM ok: false -> MUST fall through to upstream RPC so why(...) returns the exact human-readable error!
  const rpcErr = { InstructionError: [2, { Custom: 6002 }] };
  const failedViaRpc = await resolveHybridTxStatus({
    signature: SIG_OK,
    node: nodeSeen,
    svmTxRaw: {
      tx: { sig: SIG_OK, slot: 320_200_006, ok: false },
    },
    fetchRpcStatus: async () => {
      rpcCalled++;
      return { status: "failed", error: why({ err: rpcErr }), slot: 320_200_006 };
    },
    explainError: why,
  });

  assert.equal(rpcCalled, 1);
  assert.equal(failedViaRpc?.source, "rpc-fallback");
  assert.equal(failedViaRpc?.rpcCalls, 1);
  assert.equal(failedViaRpc?.look.status, "failed");
  assert.equal(failedViaRpc?.look.slot, 320_200_006);
  assert.equal(failedViaRpc?.look.error, why({ err: rpcErr }));

  // 3. Blood SVM ok: false when upstream RPC is down -> still degrades cleanly to failed verdict at 0 RPC!
  const failedOffline = await resolveHybridTxStatus({
    signature: SIG_OK,
    node: nodeSeen,
    svmTxRaw: {
      tx: { sig: SIG_OK, slot: 320_200_007, ok: false, err: "BlockhashNotFound" },
    },
    fetchRpcStatus: async () => {
      throw new Error("RPC down");
    },
    explainError: why,
  });
  assert.equal(failedOffline?.source, "blood-svm");
  assert.equal(failedOffline?.rpcCalls, 0);
  assert.equal(failedOffline?.look.status, "failed");
  assert.equal(failedOffline?.look.slot, 320_200_007);
  assert.match(failedOffline?.look.error ?? "", /sign/i);

  // 4. Mismatched signature or invalid slot in SVM payload is ignored safely and falls through to RPC.
  assert.equal(parseSvmTxStatus({ tx: { sig: SIG_OTHER, slot: 320_200_008, ok: true } }, SIG_OK), null);
  assert.equal(parseSvmTxStatus({ tx: { sig: SIG_OK, slot: 0, ok: true } }, SIG_OK), null);
  assert.equal(parseSvmTxStatus({ tx: { sig: SIG_OK, slot: 320_200_008 } }, SIG_OK), null);

  let fallbackCalls = 0;
  const rpcDone = await resolveHybridTxStatus({
    signature: SIG_OK,
    node: null,
    svmTxRaw: null,
    fetchRpcStatus: async () => {
      fallbackCalls++;
      return { status: "done", slot: 320_200_009 };
    },
    explainError: why,
  });
  assert.equal(fallbackCalls, 1);
  assert.deepEqual(rpcDone, {
    look: { status: "done", slot: 320_200_009, node: null },
    source: "rpc-fallback",
    rpcCalls: 1,
  });

  // 5. Node-only telemetry when RPC fails and SVM has not seen tx yet -> pending; both null -> null (502).
  const nodeOnly = await resolveHybridTxStatus({
    signature: SIG_OK,
    node: nodeSeen,
    svmTxRaw: null,
    fetchRpcStatus: async () => {
      throw new Error("RPC down");
    },
    explainError: why,
  });
  assert.deepEqual(nodeOnly, {
    look: { status: "pending", node: nodeSeen },
    source: "blood-node",
    rpcCalls: 0,
  });

  const allDown = await resolveHybridTxStatus({
    signature: SIG_OK,
    node: null,
    svmTxRaw: null,
    fetchRpcStatus: async () => {
      throw new Error("RPC down");
    },
    explainError: why,
  });
  assert.equal(allDown, null);
});

test("parseSvmDasAsset and hydrateMintsViaSvmDas decode SPL & Token-2022 mints at 0 RPC and isolate misses", async () => {
  const splAsset = parseSvmDasAsset(
    {
      slot: 320_300_000,
      found: true,
      id: MINT_PUMP,
      name: "Sneaky Cat",
      symbol: "SNKY",
      uri: "https://ipfs.io/ipfs/QmSneaky",
      decimals: 6,
      supply: "1000000000000000",
      priceUsd: 0.0042,
      tokenProgram: TOKEN_PROGRAM_ID,
      extensions: [],
    },
    MINT_PUMP,
  );
  assert.ok(splAsset);
  assert.deepEqual(splAsset.token, {
    mint: MINT_PUMP,
    symbol: "SNKY",
    name: "Sneaky Cat",
    image: null,
    decimals: 6,
    newer: false,
    price: 0.0042,
  });
  assert.equal(splAsset.uri, "https://ipfs.io/ipfs/QmSneaky");
  assert.equal(splAsset.tokenProgram, TOKEN_PROGRAM_ID);

  // Token-2022 mint sets newer: true and normalizes zero priceUsd -> null.
  const t22Asset = parseSvmDasAsset(
    {
      slot: 320_300_001,
      found: true,
      id: MINT_T22,
      name: "Super Token 2022",
      symbol: "T22",
      uri: "https://arweave.net/t22-meta",
      decimals: 9,
      priceUsd: 0,
      tokenProgram: TOKEN_2022_PROGRAM_ID,
      extensions: ["transferFeeConfig", "tokenMetadata"],
    },
    MINT_T22,
  );
  assert.ok(t22Asset);
  assert.equal(t22Asset.token.newer, true);
  assert.equal(t22Asset.token.decimals, 9);
  assert.equal(t22Asset.token.price, null);
  assert.equal(t22Asset.uri, "https://arweave.net/t22-meta");

  // SOL mint normalizes "Wrapped SOL" -> "Solana".
  const solAsset = parseSvmDasAsset(
    {
      slot: 320_300_002,
      found: true,
      id: SOL_MINT,
      name: "Wrapped SOL",
      symbol: "WSOL",
      uri: "",
      decimals: 9,
      priceUsd: 192.4,
      tokenProgram: TOKEN_PROGRAM_ID,
    },
    SOL_MINT,
  );
  assert.equal(solAsset?.token.name, "Solana");
  assert.equal(solAsset?.token.symbol, "SOL");
  assert.equal(solAsset?.token.price, 192.4);
  assert.equal(solAsset?.uri, null);

  // Rejects found: false, mismatched mint, and invalid decimals.
  assert.equal(parseSvmDasAsset({ found: false, id: MINT_PUMP, decimals: 6 }, MINT_PUMP), null);
  assert.equal(parseSvmDasAsset({ found: true, id: MINT_NEW, decimals: 6 }, MINT_PUMP), null);
  assert.equal(parseSvmDasAsset({ found: true, id: MINT_PUMP, decimals: 25 }, MINT_PUMP), null);
  assert.equal(parseSvmDasAsset({ found: true, id: MINT_PUMP }, MINT_PUMP), null);
  assert.equal(parseJsonSafe("{broken json"), null);

  // hydrateMintsViaSvmDas resolves tracked mints at 0 RPC and returns ONLY misses for RPC fallback.
  const store = new Map<string, unknown>([
    [
      MINT_PUMP,
      { found: true, id: MINT_PUMP, name: "Sneaky", symbol: "SNKY", uri: "", decimals: 6, priceUsd: 0.01, tokenProgram: TOKEN_PROGRAM_ID },
    ],
    [
      MINT_T22,
      { found: true, id: MINT_T22, name: "T22", symbol: "T22", uri: "", decimals: 9, priceUsd: 0, tokenProgram: TOKEN_2022_PROGRAM_ID },
    ],
    [
      MINT_NEW,
      { found: false, id: MINT_NEW, name: "", symbol: "", uri: "", decimals: 6, priceUsd: 0, tokenProgram: TOKEN_PROGRAM_ID },
    ],
  ]);

  const hydrated = await hydrateMintsViaSvmDas([MINT_PUMP, MINT_T22, MINT_NEW, MINT_PUMP], async (mint) => store.get(mint) ?? null);
  assert.equal(hydrated.dasByMint.size, 2);
  assert.equal(hydrated.dasByMint.get(MINT_PUMP)?.token.newer, false);
  assert.equal(hydrated.dasByMint.get(MINT_T22)?.token.newer, true);
  assert.deepEqual(hydrated.missingMints, [MINT_NEW]);
});
