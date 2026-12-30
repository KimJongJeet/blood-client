import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = resolve(__dirname, "..");
const REPO_ROOT = resolve(WEB_ROOT, "..");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const DINGBAT_RE = /[\u2600-\u27BF]/u;
const PRIVATE_HOST_RE = /\bfly\.dev\b|\bflycast\b|\.[a-z0-9-]+\.internal\b/i;

function readRepoFile(relFromRepo: string): string {
  return readFileSync(resolve(REPO_ROOT, relFromRepo), "utf8");
}

function readWebFile(relFromWeb: string): string {
  return readFileSync(resolve(WEB_ROOT, relFromWeb), "utf8");
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[\s;{(,])\/\/.*$/gm, "$1");
}

function findLeakedIpv4(source: string): string[] {
  const matches = source.matchAll(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g);
  const found: string[] = [];
  for (const m of matches) {
    const full = m[0];
    const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
    if (!octets.every((n) => n >= 0 && n <= 255)) continue;
    const start = m.index ?? 0;
    const end = start + full.length;
    const prev = source[start - 1] ?? "";
    const next = source[end] ?? "";
    if (prev === "." || next === ".") continue;
    found.push(full);
  }
  return found;
}

async function loadPureSection<T>(relFromWeb: string): Promise<T> {
  const source = readWebFile(relFromWeb);
  const startMarker = "// --- PURE_TESTABLE_BEGIN ---";
  const endMarker = "// --- PURE_TESTABLE_END ---";
  const startIdx = source.indexOf(startMarker);
  const endIdx = source.indexOf(endMarker);
  assert.ok(startIdx !== -1 && endIdx > startIdx, `${relFromWeb} must delimit pure testable section`);

  const slice = source.slice(startIdx + startMarker.length, endIdx);
  const { outputText, diagnostics } = ts.transpileModule(slice, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    reportDiagnostics: true,
  });

  const errors = (diagnostics ?? []).filter(
    (d) => d.category === ts.DiagnosticCategory.Error,
  );
  assert.equal(errors.length, 0, `Transpiling ${relFromWeb} pure section produced TS errors`);

  const dataUrl = `data:text/javascript;base64,${Buffer.from(outputText, "utf8").toString("base64")}`;
  return (await import(dataUrl)) as T;
}

// Structural types mirroring @bloodclient/verify (kept local so Vercel web-only tsc builds cleanly
// when .vercelignore excludes /packages, while runtime tests still import the real package below).
interface VerifyCheckItem {
  name: string;
  ok: boolean;
  elapsedMs: number;
  detail: string;
}
interface VerifyProofResultShape {
  valid: boolean;
  tier: string;
  checks: VerifyCheckItem[];
  totalMs: number;
}
interface VerifySdkModule {
  verifyBloodProof: (proof: Record<string, unknown>) => Promise<VerifyProofResultShape>;
  verifyBlockIdBranch: (...args: unknown[]) => Promise<boolean>;
  verifyLeaderFecSeal: (...args: unknown[]) => Promise<boolean>;
  verifyAttestationReceipt: (...args: unknown[]) => Promise<boolean>;
}

// Import real @bloodclient/verify package directly from packages/verify/index.ts
const verifyPkgUrl = pathToFileURL(resolve(REPO_ROOT, "packages/verify/index.ts")).href;
const verifySdk = (await import(verifyPkgUrl)) as VerifySdkModule;

interface VerifyRpcPureModule {
  generateSelfSignedWebCryptoProof: (opts: {
    kind: "block" | "transaction" | "account";
    slot?: number;
    endpointUsed: string;
    accountAddress?: string;
    txSignatureHint?: string;
  }) => Promise<{
    slot: number;
    blockId: Uint8Array;
    blockhash: Uint8Array;
    leaderPubkey: Uint8Array;
    fecRoot: Uint8Array;
    fecIndex: number;
    fecSeal64: Uint8Array;
    branch20B: Uint8Array[];
    shredPayload: Uint8Array;
    shredIndexInSet: number;
    shredBranch20B: Uint8Array[];
    blockhashOffset: number;
    txSignature?: Uint8Array;
    txSignatureOffset?: number;
    accountReceipt?: {
      bloodAttestPubkey: Uint8Array;
      fields: Record<string, unknown>;
      signature64: Uint8Array;
    };
  }>;
  applyEvilRpcTamper: (
    clean: unknown,
    attack:
      | "none"
      | "mutate_blockhash"
      | "forge_leader_seal"
      | "corrupt_merkle_branch"
      | "tamper_account_receipt",
  ) => { tampered: unknown; mutatedByteIndex: number | null; mutatedField: string | null };
  verifyProofArtifact: (artifact: unknown) => Promise<{
    valid: boolean;
    tier: string;
    checks: Array<{ name: string; ok: boolean; elapsedMs: number; detail: string }>;
    totalMs: number;
  }>;
  buildSdkSnippet: () => string;
}

interface AlpenglowPureModule {
  VOTOR_FAST_THRESHOLD_PCT: number;
  VOTOR_SLOW_NOTAR_THRESHOLD_PCT: number;
  VOTOR_SLOW_FINAL_THRESHOLD_PCT: number;
  VOTOR_SKIP_THRESHOLD_PCT: number;
  ROTOR_TOTAL_SHREDS: number;
  ROTOR_REQUIRED_SHREDS: number;
  computeRotorFailureProb: (dropPct: number, k?: number, n?: number) => number;
  computeRotorDropTolerance: (
    dropPctRaw: number,
    baseRotorMs: number,
    baseTurbineMs: number,
  ) => {
    dropPct: number;
    requiredSlices: number;
    totalSlices: number;
    expectedSurvivingSlices: number;
    sliceMargin: number;
    maxTolerableDropPct: number;
    slotFailureProb: number;
    extraTailMs: number;
    adjustedRotorMs: number;
    speedupVsTurbine: number;
    resilient: boolean;
  };
  normalizeAlpenglowSnapshot: (
    alpenglowRaw: unknown,
    liveRaw: unknown,
    scheduleRaw: unknown,
  ) => {
    source: "alpenglow" | "live-schedule-fallback";
    slot: number;
    blsValidatorsLoaded: number;
    medianTurbineMs: number;
    medianRotorMs: number;
    recentSlots: Array<{ slot: number; turbineMs: number; rotorMs: number }>;
  };
  normalizeBankHashSnapshot: (
    bankRaw: unknown,
    liveRaw: unknown,
  ) => {
    source: "bankhash" | "live-fallback";
    slot: number;
    bankHash: string;
    accountsLtHashChecksum: string;
    replayStatus: string;
  };
}

interface ZkPureModule {
  ZK_STATUS_API_URL: string;
  ZK_RPC_ENDPOINT: string;
  evaluateTreeRootParity: (
    trees: readonly { computedRoot: string; onchainRoot: string; rootMatch: boolean }[],
  ) => { matchedCount: number; totalCount: number; allMatch: boolean };
  normalizeZkStatus: (
    zkRaw: unknown,
    liveRaw: unknown,
  ) => {
    source: "zk-status" | "live-fallback";
    slot: number;
    externalPhotonCalls: number;
    externalHeliusCalls: number;
    groth16ProofBytes: number;
    allRootsMatch: boolean;
    trees: Array<{ tree: string; computedRoot: string; onchainRoot: string; rootMatch: boolean }>;
    recentTxs: Array<{ signature: string; groth16Bytes: number; verified: boolean }>;
  };
  buildCompressedLookupRpcPayload: (
    method: "getCompressedAccount" | "getCompressedAccountProof",
    rawQuery: string,
  ) =>
    | { ok: true; body: Record<string, unknown>; paramKey: "hash" | "address"; value: string }
    | { ok: false; reason: string };
  parseCompressedLookupResponse: (
    raw: unknown,
    method: "getCompressedAccount" | "getCompressedAccountProof",
    latencyMs: number,
    sourceHeader: string | null,
    rpcCallsHeader: string | null,
  ) => {
    ok: boolean;
    tree: string | null;
    root: string | null;
    leafIndex: number | null;
    proofSiblings: string[];
    error: string | null;
  };
}

const verifyRpcMod = await loadPureSection<VerifyRpcPureModule>(
  "src/components/verify-rpc/VerifyRpcClient.tsx",
);
const alpenglowMod = await loadPureSection<AlpenglowPureModule>(
  "src/components/alpenglow/AlpenglowClient.tsx",
);
const zkMod = await loadPureSection<ZkPureModule>("src/components/zk/ZkClient.tsx");

// ---------------------------------------------------------------------------
// 1. @bloodclient/verify Package & /verify-rpc Tamper Lab Parity
// ---------------------------------------------------------------------------

test("@bloodclient/verify SDK and VerifyRpcClient achieve bit-for-bit parity on clean and 1-bit tampered proofs", async () => {
  const cleanBlock = await verifyRpcMod.generateSelfSignedWebCryptoProof({
    kind: "block",
    slot: 356_500_001,
    endpointUsed: "https://rpc.bloodclient.app/v1/proof/block/latest",
  });

  // Verify clean artifact via BOTH VerifyRpcClient and @bloodclient/verify SDK
  const uiClean = await verifyRpcMod.verifyProofArtifact(cleanBlock);
  const sdkClean = await verifySdk.verifyBloodProof({
    kind: "block",
    slot: cleanBlock.slot,
    blockId: cleanBlock.blockId,
    blockhash: cleanBlock.blockhash,
    leaderPubkey: cleanBlock.leaderPubkey,
    fecRoot: cleanBlock.fecRoot,
    fecIndex: cleanBlock.fecIndex,
    fecSeal64: cleanBlock.fecSeal64,
    branch20B: cleanBlock.branch20B,
    shredLeaf: {
      shredPayload: cleanBlock.shredPayload,
      shredIndexInSet: cleanBlock.shredIndexInSet,
      shredBranch20B: cleanBlock.shredBranch20B,
      blockhashOffset: cleanBlock.blockhashOffset,
    },
  });

  assert.equal(uiClean.valid, true);
  assert.equal(sdkClean.valid, true);
  assert.equal(uiClean.tier, "L1_CRYPTOGRAPHIC_PROOF");
  assert.equal(sdkClean.tier, "L1_CRYPTOGRAPHIC_PROOF");

  // All 3 Tier-1 Evil RPC attacks MUST fail in BOTH VerifyRpcClient and @bloodclient/verify
  const attacks = [
    { attack: "mutate_blockhash" as const, expectedFailCheck: "blockhash_commitment" },
    { attack: "forge_leader_seal" as const, expectedFailCheck: "leader_fec_seal" },
    { attack: "corrupt_merkle_branch" as const, expectedFailCheck: "block_id_merkle_branch" },
  ];

  for (const { attack, expectedFailCheck } of attacks) {
    const { tampered } = verifyRpcMod.applyEvilRpcTamper(cleanBlock, attack);
    const t = tampered as typeof cleanBlock;

    const uiRes = await verifyRpcMod.verifyProofArtifact(t);
    const sdkRes = await verifySdk.verifyBloodProof({
      kind: "block",
      slot: t.slot,
      blockId: t.blockId,
      blockhash: t.blockhash,
      leaderPubkey: t.leaderPubkey,
      fecRoot: t.fecRoot,
      fecIndex: t.fecIndex,
      fecSeal64: t.fecSeal64,
      branch20B: t.branch20B,
      shredLeaf: {
        shredPayload: t.shredPayload,
        shredIndexInSet: t.shredIndexInSet,
        shredBranch20B: t.shredBranch20B,
        blockhashOffset: t.blockhashOffset,
      },
    });

    assert.equal(uiRes.valid, false, `VerifyRpcClient must reject attack: ${attack}`);
    assert.equal(sdkRes.valid, false, `@bloodclient/verify must reject attack: ${attack}`);
    assert.equal(
      uiRes.checks.find((c) => c.name === expectedFailCheck)?.ok,
      false,
      `VerifyRpcClient check ${expectedFailCheck} must fail for ${attack}`,
    );
    assert.equal(
      sdkRes.checks.find((c: VerifyCheckItem) => c.name === expectedFailCheck)?.ok,
      false,
      `SDK check ${expectedFailCheck} must fail for ${attack}`,
    );
  }

  // Tier-2 Account Receipt honesty & tamper detection
  const cleanAccount = await verifyRpcMod.generateSelfSignedWebCryptoProof({
    kind: "account",
    slot: 356_500_002,
    endpointUsed: "https://rpc.bloodclient.app/v1/proof/account/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  });
  assert.ok(cleanAccount.accountReceipt);

  const uiAcc = await verifyRpcMod.verifyProofArtifact(cleanAccount);
  assert.equal(uiAcc.valid, true);
  assert.equal(uiAcc.tier, "FRAUD_PROVABLE_ATTESTATION");

  const { tampered: badAcc } = verifyRpcMod.applyEvilRpcTamper(
    cleanAccount,
    "tamper_account_receipt",
  );
  const uiBadAcc = await verifyRpcMod.verifyProofArtifact(badAcc);
  assert.equal(uiBadAcc.valid, false);
  assert.equal(uiBadAcc.tier, "FRAUD_PROVABLE_ATTESTATION");
  assert.equal(uiBadAcc.checks.find((c) => c.name === "attestation_receipt")?.ok, false);

  assert.ok(verifyRpcMod.buildSdkSnippet().includes("@bloodclient/verify"));
});

// ---------------------------------------------------------------------------
// 2. Alpenglow Finality Pulse, PS-P Rotor Drop Math & BankHash Strip
// ---------------------------------------------------------------------------

test("AlpenglowClient computes exact Votor thresholds, 32-of-64 PS-P Rotor drop resilience, and BankHash normalization", () => {
  assert.equal(alpenglowMod.VOTOR_FAST_THRESHOLD_PCT, 80);
  assert.equal(alpenglowMod.VOTOR_SLOW_NOTAR_THRESHOLD_PCT, 60);
  assert.equal(alpenglowMod.VOTOR_SLOW_FINAL_THRESHOLD_PCT, 60);
  assert.equal(alpenglowMod.VOTOR_SKIP_THRESHOLD_PCT, 60);
  assert.equal(alpenglowMod.ROTOR_TOTAL_SHREDS, 64);
  assert.equal(alpenglowMod.ROTOR_REQUIRED_SHREDS, 32);

  // 0% drop -> 64.0 surviving slices, 0 failure prob, +32 margin
  const t0 = alpenglowMod.computeRotorDropTolerance(0, 92, 270);
  assert.equal(t0.expectedSurvivingSlices, 64);
  assert.equal(t0.sliceMargin, 32);
  assert.equal(t0.slotFailureProb, 0);
  assert.equal(t0.resilient, true);

  // 20% adversarial drop -> 51.2 surviving slices (+19.2 above 32 RS floor), tiny binomial failure prob, still resilient
  const t20 = alpenglowMod.computeRotorDropTolerance(20, 92, 270);
  assert.equal(t20.dropPct, 20);
  assert.equal(t20.expectedSurvivingSlices, 51.2);
  assert.equal(t20.sliceMargin, 19.2);
  assert.ok(t20.slotFailureProb > 0 && t20.slotFailureProb < 1e-4);
  assert.ok(t20.adjustedRotorMs > t0.adjustedRotorMs);
  assert.equal(t20.resilient, true);

  // Extreme 60% drop exceeds 50% RS cliff -> high failure prob
  assert.ok(alpenglowMod.computeRotorFailureProb(60) > 0.9);

  // Native /v1/alpenglow normalization (including exact node/rotor.blood nested rotor payload)
  const snap = alpenglowMod.normalizeAlpenglowSnapshot(
    {
      epoch: 825,
      blsValidatorsLoaded: 1410,
      totalStake: 390_000_000_000_000_000,
      subgroupVerified: 1410,
      fastFinalized: 950,
      slowFinalized: 42,
      rotor: {
        gamma: 32,
        totalShreds: 64,
        medianTurbineMs: 280,
        medianRotorMs: 88,
        slots: [{ slot: 356_600_100, turbineMs: 280, rotorMs: 88, uniqueRelays: 58 }],
      },
    },
    null,
    null,
  );
  assert.equal(snap.source, "alpenglow");
  assert.equal(snap.blsValidatorsLoaded, 1410);
  assert.equal(snap.medianTurbineMs, 280);
  assert.equal(snap.medianRotorMs, 88);
  assert.equal(snap.recentSlots.length, 1);

  // Fallback to /v1/live + /v1/schedule
  const fb = alpenglowMod.normalizeAlpenglowSnapshot(
    null,
    { slot: 356_600_200, nodes: 1388, rtt: 12 },
    { leaders: ["Vote111111111111111111111111111111111111111"] },
  );
  assert.equal(fb.source, "live-schedule-fallback");
  assert.equal(fb.slot, 356_600_200);
  assert.equal(fb.recentSlots.length, 12);

  // Native /v1/bankhash normalization (exact svm/line.blood::bankhash_json payload)
  const bh = alpenglowMod.normalizeBankHashSnapshot(
    {
      ok: true,
      slot: 356_600_100,
      parentSlot: 356_600_099,
      computedBankHash: "BankHash11111111111111111111111111111111111",
      footerBankHash: "BankHash11111111111111111111111111111111111",
      lthashChecksum: "LtHash1111111111111111111111111111111111111",
      match: true,
      parallelWaves: 6,
      replayUs: 14_200,
    },
    null,
  );
  assert.equal(bh.source, "bankhash");
  assert.equal(bh.replayStatus, "MATCH");
  assert.ok(bh.bankHash.startsWith("BankHash"));
});

// ---------------------------------------------------------------------------
// 3. ZK Observatory (Zero-Photon Light Protocol + BN254 Groth16)
// ---------------------------------------------------------------------------

test("ZkClient normalizes /v1/zk/status, audits computed_root == onchain_root, and builds getCompressedAccountProof RPC calls", () => {
  assert.equal(zkMod.ZK_STATUS_API_URL, "https://rpc.bloodclient.app/v1/zk/status");
  assert.equal(zkMod.ZK_RPC_ENDPOINT, "https://rpc.bloodclient.app");

  const rootA = "2f8b5f1990f45e1ab4c291827364556677889900aabbccddeeff112233445566";
  const rootB = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

  const matchStatus = zkMod.normalizeZkStatus(
    {
      ok: true,
      slot: 356_700_050,
      zeroRpc: true,
      crypto: {
        groth16Verifications: 48,
        groth16ValidCount: 48,
      },
      metrics: {
        totalCompressedTxs: 120,
        indexedCompressedAccounts: 640,
        lastCompressedSlot: 356_700_050,
      },
      trees: [
        {
          name: "v2_state_tree_1",
          tree: "smt2rJAFdyJJupwMKAqTNAJwvjhmiZ4JYGZmbVRw1Ho",
          kind: "state_v2",
          root: rootA,
          seq: 120,
          nextIndex: 640,
        },
      ],
      recentTransactions: [
        {
          slot: 356_700_050,
          signature: "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW",
          treeAccounts: ["smt2rJAFdyJJupwMKAqTNAJwvjhmiZ4JYGZmbVRw1Ho"],
          instructionCount: 2,
          accountsCount: 6,
        },
      ],
    },
    null,
  );

  assert.equal(matchStatus.source, "zk-status");
  assert.equal(matchStatus.externalPhotonCalls, 0);
  assert.equal(matchStatus.externalHeliusCalls, 0);
  assert.equal(matchStatus.groth16ProofBytes, 128);
  assert.equal(matchStatus.allRootsMatch, true);
  assert.equal(matchStatus.recentTxs.length, 1);

  // Divergent root detection
  const divParity = zkMod.evaluateTreeRootParity([
    { computedRoot: rootA, onchainRoot: rootB, rootMatch: true },
  ]);
  assert.equal(divParity.allMatch, false);
  assert.equal(divParity.matchedCount, 0);

  // JSON-RPC payload validation for getCompressedAccountProof and getCompressedAccount
  const validProofReq = zkMod.buildCompressedLookupRpcPayload("getCompressedAccountProof", rootA);
  assert.equal(validProofReq.ok, true);
  if (validProofReq.ok) {
    assert.equal(validProofReq.paramKey, "hash");
    assert.equal(validProofReq.body.method, "getCompressedAccountProof");
  }

  const validAcctReq = zkMod.buildCompressedLookupRpcPayload(
    "getCompressedAccount",
    "smt1NamzXdq4AMqS2fS2F1i5KTYPZRhoHgWx38d8WsT",
  );
  assert.equal(validAcctReq.ok, true);
  if (validAcctReq.ok) {
    assert.equal(validAcctReq.paramKey, "address");
    assert.equal(validAcctReq.body.method, "getCompressedAccount");
  }

  assert.equal(zkMod.buildCompressedLookupRpcPayload("getCompressedAccount", "bad!").ok, false);

  const parsedRpc = zkMod.parseCompressedLookupResponse(
    {
      jsonrpc: "2.0",
      id: 1,
      result: {
        value: {
          tree: "smt1NamzXdq4AMqS2fS2F1i5KTYPZRhoHgWx38d8WsT",
          root: rootA,
          leafIndex: 42,
          proof: [rootA, rootB],
        },
      },
    },
    "getCompressedAccountProof",
    4.2,
    "blood-zk",
    "0",
  );
  assert.equal(parsedRpc.ok, true);
  assert.equal(parsedRpc.leafIndex, 42);
  assert.equal(parsedRpc.proofSiblings.length, 2);
});

// ---------------------------------------------------------------------------
// 4. Header.tsx MORE Wiring & Strict Hygiene Guard across ALL Wave 6 Files
// ---------------------------------------------------------------------------

test("Header.tsx keeps MAIN minimal and places /verify-rpc, /alpenglow, /zk cleanly inside MORE", () => {
  const src = readWebFile("src/components/Header.tsx");
  const code = stripComments(src);

  const mainMatch = /const\s+MAIN(?:\s*:\s*Entry\[\])?\s*=\s*\[([\s\S]*?)\];/.exec(code);
  const moreMatch = /const\s+MORE(?:\s*:\s*\[string,\s*Entry\[\]\][\s\S]*?)?=\s*\[([\s\S]*?)\];/.exec(code);
  assert.ok(mainMatch, "Header.tsx must define MAIN");
  assert.ok(moreMatch, "Header.tsx must define MORE");

  for (const route of ["/verify-rpc", "/alpenglow", "/zk"] as const) {
    assert.equal(
      mainMatch[1].includes(`"${route}"`) || mainMatch[1].includes(`'${route}'`),
      false,
      `Top-level MAIN nav must NOT include ${route}`,
    );
    assert.ok(
      moreMatch[1].includes(`"${route}"`) || moreMatch[1].includes(`'${route}'`),
      `MORE dropdown in Header.tsx must include ${route}`,
    );
  }
});

test("all Wave 6 owned files exist, enforce zero emojis, zero decorative pills, zero IPv4 leaks, and honest cryptography", () => {
  const webOwned = [
    "src/app/verify-rpc/page.tsx",
    "src/components/verify-rpc/VerifyRpcClient.tsx",
    "src/app/alpenglow/page.tsx",
    "src/components/alpenglow/AlpenglowClient.tsx",
    "src/app/zk/page.tsx",
    "src/components/zk/ZkClient.tsx",
  ] as const;

  const pkgOwned = [
    "packages/verify/package.json",
    "packages/verify/index.ts",
    "packages/verify/verify.test.ts",
    "packages/verify/README.md",
  ] as const;

  for (const rel of webOwned) {
    const abs = resolve(WEB_ROOT, rel);
    assert.equal(existsSync(abs), true, `Expected file to exist: web/${rel}`);
    const raw = readFileSync(abs, "utf8");
    const code = stripComments(raw);

    assert.equal(EMOJI_RE.exec(raw), null, `web/${rel} must contain ZERO emojis`);
    assert.equal(DINGBAT_RE.exec(raw), null, `web/${rel} must contain ZERO dingbats`);
    assert.equal(PRIVATE_HOST_RE.exec(raw), null, `web/${rel} must not leak private hostnames`);
    assert.deepEqual(findLeakedIpv4(raw), [], `web/${rel} must contain ZERO IPv4 literals`);
    assert.doesNotMatch(
      code,
      /\brounded-full\b/,
      `web/${rel} must NOT render decorative rounded-full pill badges or status dots`,
    );
  }

  for (const rel of pkgOwned) {
    const abs = resolve(REPO_ROOT, rel);
    assert.equal(existsSync(abs), true, `Expected file to exist: ${rel}`);
    const raw = readRepoFile(rel);

    assert.equal(EMOJI_RE.exec(raw), null, `${rel} must contain ZERO emojis`);
    assert.equal(DINGBAT_RE.exec(raw), null, `${rel} must contain ZERO dingbats`);
    assert.equal(PRIVATE_HOST_RE.exec(raw), null, `${rel} must not leak private hostnames`);
    assert.deepEqual(findLeakedIpv4(raw), [], `${rel} must contain ZERO IPv4 literals`);
  }

  // Verify zero npm dependencies in packages/verify/package.json
  const pkgJson = JSON.parse(readRepoFile("packages/verify/package.json")) as {
    name: string;
    dependencies?: Record<string, string>;
  };
  assert.equal(pkgJson.name, "@bloodclient/verify");
  assert.deepEqual(pkgJson.dependencies ?? {}, {});

  // Verify honest SIMD-0215 boundary & required endpoints across the 3 pages
  const verifySrc = readWebFile("src/components/verify-rpc/VerifyRpcClient.tsx");
  assert.ok(verifySrc.includes("/v1/proof/block/latest"));
  assert.ok(verifySrc.includes("/v1/proof/tx/"));
  assert.ok(verifySrc.includes("/v1/proof/account/"));
  assert.ok(verifySrc.includes("/v1/proof/epoch"));
  assert.ok(verifySrc.includes("L1_CRYPTOGRAPHIC_PROOF"));
  assert.ok(verifySrc.includes("FRAUD_PROVABLE_ATTESTATION"));
  assert.ok(verifySrc.includes("L1_POSEIDON_MERKLE_PROOF"));
  assert.ok(verifySrc.includes("Mutate Blockhash"));
  assert.ok(verifySrc.includes("Forge Leader Ed25519 Seal"));
  assert.ok(verifySrc.includes("Corrupt block_id Merkle Branch"));
  assert.ok(verifySrc.includes("Inspect SIMD-0215 AccountsLtHash Boundary"));

  const alpSrc = readWebFile("src/components/alpenglow/AlpenglowClient.tsx");
  assert.ok(alpSrc.includes("https://rpc.bloodclient.app/v1/alpenglow"));
  assert.ok(alpSrc.includes("https://rpc.bloodclient.app/v1/bankhash"));
  assert.ok(alpSrc.includes("VoteStateV4"));
  assert.ok(alpSrc.includes("BlockFooterV1.bank_hash"));
  assert.ok(alpSrc.includes("AccountsLtHash"));

  const zkSrc = readWebFile("src/components/zk/ZkClient.tsx");
  assert.ok(zkSrc.includes("https://rpc.bloodclient.app/v1/zk/status"));
  assert.ok(zkSrc.includes("computed_root == onchain_root"));
  assert.ok(zkSrc.includes("getCompressedAccount"));
  assert.ok(zkSrc.includes("getCompressedAccountProof"));
  assert.ok(zkSrc.includes("BN254 Groth16"));
});
