import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  BLOOD_MAINNET_ATTESTATION_PUBKEY,
  type BloodProofBundle,
  type BlockShredLeafInput,
  computeAccountCommitmentV2,
  computeBlockId,
  decodeBase58,
  decodeBase64,
  decodeHex,
  encodeBase58,
  encodeBase64,
  encodeBloodProofReceiptV2,
  encodeHex,
  extractBlockIdBranch,
  extractMerkleBranch,
  MERKLE_STEP_BYTES,
  merkleTreeNode,
  parseSolanaDataShred,
  PROOF_TIERS,
  sha256,
  shredLeafHash,
  SOLANA_DATA_SHRED_HEADER_LEN,
  SOLANA_DATA_SHRED_SIZE,
  SOLANA_MERKLE_SHREDS_LEAF_PREFIX,
  SOLANA_MERKLE_SHREDS_NODE_PREFIX,
  type TxShredLeafInput,
  verifyAttestationReceipt,
  verifyBlockIdBranch,
  verifyBloodProof,
  verifyLeaderFecSeal,
} from "./index.ts";

async function generateEd25519Keypair(): Promise<{
  publicKeyBytes: Uint8Array;
  publicKeyBase58: string;
  privateKey: CryptoKey;
}> {
  const kp = (await crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const rawPub = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  return {
    publicKeyBytes: rawPub,
    publicKeyBase58: encodeBase58(rawPub),
    privateKey: kp.privateKey,
  };
}

async function signEd25519(privateKey: CryptoKey, message: Uint8Array): Promise<Uint8Array> {
  const buf = new Uint8Array(new ArrayBuffer(message.byteLength));
  buf.set(message);
  const sig = await crypto.subtle.sign("Ed25519", privateKey, buf);
  return new Uint8Array(sig);
}

function flipBit(bytes: Uint8Array, byteIndex: number, bitMask = 0x01): Uint8Array {
  const copy = bytes.slice();
  copy[byteIndex] ^= bitMask;
  return copy;
}

function flipBase58Bit(b58: string, byteIndex = 0, bitMask = 0x01): string {
  return encodeBase58(flipBit(decodeBase58(b58), byteIndex, bitMask));
}

function flipHexBit(hex: string, byteIndex: number, bitMask = 0x01): string {
  return encodeHex(flipBit(decodeHex(hex), byteIndex, bitMask));
}

function writeU16LE(buf: Uint8Array, off: number, val: number): void {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
}

function writeU32LE(buf: Uint8Array, off: number, val: number): void {
  buf[off] = val & 0xff;
  buf[off + 1] = (val >>> 8) & 0xff;
  buf[off + 2] = (val >>> 16) & 0xff;
  buf[off + 3] = (val >>> 24) & 0xff;
}

function writeU64LE(buf: Uint8Array, off: number, val: bigint): void {
  let cur = val;
  for (let i = 0; i < 8; i += 1) {
    buf[off + i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
}

function toWireBranch(
  branch20B: readonly Uint8Array[],
  leafIndex: number,
): Array<{ sibling: string; siblingHex: string; isRight: boolean }> {
  let idx = leafIndex;
  return branch20B.map((sib) => {
    const isRight = (idx & 1) === 0;
    idx = Math.floor(idx / 2);
    return {
      sibling: encodeBase58(sib),
      siblingHex: encodeHex(sib),
      isRight,
    };
  });
}

/**
 * Builds a real 1203-byte Solana Chained Merkle data shred (`0x96` or `0xb6`)
 * matching `node/shred.blood::read_shred` byte-for-byte.
 */
function buildRawSolanaDataShred(opts: {
  slot: number;
  shredIndex: number;
  flags: number;
  dataPayload: Uint8Array;
  chainedRoot: Uint8Array;
  variant?: 0x96 | 0xb6;
}): Uint8Array {
  const variant = opts.variant ?? 0x96;
  const proofOff = variant === 0xb6 ? 1019 : 1083;
  const raw = new Uint8Array(SOLANA_DATA_SHRED_SIZE);
  const place = opts.shredIndex % 32;
  const fecSetIndex = opts.shredIndex - place;
  raw[64] = variant;
  writeU64LE(raw, 65, BigInt(opts.slot));
  writeU32LE(raw, 73, opts.shredIndex);
  writeU16LE(raw, 77, 1);
  writeU32LE(raw, 79, fecSetIndex);
  writeU16LE(raw, 83, 1);
  raw[85] = opts.flags;
  const end = SOLANA_DATA_SHRED_HEADER_LEN + opts.dataPayload.byteLength;
  writeU16LE(raw, 86, end);
  raw.set(opts.dataPayload, SOLANA_DATA_SHRED_HEADER_LEN);
  raw.set(opts.chainedRoot, proofOff - 32);
  return raw;
}

/**
 * Builds a full 64-leaf Solana FEC set (32 data + 32 coding leaves), signs its Merkle root
 * with the leader's Ed25519 key, populates `[0..64]` seal and `[proofOff..proofOff+120]` siblings.
 */
async function sealSolanaFecSet(
  dataShreds: Uint8Array[],
  leaderPrivateKey: CryptoKey,
  variant: 0x96 | 0xb6 = 0x96,
): Promise<{
  fecRoot: Uint8Array;
  fecSeal: Uint8Array;
  branches: Uint8Array[][];
}> {
  assert.equal(dataShreds.length, 32);
  const proofOff = variant === 0xb6 ? 1019 : 1083;
  const leaves: Uint8Array[] = [];
  for (let i = 0; i < 32; i += 1) {
    leaves.push(await shredLeafHash(dataShreds[i].subarray(64, proofOff)));
  }
  for (let c = 0; c < 32; c += 1) {
    leaves.push(await sha256(new Uint8Array([0x43, c])));
  }
  const { root: fecRoot } = await extractMerkleBranch(leaves, 0);
  const fecSeal = await signEd25519(leaderPrivateKey, fecRoot);
  const branches: Uint8Array[][] = [];
  for (let i = 0; i < 32; i += 1) {
    const { branch20B } = await extractMerkleBranch(leaves, i);
    assert.equal(branch20B.length, 6);
    dataShreds[i].set(fecSeal, 0);
    for (let step = 0; step < 6; step += 1) {
      dataShreds[i].set(branch20B[step], proofOff + step * MERKLE_STEP_BYTES);
    }
    branches.push(branch20B);
  }
  return { fecRoot, fecSeal, branches };
}

/**
 * Constructs real V2 fixtures using genuine 1203B Solana Chained Merkle data shreds across 3 FEC sets:
 * - FEC set 0 (shreds 0..31): shred 31 ends with first 28 bytes of `splitTxSig`
 * - FEC set 1 (shreds 32..63): shred 32 starts with remaining 36 bytes of `splitTxSig` AND holds `singleTxSig` at offset 80
 * - FEC set 2 (shreds 64..95): tick shred 64 embeds `lastBlockhash` at raw offset 104 (`88 + 16`)
 */
async function buildRealV2ProofSuite(variant: 0x96 | 0xb6 = 0x96) {
  const leader = await generateEd25519Keypair();
  const attestKey = await generateEd25519Keypair();
  const slot = 395_920_118;
  const parentSlot = slot - 1;
  const parentBlockId = await sha256(new TextEncoder().encode("parent-block-id-395920117"));
  const lastBlockhash = await sha256(new TextEncoder().encode("mainnet-poh-last-tick-395920118"));
  const bankHash = await sha256(new TextEncoder().encode("simd-0223-bank-hash-395920118"));

  const singleTxSig = new Uint8Array(64);
  const splitTxSig = new Uint8Array(64);
  for (let i = 0; i < 64; i += 1) {
    singleTxSig[i] = (i * 19 + 7) & 0xff;
    splitTxSig[i] = (i * 23 + 41) & 0xff;
  }

  // FEC set 0: shred 31 ends with bytes [0..28] of splitTxSig (payload length 200 -> offset 172)
  const fec0Shreds: Uint8Array[] = [];
  for (let i = 0; i < 32; i += 1) {
    const payload = new Uint8Array(200).fill(0xaa);
    if (i === 31) {
      payload.set(splitTxSig.subarray(0, 28), 172);
    }
    fec0Shreds.push(
      buildRawSolanaDataShred({
        slot,
        shredIndex: i,
        flags: 0x00,
        dataPayload: payload,
        chainedRoot: parentBlockId,
        variant,
      }),
    );
  }
  const fec0 = await sealSolanaFecSet(fec0Shreds, leader.privateKey, variant);

  // FEC set 1: shred 32 starts with bytes [28..64] of splitTxSig AND embeds singleTxSig at offset 80
  const fec1Shreds: Uint8Array[] = [];
  for (let i = 0; i < 32; i += 1) {
    const payload = new Uint8Array(220).fill(0xbb);
    if (i === 0) {
      payload.set(splitTxSig.subarray(28, 64), 0);
      payload.set(singleTxSig, 80);
    }
    fec1Shreds.push(
      buildRawSolanaDataShred({
        slot,
        shredIndex: 32 + i,
        flags: i === 31 ? 0x40 : 0x00,
        dataPayload: payload,
        chainedRoot: fec0.fecRoot,
        variant,
      }),
    );
  }
  const fec1 = await sealSolanaFecSet(fec1Shreds, leader.privateKey, variant);

  // FEC set 2: tick shred 64 embeds lastBlockhash at data offset 16 (raw offset 88 + 16 = 104)
  const fec2Shreds: Uint8Array[] = [];
  for (let i = 0; i < 32; i += 1) {
    const payload = new Uint8Array(56);
    if (i === 0) {
      writeU64LE(payload, 0, 1n);
      writeU64LE(payload, 8, 1n);
      payload.set(lastBlockhash, 16);
    }
    fec2Shreds.push(
      buildRawSolanaDataShred({
        slot,
        shredIndex: 64 + i,
        flags: i === 31 ? 0xc0 : 0x00,
        dataPayload: payload,
        chainedRoot: fec1.fecRoot,
        variant,
      }),
    );
  }
  const fec2 = await sealSolanaFecSet(fec2Shreds, leader.privateKey, variant);

  const fecRoots = [fec0.fecRoot, fec1.fecRoot, fec2.fecRoot];
  const { blockId, branch20B: tickBlockBranch } = await extractBlockIdBranch(
    fecRoots,
    parentSlot,
    parentBlockId,
    2,
  );
  const { branch20B: fec0BlockBranch } = await extractBlockIdBranch(
    fecRoots,
    parentSlot,
    parentBlockId,
    0,
  );
  const { branch20B: fec1BlockBranch } = await extractBlockIdBranch(
    fecRoots,
    parentSlot,
    parentBlockId,
    1,
  );
  assert.equal(encodeHex(blockId), encodeHex(await computeBlockId(fecRoots, parentSlot, parentBlockId)));

  const shredLeaf: BlockShredLeafInput = {
    slot,
    fecSetIndex: 64,
    shredIndexInSet: 0,
    blockhashOffset: 104,
    shredBytesHex: encodeHex(fec2Shreds[0]),
    shredBranch20B: toWireBranch(fec2.branches[0], 0),
    fecRoot: encodeBase58(fec2.fecRoot),
    fecSeal: encodeBase58(fec2.fecSeal),
  };

  const blockProof: BloodProofBundle = {
    proofVersion: 2,
    tier: PROOF_TIERS.L1_CRYPTOGRAPHIC_PROOF,
    kind: "block",
    slot,
    leader: leader.publicKeyBase58,
    blockId: encodeBase58(blockId),
    lastBlockhash: encodeBase58(lastBlockhash),
    fecIndex: 2,
    fecRoot: encodeBase58(fec2.fecRoot),
    fecSeal: encodeBase58(fec2.fecSeal),
    blockIdBranch: toWireBranch(tickBlockBranch, 2),
    shredLeaf,
    chainedRoot: encodeBase58(fec1.fecRoot),
    chainedPrevFecRoot: encodeBase58(fec1.fecRoot),
    unverified: {
      parentSlot,
      madeMs: 1_770_000_000_400,
      bankHash: encodeBase58(bankHash),
      sigCount: 2,
      fecCount: 3,
      fecSealVerified: true,
      blockIdBranchVerified: true,
      blockIdTreeMode: "shred_merkle_20_parent_tied",
      shredCount: 96,
    },
  };

  const singleTxLeaf: TxShredLeafInput = {
    slot,
    fecSetIndex: 32,
    fecIndex: 1,
    shredIndexInSet: 0,
    shredBytesHex: encodeHex(fec1Shreds[0]),
    shredBranch20B: toWireBranch(fec1.branches[0], 0),
    fecRoot: encodeBase58(fec1.fecRoot),
    fecSeal: encodeBase58(fec1.fecSeal),
    blockIdBranch: toWireBranch(fec1BlockBranch, 1),
    signatureOffsetInConcat: 80,
  };

  const singleTxProof: BloodProofBundle = {
    ...blockProof,
    kind: "tx",
    txSignature: encodeBase58(singleTxSig),
    txShredLeaves: [singleTxLeaf],
    unverified: {
      ...blockProof.unverified,
      txIndex: 1,
      txHash: encodeBase58(await sha256(singleTxSig)),
      blockTime: 1_770_000_000,
      fee: 5_000,
    },
  };

  const splitTxLeaves: TxShredLeafInput[] = [
    {
      slot,
      fecSetIndex: 0,
      fecIndex: 0,
      shredIndexInSet: 31,
      shredBytesHex: encodeHex(fec0Shreds[31]),
      shredBranch20B: toWireBranch(fec0.branches[31], 31),
      fecRoot: encodeBase58(fec0.fecRoot),
      fecSeal: encodeBase58(fec0.fecSeal),
      blockIdBranch: toWireBranch(fec0BlockBranch, 0),
      signatureOffsetInConcat: 172,
    },
    {
      slot,
      fecSetIndex: 32,
      fecIndex: 1,
      shredIndexInSet: 0,
      shredBytesHex: encodeHex(fec1Shreds[0]),
      shredBranch20B: toWireBranch(fec1.branches[0], 0),
      fecRoot: encodeBase58(fec1.fecRoot),
      fecSeal: encodeBase58(fec1.fecSeal),
      blockIdBranch: toWireBranch(fec1BlockBranch, 1),
      signatureOffsetInConcat: 172,
    },
  ];

  const splitTxProof: BloodProofBundle = {
    ...blockProof,
    kind: "tx",
    txSignature: encodeBase58(splitTxSig),
    txShredLeaves: splitTxLeaves,
    unverified: {
      ...blockProof.unverified,
      txIndex: 0,
      txHash: encodeBase58(await sha256(splitTxSig)),
      blockTime: 1_770_000_000,
      fee: 5_000,
    },
  };

  // Account Proof V2 (exists = true, lamports = 9.47 SOL, rentEpoch = u64::MAX string!)
  const accountPubkey = await sha256(new TextEncoder().encode("victim-wallet-9-47-sol"));
  const ownerPubkey = new Uint8Array(32); // System program
  const accountData = new TextEncoder().encode("spl-account-state-v2");
  const dataSha256 = await sha256(accountData);
  const accountSlot = slot - 2;
  const timestampMs = 1_770_000_001_234;
  const accountHash = await computeAccountCommitmentV2({
    pubkey: accountPubkey,
    slot,
    exists: true,
    accountSlot,
    lamports: 9_470_000_000,
    owner: ownerPubkey,
    executable: false,
    rentEpoch: "18446744073709551615",
    space: accountData.byteLength,
    dataSha256,
    sure: true,
    stale: false,
  });
  const receiptPayloadBytes = encodeBloodProofReceiptV2({
    pubkey: accountPubkey,
    slot,
    accountHash,
    sure: true,
    stale: false,
    anchorSlot: slot,
    anchorBlockId: blockId,
    anchorBankHash: bankHash,
    lastWriteSig: singleTxSig,
    timestampMs,
  });
  const payloadHash = await sha256(receiptPayloadBytes);
  const receiptSig = await signEd25519(attestKey.privateKey, payloadHash);

  const accountProof: BloodProofBundle = {
    proofVersion: 2,
    tier: PROOF_TIERS.FRAUD_PROVABLE_ATTESTATION,
    kind: "account",
    pubkey: encodeBase58(accountPubkey),
    slot,
    exists: true,
    lamports: 9_470_000_000,
    owner: encodeBase58(ownerPubkey),
    executable: false,
    rentEpoch: "18446744073709551615",
    space: accountData.byteLength,
    dataSha256: encodeBase58(dataSha256),
    accountSlot,
    sure: true,
    stale: false,
    accountHash: encodeBase58(accountHash),
    anchorSlot: slot,
    anchorBlockId: encodeBase58(blockId),
    anchorBankHash: encodeBase58(bankHash),
    lastWriteSig: encodeBase58(singleTxSig),
    l1BlockAnchor: blockProof,
    receipt: {
      version: 2,
      algorithm: "Ed25519",
      attestationPubkey: attestKey.publicKeyBase58,
      payloadHash: encodeBase58(payloadHash),
      signature: encodeBase58(receiptSig),
      timestampMs,
    },
    unverified: {
      l1BoundaryNote: "SIMD-0215 boundary note",
      lastWriteSlot: slot,
      verifiedByNode: true,
      epoch: 900,
    },
  };

  // Account Proof V2 (exists = false, anchorSlot = 0)
  const absentAccountHash = await computeAccountCommitmentV2({
    pubkey: accountPubkey,
    slot,
    exists: false,
    sure: true,
    stale: false,
  });
  const zero32 = new Uint8Array(32);
  const absentReceiptBytes = encodeBloodProofReceiptV2({
    pubkey: accountPubkey,
    slot,
    accountHash: absentAccountHash,
    sure: true,
    stale: false,
    anchorSlot: 0,
    anchorBlockId: zero32,
    anchorBankHash: zero32,
    lastWriteSig: null,
    timestampMs,
  });
  const absentPayloadHash = await sha256(absentReceiptBytes);
  const absentReceiptSig = await signEd25519(attestKey.privateKey, absentPayloadHash);
  const absentAccountProof: BloodProofBundle = {
    proofVersion: 2,
    tier: PROOF_TIERS.FRAUD_PROVABLE_ATTESTATION,
    kind: "account",
    pubkey: encodeBase58(accountPubkey),
    slot,
    exists: false,
    lamports: 0,
    owner: null,
    executable: false,
    rentEpoch: 0,
    space: 0,
    dataSha256: null,
    accountSlot: null,
    sure: true,
    stale: false,
    accountHash: encodeBase58(absentAccountHash),
    anchorSlot: 0,
    anchorBlockId: encodeBase58(zero32),
    anchorBankHash: encodeBase58(zero32),
    lastWriteSig: null,
    l1BlockAnchor: null,
    receipt: {
      version: 2,
      algorithm: "Ed25519",
      attestationPubkey: attestKey.publicKeyBase58,
      payloadHash: encodeBase58(absentPayloadHash),
      signature: encodeBase58(absentReceiptSig),
      timestampMs,
    },
    unverified: {
      l1BoundaryNote: "SIMD-0215 boundary note",
      verifiedByNode: true,
    },
  };

  return {
    leader,
    attestKey,
    slot,
    parentSlot,
    parentBlockId,
    lastBlockhash,
    bankHash,
    singleTxSig,
    splitTxSig,
    fecRoots,
    fec0,
    fec1,
    fec2,
    fec0Shreds,
    fec1Shreds,
    fec2Shreds,
    blockId,
    tickBlockBranch,
    blockProof,
    singleTxProof,
    splitTxProof,
    accountProof,
    absentAccountProof,
    pinnedOpts: {
      trustedLeaders: [leader.publicKeyBase58],
      trustedAttestationPubkeys: [attestKey.publicKeyBase58],
    },
  };
}

test("BLOOD_MAINNET_ATTESTATION_PUBKEY exports official 32-byte Ed25519 mainnet attestation key", () => {
  assert.equal(
    BLOOD_MAINNET_ATTESTATION_PUBKEY,
    "5WyFkG44zGTj5GjZbAoiKuTcDvAjuLZ78Jgmay9sKvcm",
  );
  const raw = decodeBase58(BLOOD_MAINNET_ATTESTATION_PUBKEY);
  assert.equal(raw.byteLength, 32);
  assert.equal(encodeBase58(raw), BLOOD_MAINNET_ATTESTATION_PUBKEY);
});

test("Base58, Hex, and Base64 codecs round-trip zero-prefixed keys and arbitrary byte buffers cleanly", () => {
  const zeroPrefixed = new Uint8Array([0, 0, 1, 2, 3, 255, 128, 0, 42]);
  const b58 = encodeBase58(zeroPrefixed);
  assert.ok(b58.startsWith("11"));
  assert.deepEqual(decodeBase58(b58), zeroPrefixed);

  const hex = encodeHex(zeroPrefixed);
  assert.equal(hex, "0000010203ff80002a");
  assert.deepEqual(decodeHex(`0x${hex}`), zeroPrefixed);

  const b64 = encodeBase64(zeroPrefixed);
  assert.deepEqual(decodeBase64(b64), zeroPrefixed);
});

test("merkleTreeNode enforces exact 20-byte truncation and SOLANA_MERKLE_SHREDS_NODE prefix", async () => {
  assert.equal(SOLANA_MERKLE_SHREDS_LEAF_PREFIX, "\x00SOLANA_MERKLE_SHREDS_LEAF");
  assert.equal(SOLANA_MERKLE_SHREDS_NODE_PREFIX, "\x01SOLANA_MERKLE_SHREDS_NODE");
  assert.equal(MERKLE_STEP_BYTES, 20);

  const leftA = new Uint8Array(32).fill(0x11);
  const leftB = leftA.slice();
  leftB[25] ^= 0xff;
  const right = new Uint8Array(32).fill(0x22);
  assert.deepEqual(await merkleTreeNode(leftA, right), await merkleTreeNode(leftB, right));
  assert.notDeepEqual(
    await merkleTreeNode(leftA, right),
    await merkleTreeNode(flipBit(leftA, 19), right),
  );
});

test("verifyBlockIdBranch verifies odd-sized Solana block_id trees and strictly rejects fecIndex/isRight/alias tampering", async () => {
  const fx = await buildRealV2ProofSuite();

  for (let i = 0; i < fx.fecRoots.length; i += 1) {
    const { branch20B } = await extractBlockIdBranch(
      fx.fecRoots,
      fx.parentSlot,
      fx.parentBlockId,
      i,
    );
    const wire = toWireBranch(branch20B, i);
    const ok = await verifyBlockIdBranch(fx.fecRoots[i], i, wire, fx.blockId);
    assert.equal(ok.ok, true);

    // Mutating fecIndex MUST fail even when explicit isRight booleans are present
    const badIdx = await verifyBlockIdBranch(fx.fecRoots[i], i + 1, wire, fx.blockId);
    assert.equal(badIdx.ok, false);

    // Disagreement between sibling and siblingHex MUST fail
    const badAlias = wire.map((s, idx) =>
      idx === 0 ? { ...s, sibling: flipBase58Bit(s.sibling, 0, 0x01) } : s,
    );
    const aliasRes = await verifyBlockIdBranch(fx.fecRoots[i], i, badAlias, fx.blockId);
    assert.equal(aliasRes.ok, false);
  }
});

test("verifyLeaderFecSeal and verifyAttestationReceipt verify real WebCrypto Ed25519 signatures and reject 1-bit tamper", async () => {
  const fx = await buildRealV2ProofSuite();

  const goodSeal = await verifyLeaderFecSeal(
    fx.leader.publicKeyBase58,
    encodeBase58(fx.fec2.fecRoot),
    encodeBase58(fx.fec2.fecSeal),
  );
  assert.equal(goodSeal.ok, true);
  assert.equal(
    (await verifyLeaderFecSeal(fx.leader.publicKeyBytes, fx.fec2.fecRoot, flipBit(fx.fec2.fecSeal, 0)))
      .ok,
    false,
  );
  assert.equal(
    (await verifyLeaderFecSeal(fx.leader.publicKeyBytes, flipBit(fx.fec2.fecRoot, 31), fx.fec2.fecSeal))
      .ok,
    false,
  );

  // Direct V2 receipt verification
  const acct = fx.accountProof;
  const goodRec = await verifyAttestationReceipt(
    fx.attestKey.publicKeyBase58,
    {
      pubkey: acct.pubkey!,
      slot: acct.slot,
      accountHash: acct.accountHash!,
      sure: acct.sure!,
      stale: acct.stale!,
      anchorSlot: acct.anchorSlot!,
      anchorBlockId: acct.anchorBlockId!,
      anchorBankHash: acct.anchorBankHash!,
      lastWriteSig: acct.lastWriteSig!,
      timestampMs: acct.receipt!.timestampMs,
    },
    acct.receipt!.signature!,
  );
  assert.equal(goodRec.ok, true);
});

test("AUTOMATED FIELD-MUTATION LOOP: 100% of top-level & nested receipt fields on Account Proof V2 (exists=true & exists=false) reject tampering", async () => {
  const fx = await buildRealV2ProofSuite();

  // Baseline valid Account Proof V2 passes with trusted_pinned
  const cleanRes = await verifyBloodProof(fx.accountProof, fx.pinnedOpts);
  assert.equal(cleanRes.valid, true, JSON.stringify(cleanRes.checks));
  assert.equal(cleanRes.tier, PROOF_TIERS.FRAUD_PROVABLE_ATTESTATION);
  assert.equal(cleanRes.trustLevel, "trusted_pinned");

  // Mutating fields strictly inside `unverified` MUST NOT break validity
  const unverifiedMutated: BloodProofBundle = structuredClone(fx.accountProof);
  unverifiedMutated.unverified = {
    l1BoundaryNote: "modified note",
    lastWriteSlot: 999999,
    verifiedByNode: false,
    extraDiagnostic: "ignored",
  };
  assert.equal((await verifyBloodProof(unverifiedMutated, fx.pinnedOpts)).valid, true);

  // Automated loop over EVERY SINGLE TOP-LEVEL FIELD outside `unverified`
  const topKeys = Object.keys(fx.accountProof).filter((k) => k !== "unverified");
  assert.equal(topKeys.length, 22, `Expected 22 signed top-level fields on Account Proof V2, got ${topKeys.join(", ")}`);

  const mutations: Record<string, (clone: Record<string, unknown>) => void> = {
    proofVersion: (c) => { c.proofVersion = 1; },
    tier: (c) => { c.tier = PROOF_TIERS.L1_CRYPTOGRAPHIC_PROOF; },
    kind: (c) => { c.kind = "block"; },
    pubkey: (c) => { c.pubkey = flipBase58Bit(c.pubkey as string, 0); },
    slot: (c) => { c.slot = (c.slot as number) + 1; },
    exists: (c) => { c.exists = false; },
    lamports: (c) => { c.lamports = 9_999_999_000_000_000; }, // 9.47 SOL -> 9,999,999 SOL!
    owner: (c) => { c.owner = flipBase58Bit(c.owner as string, 0); },
    executable: (c) => { c.executable = true; },
    rentEpoch: (c) => { c.rentEpoch = "18446744073709551614"; },
    space: (c) => { c.space = (c.space as number) + 1; },
    dataSha256: (c) => { c.dataSha256 = flipBase58Bit(c.dataSha256 as string, 0); },
    accountSlot: (c) => { c.accountSlot = (c.accountSlot as number) + 1; },
    sure: (c) => { c.sure = false; },
    stale: (c) => { c.stale = true; },
    accountHash: (c) => { c.accountHash = flipBase58Bit(c.accountHash as string, 0); },
    anchorSlot: (c) => { c.anchorSlot = (c.anchorSlot as number) + 1; },
    anchorBlockId: (c) => { c.anchorBlockId = flipBase58Bit(c.anchorBlockId as string, 0); },
    anchorBankHash: (c) => { c.anchorBankHash = flipBase58Bit(c.anchorBankHash as string, 0); },
    lastWriteSig: (c) => { c.lastWriteSig = flipBase58Bit(c.lastWriteSig as string, 0); },
    l1BlockAnchor: (c) => { c.l1BlockAnchor = null; },
    receipt: (c) => {
      const r = c.receipt as Record<string, unknown>;
      r.signature = flipBase58Bit(r.signature as string, 63);
    },
  };

  let testedAccountFields = 0;
  for (const key of topKeys) {
    assert.ok(mutations[key], `Missing mutation handler for Account Proof V2 top-level key "${key}"`);
    const clone = structuredClone(fx.accountProof) as unknown as Record<string, unknown>;
    mutations[key](clone);
    const res = await verifyBloodProof(clone as unknown as BloodProofBundle, fx.pinnedOpts);
    assert.equal(
      res.valid,
      false,
      `Mutating Account Proof V2 top-level key "${key}" MUST return valid: false`,
    );
    assert.equal(res.trustLevel, "untrusted_rejected");
    testedAccountFields += 1;
  }
  assert.equal(testedAccountFields, 22);

  // Also mutate EVERY nested key inside `receipt`
  const receiptKeys = Object.keys(fx.accountProof.receipt!);
  const receiptMutations: Record<string, (r: Record<string, unknown>) => void> = {
    version: (r) => { r.version = 1; },
    algorithm: (r) => { r.algorithm = "Secp256k1"; },
    attestationPubkey: (r) => { r.attestationPubkey = flipBase58Bit(r.attestationPubkey as string, 0); },
    payloadHash: (r) => { r.payloadHash = flipBase58Bit(r.payloadHash as string, 0); },
    signature: (r) => { r.signature = flipBase58Bit(r.signature as string, 0); },
    timestampMs: (r) => { r.timestampMs = (r.timestampMs as number) + 1; },
  };
  for (const rKey of receiptKeys) {
    const clone = structuredClone(fx.accountProof);
    receiptMutations[rKey](clone.receipt as unknown as Record<string, unknown>);
    const res = await verifyBloodProof(clone, fx.pinnedOpts);
    assert.equal(res.valid, false, `Mutating receipt.${rKey} MUST return valid: false`);
  }

  // Injecting an unknown top-level field MUST be rejected
  const withUnknown = {
    ...structuredClone(fx.accountProof),
    spoofedNote: "attacker injected top-level field",
  };
  const unkRes = await verifyBloodProof(withUnknown as unknown as BloodProofBundle, fx.pinnedOpts);
  assert.equal(unkRes.valid, false);
  assert.match(
    unkRes.checks.find((c) => c.name === "strict_field_binding")?.detail ?? "",
    /UNKNOWN_UNSIGNED_FIELD/,
  );

  // Absent account (`exists: false`, `anchorSlot: 0`) passes clean and rejects mutating sure/stale/lamports/owner/slot
  const cleanAbsent = await verifyBloodProof(fx.absentAccountProof, fx.pinnedOpts);
  assert.equal(cleanAbsent.valid, true, JSON.stringify(cleanAbsent.checks));
  for (const [label, fn] of [
    ["sure", (c: Record<string, unknown>) => { c.sure = false; }],
    ["stale", (c: Record<string, unknown>) => { c.stale = true; }],
    ["lamports", (c: Record<string, unknown>) => { c.lamports = 1; }],
    ["owner", (c: Record<string, unknown>) => { c.owner = encodeBase58(new Uint8Array(32)); }],
    ["rentEpoch", (c: Record<string, unknown>) => { c.rentEpoch = 1; }],
    ["space", (c: Record<string, unknown>) => { c.space = 1; }],
    ["accountSlot", (c: Record<string, unknown>) => { c.accountSlot = fx.slot; }],
    ["lastWriteSig", (c: Record<string, unknown>) => { c.lastWriteSig = encodeBase58(fx.singleTxSig); }],
  ] as const) {
    const clone = structuredClone(fx.absentAccountProof) as unknown as Record<string, unknown>;
    fn(clone);
    const res = await verifyBloodProof(clone as unknown as BloodProofBundle, fx.pinnedOpts);
    assert.equal(res.valid, false, `Mutating absent account field "${label}" MUST fail`);
  }
});

test("AUTOMATED FIELD-MUTATION LOOP: 100% of top-level & shredLeaf fields on Tier-1 Block Proof reject tampering (and missing shredLeaf fails closed)", async () => {
  const fx = await buildRealV2ProofSuite();

  const cleanRes = await verifyBloodProof(fx.blockProof, fx.pinnedOpts);
  assert.equal(cleanRes.valid, true, JSON.stringify(cleanRes.checks));
  assert.equal(cleanRes.tier, PROOF_TIERS.L1_CRYPTOGRAPHIC_PROOF);
  assert.equal(cleanRes.trustLevel, "trusted_pinned");

  // Mutating `unverified` is isolated and keeps proof valid
  const unvClone = structuredClone(fx.blockProof);
  unvClone.unverified = { bankHash: "anything", parentSlot: 0 };
  assert.equal((await verifyBloodProof(unvClone, fx.pinnedOpts)).valid, true);

  // Missing `shredLeaf` MUST fail closed with MISSING_SHRED_LEAF
  const missingShred = structuredClone(fx.blockProof);
  delete missingShred.shredLeaf;
  const missingRes = await verifyBloodProof(missingShred, fx.pinnedOpts);
  assert.equal(missingRes.valid, false);
  assert.match(
    missingRes.checks.find((c) => c.name === "shred_leaf_commitment")?.detail ?? "",
    /MISSING_SHRED_LEAF/,
  );

  // Automated loop over EVERY SINGLE TOP-LEVEL KEY outside `unverified`
  const topKeys = Object.keys(fx.blockProof).filter((k) => k !== "unverified");
  assert.equal(topKeys.length, 14, `Expected 14 signed top-level fields on Block Proof, got ${topKeys.join(", ")}`);

  const mutations: Record<string, (c: Record<string, unknown>) => void> = {
    proofVersion: (c) => { c.proofVersion = 1; },
    tier: (c) => { c.tier = PROOF_TIERS.FRAUD_PROVABLE_ATTESTATION; },
    kind: (c) => { c.kind = "tx"; },
    slot: (c) => { c.slot = (c.slot as number) + 1; },
    leader: (c) => { c.leader = flipBase58Bit(c.leader as string, 0); },
    blockId: (c) => { c.blockId = flipBase58Bit(c.blockId as string, 0); },
    lastBlockhash: (c) => { c.lastBlockhash = flipBase58Bit(c.lastBlockhash as string, 12, 0x04); },
    fecIndex: (c) => { c.fecIndex = 0; },
    fecRoot: (c) => { c.fecRoot = flipBase58Bit(c.fecRoot as string, 0); },
    fecSeal: (c) => { c.fecSeal = flipBase58Bit(c.fecSeal as string, 42, 0x02); },
    blockIdBranch: (c) => {
      const br = c.blockIdBranch as Array<{ sibling: string; siblingHex: string; isRight: boolean }>;
      br[0].siblingHex = flipHexBit(br[0].siblingHex, 5, 0x10);
      br[0].sibling = encodeBase58(decodeHex(br[0].siblingHex));
    },
    shredLeaf: (c) => {
      const sl = c.shredLeaf as Record<string, unknown>;
      sl.shredBytesHex = flipHexBit(sl.shredBytesHex as string, 110, 0x01);
    },
    chainedRoot: (c) => { c.chainedRoot = flipBase58Bit(c.chainedRoot as string, 0); },
    chainedPrevFecRoot: (c) => { c.chainedPrevFecRoot = flipBase58Bit(c.chainedPrevFecRoot as string, 0); },
  };

  for (const key of topKeys) {
    assert.ok(mutations[key], `Missing mutation handler for Block Proof top-level key "${key}"`);
    const clone = structuredClone(fx.blockProof) as unknown as Record<string, unknown>;
    mutations[key](clone);
    const res = await verifyBloodProof(clone as unknown as BloodProofBundle, fx.pinnedOpts);
    assert.equal(
      res.valid,
      false,
      `Mutating Block Proof top-level key "${key}" MUST return valid: false`,
    );
    assert.equal(res.trustLevel, "untrusted_rejected");
  }

  // Also mutate EVERY nested key inside `shredLeaf`
  const slKeys = Object.keys(fx.blockProof.shredLeaf!);
  const slMutations: Record<string, (sl: Record<string, unknown>) => void> = {
    slot: (sl) => { sl.slot = (sl.slot as number) + 1; },
    fecSetIndex: (sl) => { sl.fecSetIndex = 0; },
    shredIndexInSet: (sl) => { sl.shredIndexInSet = 1; },
    blockhashOffset: (sl) => { sl.blockhashOffset = 105; },
    shredBytesHex: (sl) => { sl.shredBytesHex = flipHexBit(sl.shredBytesHex as string, 70, 0x01); },
    shredBranch20B: (sl) => {
      const br = sl.shredBranch20B as Array<{ sibling: string; siblingHex: string; isRight: boolean }>;
      br[0].siblingHex = flipHexBit(br[0].siblingHex, 0, 0x01);
      br[0].sibling = encodeBase58(decodeHex(br[0].siblingHex));
    },
    fecRoot: (sl) => { sl.fecRoot = flipBase58Bit(sl.fecRoot as string, 0); },
    fecSeal: (sl) => { sl.fecSeal = flipBase58Bit(sl.fecSeal as string, 0); },
  };
  for (const slKey of slKeys) {
    const clone = structuredClone(fx.blockProof);
    slMutations[slKey](clone.shredLeaf as unknown as Record<string, unknown>);
    const res = await verifyBloodProof(clone, fx.pinnedOpts);
    assert.equal(res.valid, false, `Mutating shredLeaf.${slKey} MUST return valid: false`);
  }

  // Also verify Base64 shred transport and resigned `0xb6` shreds work cleanly
  const b64Clone = structuredClone(fx.blockProof);
  const rawTickBytes = decodeHex(b64Clone.shredLeaf!.shredBytesHex!);
  delete b64Clone.shredLeaf!.shredBytesHex;
  b64Clone.shredLeaf!.shredBytesBase64 = encodeBase64(rawTickBytes);
  assert.equal((await verifyBloodProof(b64Clone, fx.pinnedOpts)).valid, true);

  const resignedFx = await buildRealV2ProofSuite(0xb6);
  const resignedParsed = parseSolanaDataShred(resignedFx.fec2Shreds[0]);
  assert.equal(resignedParsed.variant, 0xb6);
  assert.equal(resignedParsed.proofOff, 1019);
  assert.equal((await verifyBloodProof(resignedFx.blockProof, resignedFx.pinnedOpts)).valid, true);
});

test("AUTOMATED FIELD-MUTATION LOOP: 100% of top-level & nested fields on 1-shred AND 2-shred split Tx Proofs reject tampering", async () => {
  const fx = await buildRealV2ProofSuite();

  // 1. Clean 1-shred and 2-shred split Tx proofs pass with trusted_pinned
  const singleRes = await verifyBloodProof(fx.singleTxProof, fx.pinnedOpts);
  assert.equal(singleRes.valid, true, JSON.stringify(singleRes.checks));
  assert.equal(singleRes.trustLevel, "trusted_pinned");

  const splitRes = await verifyBloodProof(fx.splitTxProof, fx.pinnedOpts);
  assert.equal(splitRes.valid, true, JSON.stringify(splitRes.checks));
  assert.equal(splitRes.trustLevel, "trusted_pinned");
  assert.ok(splitRes.checks.some((c) => c.name === "tx_signature_in_shred" && c.ok));

  // 2. Missing txShredLeaves MUST fail closed with MISSING_TX_SHRED_LEAF
  const missingTxLeaves = structuredClone(fx.splitTxProof);
  delete missingTxLeaves.txShredLeaves;
  const missTxRes = await verifyBloodProof(missingTxLeaves, fx.pinnedOpts);
  assert.equal(missTxRes.valid, false);
  assert.match(
    missTxRes.checks.find((c) => c.name === "tx_signature_in_shred")?.detail ?? "",
    /MISSING_TX_SHRED_LEAF/,
  );

  // 3. Automated loop over EVERY SINGLE TOP-LEVEL KEY outside `unverified` on 2-shred split Tx Proof
  const topKeys = Object.keys(fx.splitTxProof).filter((k) => k !== "unverified");
  assert.equal(topKeys.length, 16, `Expected 16 signed top-level fields on Tx Proof, got ${topKeys.join(", ")}`);

  const mutations: Record<string, (c: Record<string, unknown>) => void> = {
    proofVersion: (c) => { c.proofVersion = 3; },
    tier: (c) => { c.tier = PROOF_TIERS.FRAUD_PROVABLE_ATTESTATION; },
    kind: (c) => { c.kind = "block"; }, // block does not allow txSignature / txShredLeaves!
    slot: (c) => { c.slot = (c.slot as number) + 1; },
    leader: (c) => { c.leader = flipBase58Bit(c.leader as string, 0); },
    blockId: (c) => { c.blockId = flipBase58Bit(c.blockId as string, 0); },
    lastBlockhash: (c) => { c.lastBlockhash = flipBase58Bit(c.lastBlockhash as string, 0); },
    fecIndex: (c) => { c.fecIndex = 0; },
    fecRoot: (c) => { c.fecRoot = flipBase58Bit(c.fecRoot as string, 0); },
    fecSeal: (c) => { c.fecSeal = flipBase58Bit(c.fecSeal as string, 0); },
    blockIdBranch: (c) => {
      const br = c.blockIdBranch as Array<{ sibling: string; siblingHex: string; isRight: boolean }>;
      br[0].siblingHex = flipHexBit(br[0].siblingHex, 0, 0x01);
      br[0].sibling = encodeBase58(decodeHex(br[0].siblingHex));
    },
    shredLeaf: (c) => { c.shredLeaf = undefined; },
    chainedRoot: (c) => { c.chainedRoot = flipBase58Bit(c.chainedRoot as string, 0); },
    chainedPrevFecRoot: (c) => { c.chainedPrevFecRoot = flipBase58Bit(c.chainedPrevFecRoot as string, 0); },
    txSignature: (c) => { c.txSignature = flipBase58Bit(c.txSignature as string, 0); },
    txShredLeaves: (c) => {
      const arr = c.txShredLeaves as Array<Record<string, unknown>>;
      arr[1].signatureOffsetInConcat = (arr[1].signatureOffsetInConcat as number) + 1;
    },
  };

  for (const key of topKeys) {
    assert.ok(mutations[key], `Missing mutation handler for Tx Proof top-level key "${key}"`);
    const clone = structuredClone(fx.splitTxProof) as unknown as Record<string, unknown>;
    mutations[key](clone);
    const res = await verifyBloodProof(clone as unknown as BloodProofBundle, fx.pinnedOpts);
    assert.equal(
      res.valid,
      false,
      `Mutating Split Tx Proof top-level key "${key}" MUST return valid: false`,
    );
    assert.equal(res.trustLevel, "untrusted_rejected");
  }

  // 4. Mutate EVERY nested field inside BOTH `txShredLeaves[0]` and `txShredLeaves[1]`
  const txLeafKeys = Object.keys(fx.splitTxProof.txShredLeaves![0]);
  const txLeafMutations: Record<string, (leaf: Record<string, unknown>) => void> = {
    slot: (l) => { l.slot = (l.slot as number) + 1; },
    fecSetIndex: (l) => { l.fecSetIndex = 999; },
    fecIndex: (l) => { l.fecIndex = 2; },
    shredIndexInSet: (l) => { l.shredIndexInSet = 15; },
    shredBytesHex: (l) => { l.shredBytesHex = flipHexBit(l.shredBytesHex as string, 95, 0x01); },
    shredBranch20B: (l) => {
      const br = l.shredBranch20B as Array<{ sibling: string; siblingHex: string; isRight: boolean }>;
      br[0].siblingHex = flipHexBit(br[0].siblingHex, 0, 0x01);
      br[0].sibling = encodeBase58(decodeHex(br[0].siblingHex));
    },
    fecRoot: (l) => { l.fecRoot = flipBase58Bit(l.fecRoot as string, 0); },
    fecSeal: (l) => { l.fecSeal = flipBase58Bit(l.fecSeal as string, 0); },
    blockIdBranch: (l) => {
      const br = l.blockIdBranch as Array<{ sibling: string; siblingHex: string; isRight: boolean }>;
      br[0].siblingHex = flipHexBit(br[0].siblingHex, 0, 0x01);
      br[0].sibling = encodeBase58(decodeHex(br[0].siblingHex));
    },
    signatureOffsetInConcat: (l) => { l.signatureOffsetInConcat = 0; },
  };
  for (const idx of [0, 1] as const) {
    for (const k of txLeafKeys) {
      const clone = structuredClone(fx.splitTxProof);
      txLeafMutations[k](clone.txShredLeaves![idx] as unknown as Record<string, unknown>);
      const res = await verifyBloodProof(clone, fx.pinnedOpts);
      assert.equal(res.valid, false, `Mutating txShredLeaves[${idx}].${k} MUST fail`);
    }
  }

  // 5. Reversing shred order (non-consecutive indices 32 then 31) MUST be rejected
  const reversedSplit = structuredClone(fx.splitTxProof);
  reversedSplit.txShredLeaves = [
    reversedSplit.txShredLeaves![1],
    reversedSplit.txShredLeaves![0],
  ];
  assert.equal((await verifyBloodProof(reversedSplit, fx.pinnedOpts)).valid, false);
});

test("SECURITY: fail-closed authority pinning, epoch root pinning, and 09a6eca opaque proof rejection", async () => {
  const fx = await buildRealV2ProofSuite();
  const rogue = await generateEd25519Keypair();

  // 1. Default options (no pins) MUST reject with UNTRUSTED_SIGNER
  const unpinnedBlk = await verifyBloodProof(fx.blockProof);
  assert.equal(unpinnedBlk.valid, false);
  assert.equal(unpinnedBlk.trustLevel, "untrusted_rejected");
  assert.match(
    unpinnedBlk.checks.find((c) => c.name === "trusted_leader_authority")?.detail ?? "",
    /UNTRUSTED_SIGNER/,
  );

  // 2. Wrong leader pin MUST reject
  const wrongLeaderRes = await verifyBloodProof(fx.blockProof, {
    trustedLeaders: [rogue.publicKeyBase58],
  });
  assert.equal(wrongLeaderRes.valid, false);
  assert.equal(wrongLeaderRes.trustLevel, "untrusted_rejected");

  // 3. Explicit allowUntrustedSelfSigned marks trustLevel = untrusted_self_signed
  const selfSigned = await verifyBloodProof(fx.blockProof, { allowUntrustedSelfSigned: true });
  assert.equal(selfSigned.valid, true);
  assert.equal(selfSigned.trustLevel, "untrusted_self_signed");

  // 4. Account proof with wrong attestation key pin MUST reject
  const wrongAttest = await verifyBloodProof(fx.accountProof, {
    trustedLeaders: [fx.leader.publicKeyBase58],
    trustedAttestationPubkeys: [rogue.publicKeyBase58],
  });
  assert.equal(wrongAttest.valid, false);
  assert.equal(wrongAttest.trustLevel, "untrusted_rejected");
  assert.match(
    wrongAttest.checks.find((c) => c.name === "trusted_attestation_authority")?.detail ?? "",
    /UNTRUSTED_SIGNER/,
  );

  // 5. Epoch validator set root pinning works when pinned and fails when mutated or unpinned
  const epochLeaves = [
    await sha256(fx.leader.publicKeyBytes),
    await sha256(rogue.publicKeyBytes),
  ];
  const { root: realEpochRoot, branch20B: epochBranch } = await extractMerkleBranch(epochLeaves, 0);
  const withEpoch: BloodProofBundle = {
    ...structuredClone(fx.blockProof),
    epochValidatorSetRoot: encodeBase58(realEpochRoot),
    epochInclusionProof: {
      leafHash: epochLeaves[0],
      leafIndex: 0,
      branch20B: epochBranch,
    },
  };
  const validEpoch = await verifyBloodProof(withEpoch, {
    ...fx.pinnedOpts,
    trustedEpochValidatorSetRoot: encodeBase58(realEpochRoot),
  });
  assert.equal(validEpoch.valid, true);
  assert.equal(validEpoch.trustLevel, "trusted_pinned");

  // Unpinned top-level epochValidatorSetRoot MUST fail (cannot leave top-level field unbound)
  const unpinnedEpoch = await verifyBloodProof(withEpoch, fx.pinnedOpts);
  assert.equal(unpinnedEpoch.valid, false);

  // Mutated epochValidatorSetRoot MUST fail
  const badEpoch = await verifyBloodProof(
    { ...withEpoch, epochValidatorSetRoot: encodeBase58(flipBit(realEpochRoot, 0)) },
    { ...fx.pinnedOpts, trustedEpochValidatorSetRoot: encodeBase58(realEpochRoot) },
  );
  assert.equal(badEpoch.valid, false);

  // 6. Legacy 09a6eca opaque wire proofs (mutated lamports 9.47->9,999,999 SOL, missing shredLeaf) MUST fail
  const opaquePayloadHash = await sha256(new TextEncoder().encode("09a6eca-opaque-receipt-hash"));
  const opaqueSig = await signEd25519(fx.attestKey.privateKey, opaquePayloadHash);
  const legacyTamperedAccount = {
    kind: "account",
    slot: fx.slot + 999,
    pubkey: encodeBase58(await sha256(new TextEncoder().encode("victim-wallet"))),
    exists: true,
    lamports: 9_999_999_000_000_000,
    owner: encodeBase58(new Uint8Array(32).fill(0x55)),
    executable: false,
    space: 0,
    sure: false,
    stale: true,
    receipt: {
      attestationPubkey: fx.attestKey.publicKeyBase58,
      payloadHash: encodeBase58(opaquePayloadHash),
      signature: encodeBase58(opaqueSig),
    },
  };
  assert.equal(
    (await verifyBloodProof(legacyTamperedAccount as unknown as BloodProofBundle, fx.pinnedOpts))
      .valid,
    false,
  );

  // 7. Unknown proof kind MUST never pass
  const emptyRes = await verifyBloodProof(
    { kind: "unknown_kind" as unknown as BloodProofBundle["kind"], slot: 0 },
    { allowUntrustedSelfSigned: true },
  );
  assert.equal(emptyRes.valid, false);
  assert.equal(emptyRes.trustLevel, "untrusted_rejected");
});

test("CROSS-LANGUAGE PARITY: BLOOD_ACCOUNT_STATE_V2 and BLOOD_PROOF_RECEIPT_V2 match state/src/proof.rs bit-for-bit", async () => {
  const pubkey = new Uint8Array(32).fill(0x01);
  const owner = new Uint8Array(32).fill(0x02);
  const dataSha = await sha256(new TextEncoder().encode("blood-v2-vector"));
  const acctHash = await computeAccountCommitmentV2({
    pubkey,
    slot: 350_000_120,
    exists: true,
    accountSlot: 350_000_100,
    lamports: 9_470_000_000,
    owner,
    executable: false,
    rentEpoch: 7,
    space: 15,
    dataSha256: dataSha,
    sure: true,
    stale: false,
  });
  const receiptBytes = encodeBloodProofReceiptV2({
    pubkey,
    slot: 350_000_120,
    accountHash: acctHash,
    sure: true,
    stale: false,
    anchorSlot: 350_000_120,
    anchorBlockId: new Uint8Array(32).fill(0x03),
    anchorBankHash: new Uint8Array(32).fill(0x04),
    lastWriteSig: new Uint8Array(64).fill(0x05),
    timestampMs: 1_760_000_000_000,
  });
  assert.equal(receiptBytes.byteLength, 241);
  assert.equal(
    encodeHex(acctHash),
    "8aee48429f9a9b76ff1e820b3dbe56d75e8c7ec55c79b192c42e7fd0f0f9b92c",
  );
  assert.equal(
    encodeHex(await sha256(receiptBytes)),
    "61e805d7cad0e707af112381ef70a3a6fb0c76326ba8d99c0e3fc170bdb19182",
  );
});

test("CROSS-LANGUAGE PROOFS: what state/src/http.rs serves at /v1/proof/* holds with the served authorities pinned", async () => {
  const file = new URL("./fixtures/served-proofs.json", import.meta.url);
  const { epoch, ...proofs } = JSON.parse(await readFile(file, "utf8"));
  const trustedLeaders: string[] = epoch.validators.map((v: { nodePubkey: string }) => v.nodePubkey);
  const trustedAttestationPubkeys = [epoch.attestationPubkey];
  assert.deepEqual(Object.keys(proofs), [
    "account",
    "block",
    "noAccount",
    "splitTransaction",
    "transaction",
  ]);

  for (const [name, proof] of Object.entries<BloodProofBundle>(proofs)) {
    const verdict = await verifyBloodProof(proof, { trustedLeaders, trustedAttestationPubkeys });
    assert.deepEqual(verdict.checks.filter((c) => !c.ok), [], name);
    assert.equal(verdict.valid, true, name);
    assert.equal(verdict.trustLevel, "trusted_pinned", name);

    // Pinned to everybody but the leader of the slot, it is refused.
    const others = trustedLeaders.filter((key) => key !== (proof.l1BlockAnchor ?? proof).leader);
    assert.equal(others.length, trustedLeaders.length - 1, name);
    const refused = await verifyBloodProof(proof, {
      trustedLeaders: others,
      trustedAttestationPubkeys,
    });
    assert.equal(refused.valid, false, name);
    assert.equal(refused.trustLevel, "untrusted_rejected", name);
  }
  assert.equal(proofs.splitTransaction.txShredLeaves.length, 2);
  assert.equal(proofs.account.lamports, "12345678901234567");
  assert.equal(proofs.noAccount.exists, false);
});
