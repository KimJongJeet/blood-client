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
  computed?: string;
  expected?: string;
}
interface VerifyProofResultShape {
  valid: boolean;
  tier: string;
  trustLevel: "trusted_pinned" | "untrusted_self_signed" | "untrusted_rejected";
  checks: VerifyCheckItem[];
  totalMs: number;
}
interface VerifySdkModule {
  BLOOD_MAINNET_ATTESTATION_PUBKEY: string;
  computeAccountCommitmentV2: (fields: Record<string, unknown>) => Promise<Uint8Array>;
  encodeBloodProofReceiptV2: (fields: Record<string, unknown>) => Uint8Array;
  extractBlockIdBranch: (
    fecRoots: readonly Uint8Array[],
    parentSlot: number,
    parentBlockId: Uint8Array,
    fecIndex: number,
  ) => Promise<{ blockId: Uint8Array; branch20B: Uint8Array[] }>;
  extractMerkleBranch: (
    leaves: readonly Uint8Array[],
    leafIndex: number,
  ) => Promise<{ root: Uint8Array; branch20B: Uint8Array[] }>;
  verifyBloodProof: (
    proof: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<VerifyProofResultShape>;
  verifyBlockIdBranch: (...args: unknown[]) => Promise<unknown>;
  verifyLeaderFecSeal: (...args: unknown[]) => Promise<unknown>;
  verifyAttestationReceipt: (...args: unknown[]) => Promise<unknown>;
}

// Import real @bloodclient/verify package directly from packages/verify/index.ts when present
// (Vercel web-only builds exclude /packages via .vercelignore, so keep the import runtime-guarded).
const verifyPkgPath = resolve(REPO_ROOT, "packages/verify/index.ts");
const verifySdk: VerifySdkModule | null = existsSync(verifyPkgPath)
  ? ((await import(pathToFileURL(verifyPkgPath).href)) as VerifySdkModule)
  : null;

interface VerifyRpcPureModule {
  BLOOD_MAINNET_ATTESTATION_PUBKEY: string;
  encodeBase58: (bytes: Uint8Array) => string;
  decodeBase58: (text: string) => Uint8Array;
  encodeHex: (bytes: Uint8Array) => string;
  decodeHex: (hex: string) => Uint8Array;
  sha256: (data: Uint8Array) => Promise<Uint8Array>;
  shredLeafHash: (payload: Uint8Array) => Promise<Uint8Array>;
  merkleTreeNode: (left: Uint8Array, right: Uint8Array) => Promise<Uint8Array>;
  computeAccountCommitmentV2: (fields: Record<string, unknown>) => Promise<Uint8Array>;
  encodeBloodProofReceiptV2: (fields: Record<string, unknown>) => Uint8Array;
  applyEvilRpcTamper: (
    clean: Record<string, unknown>,
    attack:
      | "none"
      | "change_lamports"
      | "change_owner"
      | "change_slot"
      | "change_tx_signature"
      | "change_blockhash"
      | "forge_leader_seal"
      | "corrupt_merkle_branch",
  ) => {
    tampered: Record<string, unknown>;
    mutatedField: string | null;
    description: string | null;
  };
  verifyProofBundle: (
    proof: Record<string, unknown>,
    options?: Record<string, unknown>,
  ) => Promise<{
    valid: boolean;
    tier: string;
    trustLevel: "trusted_pinned" | "untrusted_self_signed" | "untrusted_rejected";
    checks: VerifyCheckItem[];
    totalMs: number;
  }>;
  parseEpochAuthorityPayload: (
    epochRaw: unknown,
    statusRaw: unknown,
    errorReason?: string | null,
  ) => {
    source: "mainnet-api" | "unavailable";
    epoch: number | null;
    slot: number | null;
    latestProofSlot: number | null;
    validatorCount: number | null;
    leaderScheduleHash: string | null;
    bloodAttestPubkey: string | null;
    validatorNodePubkeys: string[];
    errorReason: string | null;
  };
  sealedSlotOf: (proof: Record<string, unknown>) => number | null;
  slotLeaderQuestion: (slot: number) => string;
  parseSlotLeader: (raw: unknown) => string | null;
  pickRecentSignature: (overview: unknown, latestProofSlot: number | null) => string | null;
  proofOutcome: (
    result: unknown,
    tampered: boolean,
    leaderPinned: boolean,
  ) => "verified" | "rejected" | "unpinned" | "failed";
  buildPinningOptionsForProof: (
    proof: Record<string, unknown>,
    authority: unknown,
    slotLeader?: string | null,
  ) => {
    options: Record<string, unknown>;
    leaderPinSource: string | null;
    leaderPubkeyBase58: string | null;
    attestPinSource: string;
    attestPubkeyBase58: string;
  };
  parseLiveProofBundle: (
    raw: unknown,
    expectedTab: "block" | "tx" | "account",
  ) => Record<string, unknown> | null;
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
// 1. @bloodclient/verify Package & /verify-rpc Real Field Tamper Lab Parity
// ---------------------------------------------------------------------------

async function buildV2TestHarnessProofs() {
  const leaderKp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const attestKp = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const leaderPub = new Uint8Array(await crypto.subtle.exportKey("raw", leaderKp.publicKey));
  const attestPub = new Uint8Array(await crypto.subtle.exportKey("raw", attestKp.publicKey));
  const leaderB58 = verifyRpcMod.encodeBase58(leaderPub);
  const attestB58 = verifyRpcMod.encodeBase58(attestPub);

  const signMsg = async (key: CryptoKey, msg: Uint8Array) => {
    const copy = new Uint8Array(new ArrayBuffer(msg.byteLength));
    copy.set(msg);
    return new Uint8Array(await crypto.subtle.sign("Ed25519", key, copy));
  };

  const writeU16LE = (b: Uint8Array, o: number, v: number) => {
    b[o] = v & 0xff;
    b[o + 1] = (v >>> 8) & 0xff;
  };
  const writeU32LE = (b: Uint8Array, o: number, v: number) => {
    b[o] = v & 0xff;
    b[o + 1] = (v >>> 8) & 0xff;
    b[o + 2] = (v >>> 16) & 0xff;
    b[o + 3] = (v >>> 24) & 0xff;
  };
  const writeU64LE = (b: Uint8Array, o: number, v: bigint) => {
    let cur = v;
    for (let i = 0; i < 8; i += 1) {
      b[o + i] = Number(cur & 0xffn);
      cur >>= 8n;
    }
  };
  const buildTreeBranch = async (leaves: Uint8Array[], idx: number) => {
    let level = leaves.slice();
    let curIdx = idx;
    const branch: Array<{ sibling: string; siblingHex: string; isRight: boolean }> = [];
    while (level.length > 1) {
      const isLeft = (curIdx & 1) === 0;
      const sibIdx = isLeft ? (curIdx + 1 < level.length ? curIdx + 1 : curIdx) : curIdx - 1;
      const sib20 = level[sibIdx].slice(0, 20);
      branch.push({
        sibling: verifyRpcMod.encodeBase58(sib20),
        siblingHex: verifyRpcMod.encodeHex(sib20),
        isRight: isLeft,
      });
      const above: Uint8Array[] = [];
      for (let i = 0; i < level.length; i += 2) {
        const l = level[i];
        const r = i + 1 < level.length ? level[i + 1] : level[i];
        above.push(await verifyRpcMod.merkleTreeNode(l, r));
      }
      level = above;
      curIdx = Math.floor(curIdx / 2);
    }
    return { root: level[0], branch };
  };

  const makeShred = (
    slot: number,
    shredIndex: number,
    flags: number,
    payload: Uint8Array,
    chained: Uint8Array,
  ) => {
    const raw = new Uint8Array(1203);
    const place = shredIndex % 32;
    raw[64] = 0x96;
    writeU64LE(raw, 65, BigInt(slot));
    writeU32LE(raw, 73, shredIndex);
    writeU16LE(raw, 77, 1);
    writeU32LE(raw, 79, shredIndex - place);
    writeU16LE(raw, 83, 1);
    raw[85] = flags;
    writeU16LE(raw, 86, 88 + payload.byteLength);
    raw.set(payload, 88);
    raw.set(chained, 1083 - 32);
    return raw;
  };

  const sealSet = async (shreds: Uint8Array[]) => {
    const leaves: Uint8Array[] = [];
    for (let i = 0; i < 32; i += 1) {
      leaves.push(await verifyRpcMod.shredLeafHash(shreds[i].subarray(64, 1083)));
    }
    for (let c = 0; c < 32; c += 1) {
      leaves.push(await verifyRpcMod.sha256(new Uint8Array([0x43, c])));
    }
    const { root } = await buildTreeBranch(leaves, 0);
    const seal = await signMsg(leaderKp.privateKey, root);
    const branches: Array<Array<{ sibling: string; siblingHex: string; isRight: boolean }>> = [];
    for (let i = 0; i < 32; i += 1) {
      const { branch } = await buildTreeBranch(leaves, i);
      shreds[i].set(seal, 0);
      for (let step = 0; step < 6; step += 1) {
        shreds[i].set(verifyRpcMod.decodeHex(branch[step].siblingHex), 1083 + step * 20);
      }
      branches.push(branch);
    }
    return { root, seal, branches };
  };

  const slot = 398_500_001;
  const parentSlot = slot - 1;
  const parentId = await verifyRpcMod.sha256(new TextEncoder().encode("parent-398500000"));
  const blockhash = await verifyRpcMod.sha256(new TextEncoder().encode("last-tick-398500001"));
  const bankHash = await verifyRpcMod.sha256(new TextEncoder().encode("bank-hash-398500001"));
  const splitTxSig = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) splitTxSig[i] = (i * 31 + 5) & 0xff;

  const fec0Shreds = Array.from({ length: 32 }, (_, i) => {
    const p = new Uint8Array(180).fill(0x11);
    if (i === 31) p.set(splitTxSig.subarray(0, 24), 156);
    return makeShred(slot, i, 0x00, p, parentId);
  });
  const fec0 = await sealSet(fec0Shreds);

  const fec1Shreds = Array.from({ length: 32 }, (_, i) => {
    const p = new Uint8Array(180).fill(0x22);
    if (i === 0) p.set(splitTxSig.subarray(24, 64), 0);
    return makeShred(slot, 32 + i, i === 31 ? 0x40 : 0x00, p, fec0.root);
  });
  const fec1 = await sealSet(fec1Shreds);

  const fec2Shreds = Array.from({ length: 32 }, (_, i) => {
    const p = new Uint8Array(56);
    if (i === 0) {
      writeU64LE(p, 0, 1n);
      writeU64LE(p, 8, 1n);
      p.set(blockhash, 16);
    }
    return makeShred(slot, 64 + i, i === 31 ? 0xc0 : 0x00, p, fec1.root);
  });
  const fec2 = await sealSet(fec2Shreds);

  const tieBuf = new Uint8Array(44);
  writeU64LE(tieBuf, 0, BigInt(parentSlot));
  tieBuf.set(parentId, 8);
  writeU32LE(tieBuf, 40, 3);
  const blockLeaves = [fec0.root, fec1.root, fec2.root, await verifyRpcMod.sha256(tieBuf)];
  const { root: blockId, branch: tickBidBranch } = await buildTreeBranch(blockLeaves, 2);
  const { branch: fec0BidBranch } = await buildTreeBranch(blockLeaves, 0);
  const { branch: fec1BidBranch } = await buildTreeBranch(blockLeaves, 1);

  const blockProof: Record<string, unknown> = {
    proofVersion: 2,
    tier: "L1_CRYPTOGRAPHIC_PROOF",
    kind: "block",
    slot,
    leader: leaderB58,
    blockId: verifyRpcMod.encodeBase58(blockId),
    lastBlockhash: verifyRpcMod.encodeBase58(blockhash),
    fecIndex: 2,
    fecRoot: verifyRpcMod.encodeBase58(fec2.root),
    fecSeal: verifyRpcMod.encodeBase58(fec2.seal),
    blockIdBranch: tickBidBranch,
    shredLeaf: {
      slot,
      fecSetIndex: 64,
      shredIndexInSet: 0,
      blockhashOffset: 104,
      shredBytesHex: verifyRpcMod.encodeHex(fec2Shreds[0]),
      shredBranch20B: fec2.branches[0],
      fecRoot: verifyRpcMod.encodeBase58(fec2.root),
      fecSeal: verifyRpcMod.encodeBase58(fec2.seal),
    },
    unverified: {
      parentSlot,
      bankHash: verifyRpcMod.encodeBase58(bankHash),
      fecCount: 3,
    },
  };

  const splitTxProof: Record<string, unknown> = {
    ...blockProof,
    kind: "tx",
    txSignature: verifyRpcMod.encodeBase58(splitTxSig),
    txShredLeaves: [
      {
        slot,
        fecSetIndex: 0,
        fecIndex: 0,
        shredIndexInSet: 31,
        shredBytesHex: verifyRpcMod.encodeHex(fec0Shreds[31]),
        shredBranch20B: fec0.branches[31],
        fecRoot: verifyRpcMod.encodeBase58(fec0.root),
        fecSeal: verifyRpcMod.encodeBase58(fec0.seal),
        blockIdBranch: fec0BidBranch,
        signatureOffsetInConcat: 156,
      },
      {
        slot,
        fecSetIndex: 32,
        fecIndex: 1,
        shredIndexInSet: 0,
        shredBytesHex: verifyRpcMod.encodeHex(fec1Shreds[0]),
        shredBranch20B: fec1.branches[0],
        fecRoot: verifyRpcMod.encodeBase58(fec1.root),
        fecSeal: verifyRpcMod.encodeBase58(fec1.seal),
        blockIdBranch: fec1BidBranch,
        signatureOffsetInConcat: 156,
      },
    ],
    unverified: {
      ...(blockProof.unverified as Record<string, unknown>),
      txIndex: 0,
      fee: 5_000,
    },
  };

  const acctPub = await verifyRpcMod.sha256(new TextEncoder().encode("live-account-pubkey"));
  const acctOwner = new Uint8Array(32);
  const acctData = new TextEncoder().encode("live-account-bytes");
  const dataSha = await verifyRpcMod.sha256(acctData);
  const accountSlot = slot - 1;
  const tsMs = 1_770_000_001_000;
  const accountHash = await verifyRpcMod.computeAccountCommitmentV2({
    pubkey: acctPub,
    slot,
    exists: true,
    accountSlot,
    lamports: 9_470_000_000,
    owner: acctOwner,
    executable: false,
    rentEpoch: "18446744073709551615",
    space: acctData.byteLength,
    dataSha256: dataSha,
    sure: true,
    stale: false,
  });
  const receiptBytes = verifyRpcMod.encodeBloodProofReceiptV2({
    pubkey: acctPub,
    slot,
    accountHash,
    sure: true,
    stale: false,
    anchorSlot: slot,
    anchorBlockId: blockId,
    anchorBankHash: bankHash,
    lastWriteSig: splitTxSig,
    timestampMs: tsMs,
  });
  const payloadHash = await verifyRpcMod.sha256(receiptBytes);
  const receiptSig = await signMsg(attestKp.privateKey, payloadHash);

  const accountProof: Record<string, unknown> = {
    proofVersion: 2,
    tier: "FRAUD_PROVABLE_ATTESTATION",
    kind: "account",
    pubkey: verifyRpcMod.encodeBase58(acctPub),
    slot,
    exists: true,
    lamports: 9_470_000_000,
    owner: verifyRpcMod.encodeBase58(acctOwner),
    executable: false,
    rentEpoch: "18446744073709551615",
    space: acctData.byteLength,
    dataSha256: verifyRpcMod.encodeBase58(dataSha),
    accountSlot,
    sure: true,
    stale: false,
    accountHash: verifyRpcMod.encodeBase58(accountHash),
    anchorSlot: slot,
    anchorBlockId: verifyRpcMod.encodeBase58(blockId),
    anchorBankHash: verifyRpcMod.encodeBase58(bankHash),
    lastWriteSig: verifyRpcMod.encodeBase58(splitTxSig),
    l1BlockAnchor: blockProof,
    receipt: {
      version: 2,
      algorithm: "Ed25519",
      attestationPubkey: attestB58,
      payloadHash: verifyRpcMod.encodeBase58(payloadHash),
      signature: verifyRpcMod.encodeBase58(receiptSig),
      timestampMs: tsMs,
    },
    unverified: {
      l1BoundaryNote: "SIMD-0215 boundary note",
      verifiedByNode: true,
    },
  };

  return {
    leaderB58,
    attestB58,
    blockProof,
    splitTxProof,
    accountProof,
    pinnedOpts: {
      trustedLeaders: [leaderB58],
      trustedAttestationPubkeys: [attestB58],
    },
  };
}

test("@bloodclient/verify SDK and VerifyRpcClient enforce fail-closed V2 verification, official mainnet key, and real-field Tamper Lab parity", async () => {
  assert.equal(
    verifyRpcMod.BLOOD_MAINNET_ATTESTATION_PUBKEY,
    "5WyFkG44zGTj5GjZbAoiKuTcDvAjuLZ78Jgmay9sKvcm",
  );
  if (verifySdk) {
    assert.equal(
      verifySdk.BLOOD_MAINNET_ATTESTATION_PUBKEY,
      "5WyFkG44zGTj5GjZbAoiKuTcDvAjuLZ78Jgmay9sKvcm",
    );
  }

  const fx = await buildV2TestHarnessProofs();

  // 1. Fail-closed default without authority pins rejects BOTH in VerifyRpcClient and @bloodclient/verify
  const uiUnpinned = await verifyRpcMod.verifyProofBundle(fx.blockProof);
  assert.equal(uiUnpinned.valid, false);
  assert.equal(uiUnpinned.trustLevel, "untrusted_rejected");
  assert.match(
    uiUnpinned.checks.find((c) => c.name === "trusted_leader_authority")?.detail ?? "",
    /UNTRUSTED_SIGNER/,
  );

  if (verifySdk) {
    const sdkUnpinned = await verifySdk.verifyBloodProof(fx.blockProof);
    assert.equal(sdkUnpinned.valid, false);
    assert.equal(sdkUnpinned.trustLevel, "untrusted_rejected");
  }

  // 2. Clean pinned Block, 2-Shred Split Tx, and Account V2 proofs pass with trusted_pinned in BOTH
  for (const [label, proof] of [
    ["block", fx.blockProof],
    ["splitTx", fx.splitTxProof],
    ["accountV2", fx.accountProof],
  ] as const) {
    const uiRes = await verifyRpcMod.verifyProofBundle(proof, fx.pinnedOpts);
    assert.equal(uiRes.valid, true, `VerifyRpcClient clean ${label} must pass`);
    assert.equal(uiRes.trustLevel, "trusted_pinned");
    if (verifySdk) {
      const sdkRes = await verifySdk.verifyBloodProof(proof, fx.pinnedOpts);
      assert.equal(sdkRes.valid, true, `@bloodclient/verify clean ${label} must pass`);
      assert.equal(sdkRes.trustLevel, "trusted_pinned");
    }
  }

  // 3. Real Tamper Lab buttons: change_lamports (+10,000 SOL), change_owner, change_slot, change_tx_signature, change_blockhash, forge_leader_seal, corrupt_merkle_branch
  const tamperCases: Array<{
    proof: Record<string, unknown>;
    attack:
      | "change_lamports"
      | "change_owner"
      | "change_slot"
      | "change_tx_signature"
      | "change_blockhash"
      | "forge_leader_seal"
      | "corrupt_merkle_branch";
    expectedCheck: string;
  }> = [
    { proof: fx.accountProof, attack: "change_lamports", expectedCheck: "account_commitment_v2" },
    { proof: fx.accountProof, attack: "change_owner", expectedCheck: "account_commitment_v2" },
    { proof: fx.accountProof, attack: "change_slot", expectedCheck: "receipt_payload_v2" },
    { proof: fx.blockProof, attack: "change_slot", expectedCheck: "shred_header_slot" },
    { proof: fx.blockProof, attack: "change_blockhash", expectedCheck: "blockhash_commitment" },
    { proof: fx.blockProof, attack: "forge_leader_seal", expectedCheck: "leader_fec_seal" },
    { proof: fx.blockProof, attack: "corrupt_merkle_branch", expectedCheck: "block_id_merkle_branch" },
    { proof: fx.splitTxProof, attack: "change_tx_signature", expectedCheck: "tx_signature_in_shred" },
  ];

  for (const tc of tamperCases) {
    const { tampered } = verifyRpcMod.applyEvilRpcTamper(tc.proof, tc.attack);
    const uiRes = await verifyRpcMod.verifyProofBundle(tampered, fx.pinnedOpts);
    assert.equal(uiRes.valid, false, `VerifyRpcClient must reject ${tc.attack}`);
    assert.equal(uiRes.trustLevel, "untrusted_rejected");
    const chk = uiRes.checks.find((c) => c.name === tc.expectedCheck);
    assert.ok(chk && chk.ok === false, `VerifyRpcClient check ${tc.expectedCheck} must fail for ${tc.attack}`);

    if (verifySdk) {
      const sdkRes = await verifySdk.verifyBloodProof(tampered, fx.pinnedOpts);
      assert.equal(sdkRes.valid, false, `@bloodclient/verify must reject ${tc.attack}`);
      assert.equal(sdkRes.trustLevel, "untrusted_rejected");
      const sdkChk = sdkRes.checks.find((c) => c.name === tc.expectedCheck);
      assert.ok(sdkChk && sdkChk.ok === false, `SDK check ${tc.expectedCheck} must fail for ${tc.attack}`);
    }
  }

  // 4. Pinning & Epoch Authority resolution never fabricates keys when unavailable and always pins BLOOD_MAINNET_ATTESTATION_PUBKEY
  const unavailableAuth = verifyRpcMod.parseEpochAuthorityPayload(null, null, "HTTP 503");
  assert.equal(unavailableAuth.source, "unavailable");
  assert.equal(unavailableAuth.bloodAttestPubkey, null);

  const liveAuth = verifyRpcMod.parseEpochAuthorityPayload(
    {
      ok: true,
      epoch: 900,
      latestProofSlot: 398_500_001,
      totalValidators: 1410,
      epochValidatorSetRoot: fx.leaderB58,
      attestationPubkey: verifyRpcMod.BLOOD_MAINNET_ATTESTATION_PUBKEY,
      validators: [{ nodePubkey: fx.leaderB58 }],
    },
    null,
  );
  assert.equal(liveAuth.source, "mainnet-api");
  const pin = verifyRpcMod.buildPinningOptionsForProof(fx.accountProof, liveAuth);
  assert.equal(pin.options.allowUntrustedSelfSigned, false);
  assert.ok(
    (pin.options.trustedAttestationPubkeys as string[]).includes(
      "5WyFkG44zGTj5GjZbAoiKuTcDvAjuLZ78Jgmay9sKvcm",
    ),
  );
  assert.ok(verifyRpcMod.buildSdkSnippet().includes("BLOOD_MAINNET_ATTESTATION_PUBKEY"));
  assert.ok(verifyRpcMod.buildSdkSnippet().includes("@bloodclient/verify"));
});

test("/verify-rpc accepts an untouched proof by the leader of its slot when the epoch has no validators, and calls only a tampered one evil", async () => {
  const fx = await buildV2TestHarnessProofs();
  const slot = fx.blockProof.slot as number;
  // What our node answers today: an epoch without validators, and the leader of any slot.
  const bare = verifyRpcMod.parseEpochAuthorityPayload(
    { ok: true, epoch: 0, latestProofSlot: slot, totalValidators: 0, validators: [], attestationPubkey: fx.attestB58 },
    null,
  );
  assert.deepEqual(bare.validatorNodePubkeys, []);
  assert.deepEqual(JSON.parse(verifyRpcMod.slotLeaderQuestion(slot)), {
    jsonrpc: "2.0",
    id: 1,
    method: "getSlotLeaders",
    params: [slot, 1],
  });
  const leader = verifyRpcMod.parseSlotLeader({ jsonrpc: "2.0", id: 1, result: [fx.leaderB58] });
  assert.equal(leader, fx.leaderB58);
  for (const none of [null, {}, { result: [] }, { result: ["not base58 0OIl"] }, { error: { code: -32000 } }]) {
    assert.equal(verifyRpcMod.parseSlotLeader(none), null);
  }

  const proofs = [
    ["block", fx.blockProof, ["change_slot", "change_blockhash", "forge_leader_seal", "corrupt_merkle_branch"]],
    ["tx", fx.splitTxProof, ["change_tx_signature", "change_slot", "forge_leader_seal"]],
    ["account", fx.accountProof, ["change_lamports", "change_owner", "change_slot", "change_blockhash", "forge_leader_seal"]],
  ] as const;
  for (const [label, proof, attacks] of proofs) {
    assert.equal(verifyRpcMod.sealedSlotOf(proof), slot, label);
    const pinned = verifyRpcMod.buildPinningOptionsForProof(proof, bare, leader);
    assert.deepEqual(pinned.options.trustedLeaders, [fx.leaderB58]);
    assert.match(pinned.leaderPinSource ?? "", new RegExp(`leader schedule of slot ${slot}`));

    const clean = await verifyRpcMod.verifyProofBundle(proof, pinned.options);
    assert.equal(clean.valid, true, `an untouched ${label} proof`);
    assert.equal(verifyRpcMod.proofOutcome(clean, false, true), "verified");
    for (const attack of attacks) {
      const { tampered } = verifyRpcMod.applyEvilRpcTamper(proof, attack);
      const seen = await verifyRpcMod.verifyProofBundle(tampered, pinned.options);
      assert.equal(verifyRpcMod.proofOutcome(seen, true, true), "rejected", `${label} ${attack}`);
    }

    // Nobody could be asked who leads the slot: the proof is not verified, but nobody has tampered with it either.
    const alone = verifyRpcMod.buildPinningOptionsForProof(proof, bare, null);
    assert.equal(alone.leaderPinSource, null);
    const unpinned = await verifyRpcMod.verifyProofBundle(proof, alone.options);
    assert.equal(unpinned.valid, false);
    assert.equal(verifyRpcMod.proofOutcome(unpinned, false, false), "unpinned", label);

    // Another leader than the one that has sealed the block: that does not add up.
    const other = verifyRpcMod.buildPinningOptionsForProof(proof, bare, fx.attestB58);
    const wrong = await verifyRpcMod.verifyProofBundle(proof, other.options);
    assert.equal(verifyRpcMod.proofOutcome(wrong, false, true), "failed", label);
  }

  // A state server from before 2b21c32 puts its own key next to a block proof. That is no part of what the block's seal
  // covers: the page keeps it as something said, and the proof itself still stands.
  const chatty = { ...fx.blockProof, attestationPubkey: fx.attestB58 };
  const { options } = verifyRpcMod.buildPinningOptionsForProof(chatty, bare, leader);
  assert.equal((await verifyRpcMod.verifyProofBundle(chatty, options)).valid, false);
  const parsed = verifyRpcMod.parseLiveProofBundle(chatty, "block");
  assert.ok(parsed);
  assert.equal((parsed.unverified as Record<string, unknown>).attestationPubkey, fx.attestB58);
  assert.equal((await verifyRpcMod.verifyProofBundle(parsed, options)).valid, true);

  // The validators of the epoch stay the first choice.
  const full = verifyRpcMod.parseEpochAuthorityPayload(
    { ok: true, epoch: 900, latestProofSlot: slot, validators: [{ nodePubkey: fx.leaderB58 }] },
    null,
  );
  const roster = verifyRpcMod.buildPinningOptionsForProof(fx.blockProof, full, fx.attestB58);
  assert.deepEqual(roster.options.trustedLeaders, [fx.leaderB58]);
  assert.match(roster.leaderPinSource ?? "", /validator roster/);
});

test("/verify-rpc opens the transaction tab with one that has a proof, and none if there is none", () => {
  const overview = { txs: [{ sig: "young", slot: 105 }, { sig: "proven", slot: 100 }, { sig: "older", slot: 90 }] };
  assert.equal(verifyRpcMod.pickRecentSignature(overview, 100), "proven");
  assert.equal(verifyRpcMod.pickRecentSignature(overview, 80), null);
  assert.equal(verifyRpcMod.pickRecentSignature(overview, null), null);
  assert.equal(verifyRpcMod.pickRecentSignature({}, 100), null);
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

  // Fallback to /v1/live + /v1/schedule MUST NOT fabricate synthetic Rotor slots
  const fb = alpenglowMod.normalizeAlpenglowSnapshot(
    null,
    { slot: 356_600_200, nodes: 1388, rtt: 12 },
    { leaders: ["Vote111111111111111111111111111111111111111"] },
  );
  assert.equal(fb.source, "live-schedule-fallback");
  assert.equal(fb.slot, 356_600_200);
  assert.equal(fb.recentSlots.length, 0);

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
          computedRoot: rootA,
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

  if (existsSync(verifyPkgPath)) {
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
  }

  // Verify honest V2 SIMD-0215 boundary, Real Tamper Lab buttons, >= 12px typography, zero forbidden UI words
  const verifySrc = readWebFile("src/components/verify-rpc/VerifyRpcClient.tsx");
  assert.ok(verifySrc.includes("/v1/proof/block/latest"));
  assert.ok(verifySrc.includes("/v1/proof/tx/"));
  assert.ok(verifySrc.includes("/v1/proof/account/"));
  assert.ok(verifySrc.includes("/v1/proof/epoch"));
  assert.ok(verifySrc.includes("/v1/status"));
  assert.ok(verifySrc.includes("L1_CRYPTOGRAPHIC_PROOF"));
  assert.ok(verifySrc.includes("FRAUD_PROVABLE_ATTESTATION"));
  assert.ok(verifySrc.includes("L1_POSEIDON_MERKLE_PROOF"));
  assert.ok(verifySrc.includes("BLOOD_ACCOUNT_STATE_V2"));
  assert.ok(verifySrc.includes("BLOOD_PROOF_RECEIPT_V2"));
  assert.ok(verifySrc.includes("5WyFkG44zGTj5GjZbAoiKuTcDvAjuLZ78Jgmay9sKvcm"));
  assert.ok(verifySrc.includes("Change lamports (+10,000 SOL)"));
  assert.ok(verifySrc.includes("Change owner"));
  assert.ok(verifySrc.includes("Change slot"));
  assert.ok(verifySrc.includes("Change tx signature"));
  assert.ok(verifySrc.includes("Change blockhash"));
  assert.ok(verifySrc.includes("Forge Leader Ed25519 Seal"));
  assert.ok(verifySrc.includes("Corrupt block_id Merkle Branch"));
  assert.ok(verifySrc.includes("Inspect SIMD-0215 AccountsLtHash Boundary"));
  assert.equal(verifySrc.includes("BLOOD_ATTEST_V1"), false, "Legacy BLOOD_ATTEST_V1 must be deleted");
  if (existsSync(verifyPkgPath)) {
    const sdkSrc = readRepoFile("packages/verify/index.ts");
    assert.equal(sdkSrc.includes("BLOOD_ATTEST_V1"), false, "Legacy BLOOD_ATTEST_V1 must be deleted from SDK");
    assert.equal(
      sdkSrc.includes("encodeAttestationReceiptPayload"),
      false,
      "Legacy encodeAttestationReceiptPayload must be deleted from SDK",
    );
  }
  const uiPart = stripComments(verifySrc.slice(verifySrc.indexOf("// --- PURE_TESTABLE_END ---")));
  assert.doesNotMatch(
    uiPart,
    /\b(not live|sample|devnet|test)\b/i,
    "VerifyRpcClient.tsx UI must contain ZERO forbidden status words (not live / sample / devnet / test)",
  );
  assert.doesNotMatch(verifySrc, /\btext-2xs\b/);
  for (const m of verifySrc.matchAll(/\btext-\[(\d+(?:\.\d+)?)px\]/g)) {
    const px = Number(m[1]);
    assert.ok(
      px >= 12,
      `VerifyRpcClient.tsx must keep all font sizes >= 12px (found text-[${m[1]}px])`,
    );
  }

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
