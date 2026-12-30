import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mock, test } from "node:test";
import {
  BLOOD_MAINNET_ATTESTATION_PUBKEY,
  type BloodProofBundle,
  type BloodProofVerificationResult,
  computeAccountCommitmentV2,
  computeBlockId,
  computeCompressedAccountHash,
  decodeBase58,
  decodeBase64,
  decodeHex,
  encodeBase58,
  encodeBase64,
  encodeBloodProofReceiptV2,
  encodeHex,
  type EntrySetInput,
  type ExpectedAnswer,
  extractBlockIdBranch,
  extractMerkleBranch,
  keccak256,
  MERKLE_STEP_BYTES,
  merkleTreeNode,
  parseSolanaDataShred,
  parseSolanaTransaction,
  poseidonHash,
  PROOF_TIERS,
  readStateTreeRoots,
  sha256,
  shredLeafHash,
  SOLANA_DATA_SHRED_HEADER_LEN,
  SOLANA_DATA_SHRED_SIZE,
  SOLANA_MERKLE_SHREDS_LEAF_PREFIX,
  SOLANA_MERKLE_SHREDS_NODE_PREFIX,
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

function u64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  writeU64LE(out, 0, BigInt(value));
  return out;
}

function text(words: string): Uint8Array {
  return new TextEncoder().encode(words);
}

type Signer = Awaited<ReturnType<typeof generateEd25519Keypair>>;

interface SignedTransaction {
  bytes: Uint8Array;
  /** Its first signature. */
  id: Uint8Array;
  signatures: Uint8Array[];
}

/** A transaction with one instruction that carries `data`, really signed by all of `signers`. */
async function signTransaction(
  format: "legacy" | "v0" | "v1",
  signers: Signer[],
  data: Uint8Array,
): Promise<SignedTransaction> {
  const count = signers.length;
  const program = await sha256(text("some-program"));
  const keys = Buffer.concat([...signers.map((signer) => signer.publicKeyBytes), program]);
  const recentBlockhash = await sha256(text("recent-blockhash"));
  const shortLength = (value: number) => (value < 0x80 ? [value] : [(value & 0x7f) | 0x80, value >>> 7]);
  let message: Uint8Array;
  if (format === "v1") {
    const settings = [0x1f, 0, 0, 0];
    message = Buffer.concat([
      Buffer.from([0x81, count, 0, 1, ...settings]),
      recentBlockhash,
      Buffer.from([1, count + 1]),
      keys,
      new Uint8Array(5 * 4),
      Buffer.from([count, 1, data.byteLength & 0xff, data.byteLength >>> 8]),
      Buffer.from([0]),
      data,
    ]);
  } else {
    message = Buffer.concat([
      Buffer.from([...(format === "v0" ? [0x80] : []), count, 0, 1, count + 1]),
      keys,
      recentBlockhash,
      Buffer.from([1, count, 1, 0, ...shortLength(data.byteLength)]),
      data,
      ...(format === "v0" ? [Buffer.from([1]), await sha256(text("table")), Buffer.from([2, 5, 6, 1, 7])] : []),
    ]);
  }
  const signatures = await Promise.all(signers.map((signer) => signEd25519(signer.privateKey, message)));
  const bytes =
    format === "v1"
      ? Buffer.concat([message, ...signatures])
      : Buffer.concat([Buffer.from([count]), ...signatures, message]);
  return { bytes: new Uint8Array(bytes), id: signatures[0], signatures };
}

/** An entry batch: how many entries, then each with one hash and its transactions. */
function entryBatch(...entries: SignedTransaction[][]): Uint8Array {
  const parts = entries.map((transactions, i) =>
    Buffer.concat([
      u64(1),
      new Uint8Array(32).fill(i + 1),
      u64(transactions.length),
      ...transactions.map((transaction) => transaction.bytes),
    ]),
  );
  return new Uint8Array(Buffer.concat([u64(entries.length), ...parts]));
}

/** What a block begins with and what comes before its closing tick: a batch without entries. */
function blockMarker(name: string): Uint8Array {
  return new Uint8Array(Buffer.concat([u64(0), text(name)]));
}

interface BuiltBlock {
  slot: number;
  leader: Signer;
  parentSlot: number;
  parentBlockId: Uint8Array;
  blockId: Uint8Array;
  lastBlockhash: Uint8Array;
  shreds: Uint8Array[];
  sets: Awaited<ReturnType<typeof sealSolanaFecSet>>[];
  /** Every batch with the shred that it begins in. */
  batches: { bytes: Uint8Array; firstShred: number }[];
  /** How much data one shred holds. */
  room: number;
}

/** Shreds a block the way that a leader does: every batch fills whole FEC sets, and the last one is the closing tick. */
async function buildBlock(
  leader: Signer,
  slot: number,
  entryBatches: Uint8Array[],
  variant: 0x96 | 0xb6 = 0x96,
): Promise<BuiltBlock> {
  const parentSlot = slot - 1;
  const parentBlockId = await sha256(text(`parent-block-id-${parentSlot}`));
  const lastBlockhash = await sha256(text(`mainnet-poh-last-tick-${slot}`));
  const tick = new Uint8Array(Buffer.concat([u64(1), u64(1), lastBlockhash, u64(0)]));
  const all = [blockMarker("header"), ...entryBatches, blockMarker("footer"), tick];
  const room = (variant === 0xb6 ? 1019 : 1083) - 32 - SOLANA_DATA_SHRED_HEADER_LEN;
  const shreds: Uint8Array[] = [];
  const sets: BuiltBlock["sets"] = [];
  const batches: BuiltBlock["batches"] = [];
  for (const bytes of all) {
    batches.push({ bytes, firstShred: shreds.length });
    const setCount = Math.max(1, Math.ceil(bytes.byteLength / (32 * room)));
    for (let set = 0; set < setCount; set += 1) {
      const chainedRoot = sets.at(-1)?.fecRoot ?? parentBlockId;
      const ends = set < setCount - 1 ? 0 : bytes === tick ? 0xc0 : 0x40;
      const ofSet = Array.from({ length: 32 }, (_, place) => {
        const at = (set * 32 + place) * room;
        return buildRawSolanaDataShred({
          slot,
          shredIndex: shreds.length + place,
          flags: place === 31 ? ends : 0,
          dataPayload: bytes.subarray(at, at + room),
          chainedRoot,
          variant,
        });
      });
      sets.push(await sealSolanaFecSet(ofSet, leader.privateKey, variant));
      shreds.push(...ofSet);
    }
  }
  const fecRoots = sets.map((set) => set.fecRoot);
  const blockId = await computeBlockId(fecRoots, parentSlot, parentBlockId);
  return { slot, leader, parentSlot, parentBlockId, blockId, lastBlockhash, shreds, sets, batches, room };
}

async function branchOfSet(block: BuiltBlock, fecIndex: number): Promise<Uint8Array[]> {
  const fecRoots = block.sets.map((set) => set.fecRoot);
  const { branch20B } = await extractBlockIdBranch(fecRoots, block.parentSlot, block.parentBlockId, fecIndex);
  return branch20B;
}

/** The block proof that `state/src/proof.rs` gives out. */
async function proveBlock(block: BuiltBlock): Promise<BloodProofBundle> {
  const fecIndex = block.sets.length - 1;
  const { fecRoot, fecSeal, branches } = block.sets[fecIndex];
  return {
    proofVersion: 3,
    tier: PROOF_TIERS.L1_CRYPTOGRAPHIC_PROOF,
    kind: "block",
    slot: block.slot,
    leader: block.leader.publicKeyBase58,
    blockId: encodeBase58(block.blockId),
    lastBlockhash: encodeBase58(block.lastBlockhash),
    fecIndex,
    fecRoot: encodeBase58(fecRoot),
    fecSeal: encodeBase58(fecSeal),
    blockIdBranch: toWireBranch(await branchOfSet(block, fecIndex), fecIndex),
    shredLeaf: {
      slot: block.slot,
      fecSetIndex: fecIndex * 32,
      shredIndexInSet: 0,
      blockhashOffset: 104,
      shredBytesHex: encodeHex(block.shreds[fecIndex * 32]),
      shredBranch20B: toWireBranch(branches[0], 0),
      fecRoot: encodeBase58(fecRoot),
      fecSeal: encodeBase58(fecSeal),
    },
    lastShred: encodeBase64(block.shreds[fecIndex * 32 + 31]),
    unverified: { parentSlot: block.parentSlot, fecCount: block.sets.length },
  };
}

/** A transaction proof that shows the shreds `from..=to`, whether they are the right ones or not. */
async function proveWithShreds(
  block: BuiltBlock,
  transaction: Pick<SignedTransaction, "bytes" | "id">,
  from: number,
  to: number,
): Promise<BloodProofBundle> {
  const entrySets: EntrySetInput[] = [];
  for (let fecIndex = Math.floor(from / 32); fecIndex <= Math.floor(to / 32); fecIndex += 1) {
    entrySets.push({ fecIndex, blockIdBranch: (await branchOfSet(block, fecIndex)).map(encodeHex) });
  }
  return {
    ...(await proveBlock(block)),
    kind: "tx",
    txSignature: encodeBase58(transaction.id),
    transaction: encodeBase64(transaction.bytes),
    entryShreds: block.shreds.slice(from, to + 1).map(encodeBase64),
    entrySets,
  };
}

/** The transaction proof that `state/src/proof.rs` gives out: from the end of the batch before to its last byte. */
async function proveTransaction(
  block: BuiltBlock,
  transaction: Pick<SignedTransaction, "bytes" | "id">,
): Promise<BloodProofBundle> {
  for (const { bytes, firstShred } of block.batches) {
    const at = Buffer.from(bytes).indexOf(transaction.bytes);
    if (at < 0) continue;
    const lastByte = at + transaction.bytes.byteLength - 1;
    return proveWithShreds(block, transaction, firstShred - 1, firstShred + Math.floor(lastByte / block.room));
  }
  throw new Error("The transaction is not in this block.");
}

/** A real compressed account, one that waits in a queue, and a small tree, as state/src/rpc/compressed.rs tells them. */
async function compressedAccounts(): Promise<any> {
  return JSON.parse(await readFile(new URL("./fixtures/compressed-accounts.json", import.meta.url), "utf8"));
}

/** The root that a compressed account and the nodes beside its way lead to. */
function rootAbove({ compressedAccount: account, poseidonProof: way }: any): string {
  let node = decodeBase58(account.hash);
  way.siblings32B.forEach((sibling: string, level: number) => {
    const isRight = Math.floor(account.leafIndex / 2 ** level) % 2 === 1;
    node = isRight ? poseidonHash(decodeBase58(sibling), node) : poseidonHash(node, decodeBase58(sibling));
  });
  return encodeBase58(node);
}

/** The step of a verdict that failed, and why. */
function failure(verdict: BloodProofVerificationResult): string {
  const { name, detail } = verdict.checks.find((check) => !check.ok) ?? { name: "nothing", detail: "failed" };
  return `${name}: ${detail}`;
}

/**
 * A real block of six FEC sets out of genuine 1203B Solana Chained Merkle data shreds, and proofs out of it:
 * - set 0: what every block begins with, set 4: what comes before the end
 * - set 1: a batch with \`single\` (legacy) between votes
 * - sets 2 and 3: a longer batch, in which \`split\` (v0, two signers) lies in the shreds of both sets
 * - set 5: the closing tick, which has \`lastBlockhash\`
 */
async function buildProofSuite(variant: 0x96 | 0xb6 = 0x96) {
  const leader = await generateEd25519Keypair();
  const attestKey = await generateEd25519Keypair();
  const [voter, payer, partner] = await Promise.all([0, 1, 2].map(generateEd25519Keypair));
  const slot = 395_920_118;
  const bankHash = await sha256(text(`simd-0223-bank-hash-${slot}`));

  const votes = await Promise.all(
    [0, 1, 2, 3].map((n) => signTransaction("legacy", [voter], text(`vote for slot ${slot - n}`))),
  );
  const single = await signTransaction("legacy", [payer], text("a payment"));
  const split = await signTransaction("v0", [payer, partner], new Uint8Array(700).fill(0x5a));
  // Transactions of the newest format are the largest ones, so they fill the shreds up to the end of set 2.
  const room = (variant === 0xb6 ? 1019 : 1083) - 32 - SOLANA_DATA_SHRED_HEADER_LEN;
  const head = entryBatch([votes[2]], []).byteLength;
  const wide = 32 * room - head - 400;
  const each = Math.floor(wide / 8);
  const overhead = (await signTransaction("v1", [voter], new Uint8Array(0))).bytes.byteLength;
  const fillers = await Promise.all(
    Array.from({ length: 8 }, (_, n) => signTransaction("v1", [voter], new Uint8Array(each - overhead).fill(n))),
  );
  const block = await buildBlock(
    leader,
    slot,
    [entryBatch([votes[0], single], [votes[1]]), entryBatch([votes[2]], [...fillers, split, votes[3]])],
    variant,
  );
  assert.equal(block.sets.length, 6);

  const blockProof: BloodProofBundle = {
    ...(await proveBlock(block)),
    chainedRoot: encodeBase58(block.sets[4].fecRoot),
    chainedPrevFecRoot: encodeBase58(block.sets[4].fecRoot),
  };
  const singleTxProof = await proveTransaction(block, single);
  const splitTxProof = await proveTransaction(block, split);
  assert.deepEqual(singleTxProof.entrySets!.map((set) => set.fecIndex), [0, 1]);
  assert.deepEqual(splitTxProof.entrySets!.map((set) => set.fecIndex), [1, 2, 3]);
  const { blockId, lastBlockhash, parentSlot, parentBlockId } = block;
  const fecRoots = block.sets.map((set) => set.fecRoot);
  const lastSet = block.sets[5];
  const singleTxSig = single.id;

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
    payer,
    votes,
    single,
    split,
    singleTxSig,
    block,
    fecRoots,
    lastSet,
    blockId,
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
  const fx = await buildProofSuite();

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
  const fx = await buildProofSuite();

  const goodSeal = await verifyLeaderFecSeal(
    fx.leader.publicKeyBase58,
    encodeBase58(fx.lastSet.fecRoot),
    encodeBase58(fx.lastSet.fecSeal),
  );
  assert.equal(goodSeal.ok, true);
  assert.equal(
    (await verifyLeaderFecSeal(fx.leader.publicKeyBytes, fx.lastSet.fecRoot, flipBit(fx.lastSet.fecSeal, 0)))
      .ok,
    false,
  );
  assert.equal(
    (await verifyLeaderFecSeal(fx.leader.publicKeyBytes, flipBit(fx.lastSet.fecRoot, 31), fx.lastSet.fecSeal))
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
  const fx = await buildProofSuite();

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
  const fx = await buildProofSuite();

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
  assert.equal(topKeys.length, 15, `Expected 15 signed top-level fields on Block Proof, got ${topKeys.join(", ")}`);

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
    lastShred: (c) => { c.lastShred = encodeBase64(fx.block.shreds[4 * 32 + 31]); },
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

  const resignedFx = await buildProofSuite(0xb6);
  const resignedParsed = parseSolanaDataShred(resignedFx.block.shreds[5 * 32]);
  assert.equal(resignedParsed.variant, 0xb6);
  assert.equal(resignedParsed.proofOff, 1019);
  assert.equal((await verifyBloodProof(resignedFx.blockProof, resignedFx.pinnedOpts)).valid, true);
});

test("AUTOMATED FIELD-MUTATION LOOP: every top-level & nested field of a Transaction Proof is bound, for a transaction in 1 and in 2 FEC sets", async () => {
  for (const variant of [0x96, 0xb6] as const) {
    const fx = await buildProofSuite(variant);
    for (const [name, clean] of Object.entries({ single: fx.singleTxProof, split: fx.splitTxProof })) {
      const verdict = await verifyBloodProof(clean, fx.pinnedOpts);
      assert.equal(verdict.valid, true, `${name}: ${failure(verdict)}`);
      assert.equal(verdict.trustLevel, "trusted_pinned");
      assert.equal(verdict.transaction!.signature, clean.txSignature);
      assert.equal(encodeBase64(verdict.transaction!.bytes), clean.transaction);
      assert.deepEqual(
        verdict.checks.map((check) => check.name).slice(-5),
        ["entry_shreds", "entry_sets_in_block", "entry_batch_start", "transaction_in_entries", "transaction_signatures"],
      );
    }
  }
  const fx = await buildProofSuite();
  const clean = { ...fx.splitTxProof, chainedRoot: fx.blockProof.chainedRoot, chainedPrevFecRoot: fx.blockProof.chainedRoot };
  assert.equal((await verifyBloodProof(clean, fx.pinnedOpts)).valid, true);
  // Raw bytes instead of Base64 are the same proof.
  const raw = {
    ...clean,
    lastShred: decodeBase64(clean.lastShred as string),
    transaction: decodeBase64(clean.transaction as string),
    entryShreds: clean.entryShreds!.map((shred) => decodeBase64(shred as string)),
  };
  assert.equal((await verifyBloodProof(raw, fx.pinnedOpts)).valid, true);

  const flipShred = (proof: BloodProofBundle, index: number, byte: number): BloodProofBundle => {
    const entryShreds = [...proof.entryShreds!];
    entryShreds[index] = flipBit(decodeBase64(entryShreds[index] as string), byte);
    return { ...proof, entryShreds };
  };
  const flipLast = (byte: number) => ({ ...clean, lastShred: flipBit(raw.lastShred, byte) });
  const [firstSet, ...otherSets] = clean.entrySets!;
  const branch = firstSet.blockIdBranch as string[];
  const mutations: Record<string, BloodProofBundle[]> = {
    proofVersion: [{ ...clean, proofVersion: 1 }, { ...clean, proofVersion: 4 }],
    tier: [{ ...clean, tier: PROOF_TIERS.FRAUD_PROVABLE_ATTESTATION }],
    kind: [{ ...clean, kind: "block" }],
    slot: [{ ...clean, slot: fx.slot + 1 }],
    leader: [{ ...clean, leader: flipBase58Bit(clean.leader as string) }],
    blockId: [{ ...clean, blockId: flipBase58Bit(clean.blockId as string) }],
    lastBlockhash: [{ ...clean, lastBlockhash: flipBase58Bit(clean.lastBlockhash as string) }],
    fecIndex: [{ ...clean, fecIndex: 4 }],
    fecRoot: [{ ...clean, fecRoot: flipBase58Bit(clean.fecRoot as string) }],
    fecSeal: [{ ...clean, fecSeal: flipBase58Bit(clean.fecSeal as string) }],
    blockIdBranch: [{ ...clean, blockIdBranch: clean.blockIdBranch!.slice(1) }],
    shredLeaf: [{ ...clean, shredLeaf: undefined }],
    lastShred: [
      { ...clean, lastShred: undefined },
      // Another shred of the same set, and one that only ends a batch.
      { ...clean, lastShred: fx.block.shreds[5 * 32 + 30] },
      { ...clean, lastShred: fx.block.shreds[4 * 32 + 31] },
      ...[0, 64, 85, 86, 90, 1060, 1202].map(flipLast),
    ],
    chainedRoot: [{ ...clean, chainedRoot: flipBase58Bit(clean.chainedRoot as string) }],
    chainedPrevFecRoot: [{ ...clean, chainedPrevFecRoot: flipBase58Bit(clean.chainedPrevFecRoot as string) }],
    txSignature: [
      { ...clean, txSignature: undefined },
      { ...clean, txSignature: flipBase58Bit(clean.txSignature as string) },
    ],
    transaction: [
      { ...clean, transaction: undefined },
      ...[0, 1, 200, raw.transaction.byteLength - 1].map((at) => ({ ...clean, transaction: flipBit(raw.transaction, at) })),
      { ...clean, transaction: raw.transaction.slice(1) },
    ],
    entryShreds: [
      { ...clean, entryShreds: undefined },
      { ...clean, entryShreds: [] },
      { ...clean, entryShreds: clean.entryShreds!.slice(0, 1) },
      { ...clean, entryShreds: clean.entryShreds!.slice(0, -1) },
      { ...clean, entryShreds: clean.entryShreds!.toReversed() },
      { ...clean, entryShreds: clean.entryShreds!.toSpliced(7, 1) },
      { ...clean, entryShreds: clean.entryShreds!.toSpliced(7, 0, clean.entryShreds![7]) },
      ...[0, 1, 20, clean.entryShreds!.length - 1].flatMap((index) =>
        [0, 64, 65, 73, 79, 83, 85, 86, 88, 300, 1060, 1083, 1202].map((byte) => flipShred(clean, index, byte)),
      ),
    ],
    entrySets: [
      { ...clean, entrySets: undefined },
      { ...clean, entrySets: otherSets },
      { ...clean, entrySets: [...otherSets, firstSet] },
      { ...clean, entrySets: [{ ...firstSet, fecIndex: 0 }, ...otherSets] },
      { ...clean, entrySets: [{ ...firstSet, blockIdBranch: [flipHexBit(branch[0], 3), ...branch.slice(1)] }, ...otherSets] },
      { ...clean, entrySets: [{ ...firstSet, blockIdBranch: branch.slice(1) }, ...otherSets] },
      { ...clean, entrySets: [{ ...firstSet, note: "unbound" } as EntrySetInput, ...otherSets] },
    ],
  };
  const topKeys = Object.keys(clean).filter((key) => key !== "unverified");
  assert.equal(topKeys.length, 19, `Expected 19 bound top-level fields on a Transaction Proof, got ${topKeys.join(", ")}`);
  for (const key of topKeys) {
    assert.ok(mutations[key], `Missing mutations of Transaction Proof top-level key "${key}"`);
    for (const [i, mutated] of mutations[key].entries()) {
      const verdict = await verifyBloodProof(mutated, fx.pinnedOpts);
      assert.equal(verdict.valid, false, `Mutation ${i} of Transaction Proof top-level key "${key}" MUST be refused`);
      assert.equal(verdict.trustLevel, "untrusted_rejected");
      assert.equal(verdict.transaction, undefined);
    }
  }
  const unbound = await verifyBloodProof({ ...clean, txShredLeaves: [] } as BloodProofBundle, fx.pinnedOpts);
  assert.match(failure(unbound), /UNKNOWN_UNSIGNED_FIELD.*txShredLeaves/);
});

test("OLD FORM: a proof of version 2 is refused as not proven, whatever it says", async () => {
  const file = new URL("./fixtures/old-form-proofs.json", import.meta.url);
  const { about: _about, epoch, account, ...proofs } = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(Object.keys(proofs), ["block", "transaction", "splitTransaction", "mainnetTransaction"]);
  for (const [name, proof] of Object.entries<BloodProofBundle>(proofs)) {
    for (const options of [{}, { trustedLeaders: [proof.leader!] }, { allowUntrustedSelfSigned: true }]) {
      const verdict = await verifyBloodProof(proof, options);
      assert.equal(verdict.valid, false, name);
      assert.equal(verdict.trustLevel, "not_proven", name);
      assert.match(failure(verdict), /^proof_form: NOT_PROVEN: /, name);
    }
  }

  // This is why: in a real shred of mainnet, any other 64 bytes passed as the signature of a transaction, too. The
  // place was the server's word, and what stands there can be written by anybody, in a memo.
  const { txShredLeaves, txSignature } = proofs.mainnetTransaction;
  const [leaf] = txShredLeaves;
  const shred = decodeHex(leaf.shredBytesHex);
  const at = SOLANA_DATA_SHRED_HEADER_LEN + leaf.signatureOffsetInConcat;
  assert.equal(encodeBase58(shred.subarray(at, at + 64)), txSignature);
  const forged = structuredClone(proofs.mainnetTransaction);
  forged.txSignature = encodeBase58(shred.subarray(at + 100, at + 164));
  forged.txShredLeaves[0].signatureOffsetInConcat += 100;
  assert.equal((await verifyBloodProof(forged, { trustedLeaders: [forged.leader] })).trustLevel, "not_proven");
  // Calling it by the new number does not help.
  const renamed = await verifyBloodProof({ ...forged, proofVersion: 3 }, { trustedLeaders: [forged.leader] });
  assert.equal(renamed.trustLevel, "untrusted_rejected");

  // A receipt is as good as before, but the block that it is anchored to is not proven.
  const pins = { trustedLeaders: [account.l1BlockAnchor.leader], trustedAttestationPubkeys: [epoch.attestationPubkey] };
  const receipt = await verifyBloodProof(account, pins);
  assert.equal(receipt.valid, false);
  assert.equal(receipt.trustLevel, "not_proven");
  assert.deepEqual(
    receipt.checks.filter((check) => !check.ok).map((check) => check.name),
    ["l1BlockAnchor.proof_form", "l1_block_anchor_binding"],
  );
  const changed = await verifyBloodProof({ ...account, lamports: "1" }, pins);
  assert.equal(changed.trustLevel, "untrusted_rejected");
});

test("FORGERY: only the id of a transaction that the entries lead to is accepted, no other bytes of its shreds", async () => {
  const fx = await buildProofSuite();
  const { block, single, split, votes } = fx;
  const refused = async (forged: BloodProofBundle, why: RegExp): Promise<void> => {
    const verdict = await verifyBloodProof(forged, fx.pinnedOpts);
    assert.equal(verdict.valid, false);
    assert.equal(verdict.trustLevel, "untrusted_rejected");
    assert.match(failure(verdict), why);
  };

  // Every other 64 bytes of the shred that holds the payment, named as its signature.
  const batch = block.batches[1];
  const own = Buffer.from(batch.bytes).indexOf(single.id);
  for (let at = 0; at + 64 <= Math.min(batch.bytes.byteLength, block.room); at += 1) {
    const id = batch.bytes.subarray(at, at + 64);
    if (at === own || votes.some((vote) => Buffer.from(vote.id).equals(id))) continue;
    await refused({ ...fx.singleTxProof, txSignature: encodeBase58(id) }, /^transaction_in_entries: NOT_IN_ENTRIES/);
  }
  // The second signer's signature is no id either.
  assert.equal(split.signatures.length, 2);
  await refused(
    { ...fx.splitTxProof, txSignature: encodeBase58(split.signatures[1]) },
    /^transaction_in_entries: NOT_IN_ENTRIES/,
  );
  // The id of another transaction of the same batch, with this one's bytes, and the other way round.
  await refused({ ...fx.singleTxProof, txSignature: encodeBase58(votes[0].id) }, /not the one that stands in the block/);
  await refused({ ...fx.singleTxProof, transaction: encodeBase64(votes[0].bytes) }, /not the one that stands in the block/);
  // A transaction of another batch, or of no block at all.
  const never = await signTransaction("legacy", [fx.payer], text("a payment that never landed"));
  for (const foreign of [split, never]) {
    const forged = { txSignature: encodeBase58(foreign.id), transaction: encodeBase64(foreign.bytes) };
    await refused({ ...fx.singleTxProof, ...forged }, /^transaction_in_entries: NOT_IN_ENTRIES/);
  }

  // The last FEC set holds nothing but the closing tick.
  await refused(
    await proveWithShreds(block, single, 5 * 32 - 1, 5 * 32),
    /^entry_shreds: FEC set 5 does not come before the last one of the block/,
  );

  // The votes around the payment are transactions like all others.
  for (const vote of votes) {
    const verdict = await verifyBloodProof(await proveTransaction(block, vote), fx.pinnedOpts);
    assert.equal(verdict.valid, true, failure(verdict));
    assert.equal(verdict.transaction!.signature, encodeBase58(vote.id));
  }
});

test("FORGERY: a payment that never landed, written into the data of a transaction that did", async () => {
  const [leader, payer, thief] = await Promise.all([0, 1, 2].map(generateEd25519Keypair));
  const pins = { trustedLeaders: [leader.publicKeyBase58] };
  const never = await signTransaction("legacy", [payer], text("a payment that never landed"));
  const room = 963;

  // The thief's data is what a whole batch with the payment looks like, and it begins exactly where a shred does.
  const fake = entryBatch([never]);
  const data = new Uint8Array(3 * room).fill(0x20);
  const blank = entryBatch([await signTransaction("v1", [thief], data)]);
  data.set(fake, 2 * room - Buffer.from(blank).indexOf(data));
  const memo = await signTransaction("v1", [thief], data);
  const block = await buildBlock(leader, 395_920_200, [entryBatch([memo])]);
  const start = block.batches[1].firstShred;
  assert.deepEqual(parseSolanaDataShred(block.shreds[start + 2]).dataPayload.slice(0, fake.byteLength), fake);
  assert.equal((await verifyBloodProof(await proveTransaction(block, memo), pins)).valid, true);

  for (const [from, to, why] of [
    // From the true start of the batch, the entries lead to the thief's transaction and past the payment.
    [start - 1, start + 2, /^transaction_in_entries: /],
    [start - 1, start + 3, /^transaction_in_entries: NOT_IN_ENTRIES/],
    // Too late: the shred before does not end a batch, and without it nothing says that one begins.
    [start + 1, start + 2, /^entry_batch_start: BATCH_START_NOT_SHOWN/],
    [start + 2, start + 2, /^entry_batch_start: BATCH_START_NOT_SHOWN/],
    [start + 2, start + 3, /^entry_batch_start: BATCH_START_NOT_SHOWN/],
  ] as const) {
    const verdict = await verifyBloodProof(await proveWithShreds(block, never, from, to), pins);
    assert.equal(verdict.valid, false);
    assert.match(failure(verdict), why);
  }
  // Nor does it help to put a shred in front that does end a batch, but not this one.
  const skipping = await proveWithShreds(block, never, start + 2, start + 2);
  skipping.entryShreds = [encodeBase64(block.shreds[start - 1]), ...skipping.entryShreds!];
  assert.match(failure(await verifyBloodProof(skipping, pins)), /^entry_shreds: Shred #34 does not follow shred #31/);
  // Or to go on behind the end of a batch.
  const across = await proveWithShreds(block, memo, start - 33 + 1, start);
  assert.match(failure(await verifyBloodProof(across, pins)), /^entry_batch_start: The entry batch ends in shred #31/);
});

test("FORGERY: what the same leader has sealed for another slot, or in another version of the block, does not fit in", async () => {
  const [leader, payer] = await Promise.all([0, 1].map(generateEd25519Keypair));
  const pins = { trustedLeaders: [leader.publicKeyBase58] };
  const [first, second, payment] = await Promise.all(
    ["first", "second", "payment"].map((words) => signTransaction("legacy", [payer], text(words))),
  );
  const slot = 395_920_250;
  const kept = await buildBlock(leader, slot, [entryBatch([first]), entryBatch([second])]);
  const twin = await buildBlock(leader, slot, [entryBatch([second]), entryBatch([payment])]);
  const next = await buildBlock(leader, slot + 1, [entryBatch([first]), entryBatch([payment])]);
  const clean = await proveWithShreds(kept, second, 63, 64);
  assert.equal((await verifyBloodProof(clean, pins)).valid, true);
  const { txSignature, transaction } = await proveTransaction(twin, payment);
  for (const [entryShreds, why] of [
    [[kept.shreds[63], next.shreds[64]], /^entry_shreds: Shred #64 belongs to slot 395920251, not to 395920250/],
    [[kept.shreds[63], twin.shreds[64]], /^entry_shreds: FEC set 2 is not chained to set 1 before it/],
    [[twin.shreds[63], twin.shreds[64]], /^entry_sets_in_block: FEC set 1: /],
  ] as const) {
    const forged = { ...clean, txSignature, transaction, entryShreds: entryShreds.map(encodeBase64) };
    assert.match(failure(await verifyBloodProof(forged, pins)), why);
  }
});

test("FORGERY: a block_id tree of any other shape than that of the block is refused, although every branch leads to its root", async () => {
  const { block, singleTxProof: clean, pinnedOpts } = await buildProofSuite();
  const refused = async (forged: BloodProofBundle, why: RegExp): Promise<void> => {
    assert.match(failure(await verifyBloodProof(forged, pinnedOpts)), why);
  };
  const made = new Uint8Array(20).fill(7);
  const last = await branchOfSet(block, 5);

  // One level more on top.
  await refused(
    {
      ...clean,
      blockId: encodeBase58(await merkleTreeNode(block.blockId, made)),
      blockIdBranch: toWireBranch([...last, made], 5),
      entrySets: clean.entrySets!.map(({ fecIndex, blockIdBranch }) => ({
        fecIndex,
        blockIdBranch: [...blockIdBranch, encodeHex(made)],
      })),
    },
    /^block_id_merkle_branch: The tree over 6 FEC sets and the parent has 3 levels, the branch has 4/,
  );

  // One level more only over the half with the transaction.
  const [first] = await branchOfSet(block, 0);
  const [second, quarter, right] = await branchOfSet(block, 1);
  const left = await merkleTreeNode(await merkleTreeNode(second, block.sets[1].fecRoot), quarter);
  assert.deepEqual(await merkleTreeNode(left, right), block.blockId);
  const deeper = await merkleTreeNode(left, made);
  await refused(
    {
      ...clean,
      blockId: encodeBase58(await merkleTreeNode(deeper, right)),
      blockIdBranch: toWireBranch([last[0], last[1], deeper.slice(0, 20)], 5),
      entrySets: [first, second].map((sibling, fecIndex) => ({
        fecIndex,
        blockIdBranch: [sibling, quarter, made, right].map(encodeHex),
      })),
    },
    /^entry_sets_in_block: entrySets\[0\] is not the branch of FEC set 0 in the block_id tree/,
  );

  // The set of the transaction in the place of another one, and then the last set.
  const [a, b, c, d, e, f] = block.sets.map((set) => set.fecRoot);
  const branchIn = async (roots: Uint8Array[], fecIndex: number) =>
    (await extractBlockIdBranch(roots, block.parentSlot, block.parentBlockId, fecIndex)).branch20B;
  const mixed = [a, d, c, b, e, f];
  await refused(
    {
      ...clean,
      blockId: encodeBase58(await computeBlockId(mixed, block.parentSlot, block.parentBlockId)),
      blockIdBranch: toWireBranch(await branchIn(mixed, 5), 5),
      entrySets: [
        { fecIndex: 0, blockIdBranch: (await branchIn(mixed, 0)).map(encodeHex) },
        { fecIndex: 3, blockIdBranch: (await branchIn(mixed, 3)).map(encodeHex) },
      ],
    },
    /^entry_sets_in_block: entrySets\[1\] is not the branch of FEC set 1 in the block_id tree/,
  );
  const moved = [a, b, c, d, f, e];
  await refused(
    {
      ...clean,
      fecIndex: 4,
      blockId: encodeBase58(await computeBlockId(moved, block.parentSlot, block.parentBlockId)),
      blockIdBranch: toWireBranch(await branchIn(moved, 4), 4),
    },
    /^shred_leaf_merkle: shredLeaf metadata .* conflicts with shred header or block proof/,
  );
});

test("FORGERY: bytes behind the counted entries and transactions are not in the block", async () => {
  const [leader, payer] = await Promise.all([0, 1].map(generateEd25519Keypair));
  const pins = { trustedLeaders: [leader.publicKeyBase58] };
  const [counted, behind] = await Promise.all(
    ["counted", "behind"].map((words) => signTransaction("legacy", [payer], text(words))),
  );
  // The leader has sealed all of these bytes, but the count of the entries, or of the transactions, says one.
  const oneEntry = entryBatch([counted], [behind]);
  oneEntry.set(u64(1), 0);
  const oneTransaction = entryBatch([counted, behind]);
  oneTransaction.set(u64(1), 8 + 8 + 32);
  const noEntry = entryBatch([behind]);
  noEntry.set(u64(0), 0);
  for (const [batch, hasCounted] of [[oneEntry, true], [oneTransaction, true], [noEntry, false]] as const) {
    const block = await buildBlock(leader, 395_920_300, [batch]);
    if (hasCounted) assert.equal((await verifyBloodProof(await proveTransaction(block, counted), pins)).valid, true);
    const verdict = await verifyBloodProof(await proveTransaction(block, behind), pins);
    assert.match(failure(verdict), /^transaction_in_entries: NOT_IN_ENTRIES/);
  }
  // A count that promises more than there is leads into the zeros behind the batch, not to a transaction.
  const tooMany = entryBatch([counted]);
  tooMany.set(u64(2 ** 40), 0);
  const block = await buildBlock(leader, 395_920_301, [tooMany]);
  const verdict = await verifyBloodProof(await proveWithShreds(block, behind, 31, 32), pins);
  assert.match(failure(verdict), /^transaction_in_entries: The bytes end at/);
});

test("FORGERY: a leader cannot put words into the mouth of a signer, nor close a block with a hash from elsewhere", async () => {
  const [leader, payer] = await Promise.all([0, 1].map(generateEd25519Keypair));
  const pins = { trustedLeaders: [leader.publicKeyBase58] };
  const payment = await signTransaction("legacy", [payer], text("pay 1 SOL"));
  const more = { ...payment, bytes: new Uint8Array(payment.bytes) };
  more.bytes.set(text("pay 9 SOL"), more.bytes.byteLength - 9);
  const block = await buildBlock(leader, 395_920_400, [entryBatch([more])]);
  const unsigned = await verifyBloodProof(await proveTransaction(block, more), pins);
  assert.match(failure(unsigned), /^transaction_signatures: Signature 1 is not that of /);

  // Set 1 begins with what looks like a closing tick, but there is more in its shred, or it is not the last set.
  const hash = await sha256(text("a blockhash that never was"));
  const tick = Buffer.concat([u64(1), u64(1), hash, u64(0)]);
  for (const batch of [Buffer.concat([tick, new Uint8Array(100)]), tick]) {
    const other = await buildBlock(leader, 395_920_401, [new Uint8Array(batch)]);
    const clean = await proveBlock(other);
    const { fecRoot, fecSeal, branches } = other.sets[1];
    const [root, seal] = [encodeBase58(fecRoot), encodeBase58(fecSeal)];
    const forged: BloodProofBundle = {
      ...clean,
      lastBlockhash: encodeBase58(hash),
      fecIndex: 1,
      fecRoot: root,
      fecSeal: seal,
      blockIdBranch: toWireBranch(await branchOfSet(other, 1), 1),
      shredLeaf: {
        ...clean.shredLeaf!,
        fecSetIndex: 32,
        shredBytesHex: encodeHex(other.shreds[32]),
        shredBranch20B: toWireBranch(branches[0], 0),
        fecRoot: root,
        fecSeal: seal,
      },
    };
    assert.equal((await verifyBloodProof(clean, pins)).valid, true);
    for (const lastShred of [clean.lastShred, encodeBase64(other.shreds[63])]) {
      const verdict = await verifyBloodProof({ ...forged, lastShred }, pins);
      const failed = verdict.checks.filter((check) => !check.ok).map((check) => check.name);
      assert.ok(failed.includes("block_end"), failed.join(", "));
      assert.equal(failed.includes("blockhash_commitment"), batch.byteLength > tick.byteLength);
    }
  }
});

test("TRANSACTION FORMATS: legacy, v0 and v1 are read as the node reads them, and what it refuses is refused", async () => {
  const signers = await Promise.all([0, 1].map(generateEd25519Keypair));
  for (const format of ["legacy", "v0", "v1"] as const) {
    const signed = await signTransaction(format, signers, new Uint8Array(300).fill(7));
    const parsed = parseSolanaTransaction(signed.bytes);
    assert.deepEqual(parsed.signatures, signed.signatures);
    assert.deepEqual(parsed.signers, signers.map((signer) => signer.publicKeyBytes));
    assert.deepEqual(parsed.bytes, signed.bytes);
    assert.equal(parsed.message.byteLength, signed.bytes.byteLength - 128 - (format === "v1" ? 0 : 1));
    for (const end of [0, 1, 64, 130, 200, signed.bytes.byteLength - 1]) {
      assert.throws(() => parseSolanaTransaction(signed.bytes.slice(0, end)), `${format} cut at ${end}`);
    }
    assert.throws(() => parseSolanaTransaction(new Uint8Array([...signed.bytes, 0])), /left behind/);
  }

  const { bytes: legacy } = await signTransaction("legacy", signers, new Uint8Array(10));
  const { bytes: v0 } = await signTransaction("v0", signers, new Uint8Array(10));
  const { bytes: v1 } = await signTransaction("v1", signers, new Uint8Array(10));
  const message = 1 + 128;
  const instructions = message + 4 + 3 * 32 + 32;
  const change = (bytes: Uint8Array, at: number, ...by: number[]) => {
    const out = bytes.slice();
    out.set(by, at);
    return out;
  };
  const lookups = v0.byteLength - 38;
  assert.equal(v0[lookups], 1);
  const heads = 8 + 32 + 2 + 3 * 32 + 20;
  assert.equal(v1[heads], 2);
  for (const [what, bytes] of Object.entries({
    "no signature": change(legacy, 0, 0),
    "128 signatures": change(legacy, 0, 0x80),
    "a version that does not exist": change(v0, message, 0x82),
    "more signatures than signers": change(legacy, message, 1),
    "signers that are all read-only": change(legacy, message + 1, 2),
    "more accounts than keys": change(legacy, message + 2, 2),
    "a length that is not in its shortest form": change(legacy, message + 3, 0x83, 0x00),
    "the fee payer as program": change(legacy, instructions + 1, 0),
    "a program that is not there": change(legacy, instructions + 1, 3),
    "an account that is not there": change(legacy, instructions + 3, 3),
    "a table that nothing is looked up in": new Uint8Array([...v0.slice(0, lookups + 33), 0, 0]),
    "v1 without signers": change(v1, 1, 0),
    "v1 with a sixth setting": change(v1, 4, 0x3f),
    "v1 with half of the first setting": change(v1, 4, 0x1e),
    "v1 with 65 keys": change(v1, 8 + 32 + 1, 65),
    "v1 with the fee payer as program": change(v1, heads, 0),
    "v1 with an account that is not there": change(v1, heads + 4, 3),
  })) {
    assert.throws(() => parseSolanaTransaction(bytes), what);
  }
  const wide = await signTransaction("legacy", signers, new Uint8Array(1_000));
  assert.throws(() => parseSolanaTransaction(wide.bytes), /too many/);
  const widest = await signTransaction("v1", signers, new Uint8Array(4_096));
  assert.throws(() => parseSolanaTransaction(widest.bytes), /too many/);
});

test("MAINNET: every transaction of a real entry batch is found at its place, and none of the others in its stead", async () => {
  const file = new URL("./fixtures/mainnet-batch.json", import.meta.url);
  const { proof, transactions }: { proof: BloodProofBundle; transactions: string[] } = JSON.parse(
    await readFile(file, "utf8"),
  );
  const pins = { trustedLeaders: [proof.leader!] };
  const [closer, ...batchShreds] = proof.entryShreds as string[];
  const batch = Buffer.concat(batchShreds.map((shred) => parseSolanaDataShred(decodeBase64(shred)).dataPayload));
  /** The proof of the n-th transaction, with as many shreds as it needs. */
  const proofOf = (n: number): BloodProofBundle => {
    const bytes = decodeBase64(transactions[n]);
    const end = batch.indexOf(bytes) + bytes.byteLength;
    let shown = 0;
    let count = 0;
    while (shown < end) shown += parseSolanaDataShred(decodeBase64(batchShreds[count++])).dataPayload.byteLength;
    return {
      ...proof,
      txSignature: encodeBase58(parseSolanaTransaction(bytes).signatures[0]),
      transaction: transactions[n],
      entryShreds: [closer, ...batchShreds.slice(0, count)],
    };
  };
  assert.equal(transactions.length, 28);
  const proofs = transactions.map((_, n) => proofOf(n));
  const places: number[][] = [];
  for (const [n, one] of proofs.entries()) {
    const verdict = await verifyBloodProof(one, pins);
    assert.equal(verdict.valid, true, `transaction ${n}: ${failure(verdict)}`);
    assert.equal(verdict.transaction!.signature, one.txSignature);
    places.push([verdict.transaction!.entry, verdict.transaction!.place]);
    const other = proofs[(n + 1) % proofs.length];
    for (const forged of [
      { ...one, txSignature: other.txSignature },
      { ...one, transaction: other.transaction },
      // More shreds than it takes.
      { ...one, entryShreds: proof.entryShreds },
      // All shreds but the one that ends the batch before.
      { ...one, entryShreds: one.entryShreds!.slice(1), entrySets: one.entrySets!.slice(1) },
    ]) {
      assert.equal((await verifyBloodProof(forged, pins)).valid, false, `transaction ${n}`);
    }
  }
  // They stand in 27 entries, and the third of these has two.
  assert.deepEqual(places, transactions.map((_, n) => (n < 3 ? [n + 1, 1] : [n, n === 3 ? 2 : 1])));
});

test("SECURITY: fail-closed authority pinning, epoch root pinning, and 09a6eca opaque proof rejection", async () => {
  const fx = await buildProofSuite();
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

test("EXPECTED: a valid proof of something else than what was asked for is refused", async () => {
  const fx = await buildProofSuite();
  // The real one has no address. So there is a second one with an address, and with the root that it leads to.
  const { proof: compressed, waiting } = await compressedAccounts();
  const named = structuredClone(compressed);
  named.compressedAccount.address = waiting.address;
  named.compressedAccount.hash = encodeBase58(computeCompressedAccountHash(named.compressedAccount));
  named.poseidonProof.onchainRoot = rootAbove(named);
  const pins = { ...fx.pinnedOpts, trustedOnchainRoots: [compressed, named].map((proof) => proof.poseidonProof.onchainRoot) };
  const ask = (proof: BloodProofBundle, expected: unknown) => verifyBloodProof(proof, { ...pins, expected: expected as ExpectedAnswer });
  const refused = async (proof: BloodProofBundle, expected: unknown, why: RegExp) => {
    const verdict = await ask(proof, expected);
    assert.equal(verdict.valid, false, `${proof.kind} ${Object.keys(Object(expected))}`);
    assert.equal(verdict.trustLevel, "untrusted_rejected");
    assert.match(failure(verdict), why);
  };

  // Each kind of proof with all that can be asked of it.
  const { blockId, lastBlockhash: blockhash } = fx.blockProof;
  const block = { slot: fx.slot, blockId, blockhash };
  const asked: [BloodProofBundle, Record<string, unknown>][] = [
    [fx.accountProof, { pubkey: fx.accountProof.pubkey, slot: String(fx.accountProof.slot) }],
    [fx.absentAccountProof, { pubkey: fx.absentAccountProof.pubkey }],
    [fx.singleTxProof, { signature: fx.singleTxProof.txSignature, ...block }],
    [fx.splitTxProof, { signature: decodeBase58(String(fx.splitTxProof.txSignature)) }],
    [fx.blockProof, { ...block, slot: BigInt(fx.slot) }],
    [compressed, { hash: compressed.compressedAccount.hash }],
    [named, { hash: named.compressedAccount.hash, address: waiting.address }],
  ];
  for (const [proof, expected] of asked) {
    const verdict = await ask(proof, expected);
    assert.equal(verdict.valid, true, failure(verdict));
    assert.equal(verdict.trustLevel, "trusted_pinned");
    const compared = verdict.checks.filter((check) => check.name.startsWith("expected_"));
    assert.deepEqual(compared.map((check) => check.name), Object.keys(expected).map((what) => `expected_${what}`));

    // One of them is another one: that alone is enough, and it is said which.
    for (const [what, wanted] of Object.entries(expected)) {
      const other = what === "slot" ? BigInt(wanted as bigint) + 1n : flipBase58Bit(typeof wanted === "string" ? wanted : encodeBase58(wanted as Uint8Array), 5);
      await refused(proof, { ...expected, [what]: other }, new RegExp(`^expected_${what}: NOT_THE_ANSWER: This is not the ${what} `));
    }
    // And what only another kind of proof has is missing in this one.
    for (const [what, wanted] of asked.flatMap(([, others]) => Object.entries(others)).filter(([what]) => !(what in expected) && !(what in block))) {
      await refused(proof, { [what]: wanted }, new RegExp(`^expected_${what}: NOT_THE_ANSWER: This ${proof.kind} proof has no ${what}$`));
    }
  }
  await refused(fx.singleTxProof, { signature: fx.splitTxProof.txSignature }, /^expected_signature: NOT_THE_ANSWER: /);
  await refused(compressed, { slot: 1 }, /This compressed_account proof has no slot/);

  // The right question does not make a wrong proof right.
  assert.equal((await ask({ ...fx.accountProof, lamports: "1" }, { pubkey: fx.accountProof.pubkey })).valid, false);

  // A question with a mistake in it compares nothing, so nothing is the answer to it.
  const { pubkey } = fx.accountProof;
  for (const [mistake, why] of [
    [{}, /names nothing/], [null, /names nothing/], [pubkey, /names nothing/], [{ pubkey: undefined }, /options\.expected\.pubkey is empty/],
    [{ pubKey: pubkey }, /options\.expected\.pubKey is nothing/], [{ constructor: pubkey }, /is nothing/], [{ pubkey, owner: pubkey }, /is nothing/],
    [{ pubkey: "short" }, /Expected 32 bytes/], [{ slot: "soon" }, /slot must be/],
  ] as const) {
    await refused(fx.accountProof, mistake, why);
  }
});

test("EXPECTED: a receipt that is older than allowed is refused, and so is one from the future", async () => {
  const fx = await buildProofSuite();
  const { pubkey, receipt } = fx.accountProof;
  const at = async (ms: number, proof: BloodProofBundle, maxAgeMs: unknown = 60_000) => {
    mock.timers.enable({ apis: ["Date"], now: Number(receipt!.timestampMs) + ms });
    try {
      const verdict = await verifyBloodProof(proof, { ...fx.pinnedOpts, expected: { pubkey, maxAgeMs: maxAgeMs as number } });
      return verdict.valid || failure(verdict);
    } finally {
      mock.timers.reset();
    }
  };
  assert.equal(await at(60_000, fx.accountProof), true);
  assert.equal(await at(-60_000, fx.accountProof), true);
  assert.match(String(await at(60_001, fx.accountProof)), /^expected_maxAgeMs: NOT_THE_ANSWER: The receipt is 60001 ms old by the clock/);
  assert.match(String(await at(-60_001, fx.accountProof)), /^expected_maxAgeMs: NOT_THE_ANSWER: The receipt is -60001 ms old/);
  for (const mistake of ["60000", NaN, -1]) assert.match(String(await at(0, fx.accountProof, mistake)), /maxAgeMs has to be a number/);
  const verdict = await verifyBloodProof(fx.blockProof, { ...fx.pinnedOpts, expected: { maxAgeMs: Infinity } });
  assert.match(failure(verdict), /^expected_maxAgeMs: NOT_THE_ANSWER: This block proof does not say when it was made/);
});

test("POSEIDON AND KECCAK: what WebCrypto does not have gives what other implementations give", () => {
  const number = (value: number): Uint8Array => decodeHex(value.toString(16).padStart(64, "0"));
  // circomlib, and Solana's own example.
  const poseidon: [Uint8Array[], string][] = [
    [[number(1)], "29176100eaa962bdc1fe6c654d6a3c130e96a4d1168b33848b897dc502820133"],
    [[number(1), number(2)], "115cc0f5e7d690413df64c6b9662e9cf2a3617f2743245519e19607a4417189a"],
    [[1, 2, 3, 4].map(number), "299c867db6c1fdd79dcefa40e4510b9837e60ebb1ce0663dbaa525df65250465"],
    [
      [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)],
      "0d54e1938f8a8c1c7deb5e0355f26319207b84fe9ca2ce1b26e735c829821990",
    ],
  ];
  for (const [inputs, hash] of poseidon) assert.equal(encodeHex(poseidonHash(...inputs)), hash);
  const order = decodeHex("30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001");
  assert.throws(() => poseidonHash(order), /not a number of the BN254 field/);
  assert.throws(() => poseidonHash(new Uint8Array(31)), /not a number of the BN254 field/);
  assert.throws(() => poseidonHash(), /one to seven inputs/);
  assert.throws(() => poseidonHash(...Array.from({ length: 8 }, () => number(1))), /one to seven inputs/);

  // OpenSSL, around the length of a block.
  const keccak: [number, string][] = [
    [0, "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470"],
    [3, "f84a97f1f0a956e738abd85c2e0a5026f8874e3ec09c8f012159dfeeaab2b156"],
    [135, "cbdfd9dee5faad3818d6b06f95a219fd290b0e1706f6a82e5a595b9ce9faca62"],
    [136, "7ce759f1ab7f9ce437719970c26b0a66ff11fe3e38e17df89cf5d29c7d7f807e"],
    [137, "ac73d4fae68b8453f764007c1a20ce95994187861f0c3227a3a8e99a73a3b1db"],
    [272, "8e2476e65823b24d96ebe239f2c1534cdf763e689e2410c3b1cb0c74e6177bfc"],
  ];
  for (const [length, hash] of keccak) {
    assert.equal(encodeHex(keccak256(Uint8Array.from({ length }, (_, i) => i % 251))), hash, `${length} bytes`);
  }
});

test("COMPRESSED ACCOUNT: a real one is followed from its data to the root of its tree, and the root has to be pinned", async () => {
  const { proof } = await compressedAccounts();
  const { onchainRoot } = proof.poseidonProof;
  const verdict = await verifyBloodProof(proof, { trustedOnchainRoots: [new Uint8Array(32), onchainRoot] });
  assert.equal(verdict.valid, true, failure(verdict));
  assert.equal(verdict.trustLevel, "trusted_pinned");
  assert.equal(verdict.tier, PROOF_TIERS.L1_POSEIDON_MERKLE_PROOF);
  assert.deepEqual(
    verdict.checks.map((check) => check.name),
    ["compressed_account_data", "compressed_account_leaf", "poseidon_state_root", "trusted_poseidon_root"],
  );

  // Without a root, or with another one, nobody says whose root it is.
  const otherRoot = flipBase58Bit(onchainRoot, 31);
  for (const options of [undefined, { trustedOnchainRoots: [] }, { trustedOnchainRoots: [otherRoot] }]) {
    const refused = await verifyBloodProof(proof, options);
    assert.equal(refused.valid, false);
    assert.equal(refused.trustLevel, "untrusted_rejected");
    assert.match(failure(refused), /^trusted_poseidon_root: UNTRUSTED_SIGNER/);
  }
  const selfSigned = await verifyBloodProof(proof, { allowUntrustedSelfSigned: true });
  assert.equal(selfSigned.trustLevel, "untrusted_self_signed");

  // The account can be shown without its data, but then it is said.
  const { data: _, ...withoutBytes } = proof.compressedAccount.data;
  const short = { ...proof, compressedAccount: { ...proof.compressedAccount, data: withoutBytes } };
  const shortVerdict = await verifyBloodProof(short, { trustedOnchainRoots: [onchainRoot] });
  assert.equal(shortVerdict.valid, true, failure(shortVerdict));
  assert.match(shortVerdict.checks[0].detail, /only their hash is proven/);
});

test("AUTOMATED FIELD-MUTATION LOOP: every top-level & nested field of a compressed account is bound", async () => {
  const { proof } = await compressedAccounts();
  const options = { trustedOnchainRoots: [proof.poseidonProof.onchainRoot], allowUntrustedSelfSigned: true };
  const free = { ...proof, unverified: { slot: 0, note: "anything" } };
  assert.equal((await verifyBloodProof(free, options)).valid, true);

  const key = (text: string): string => flipBase58Bit(text, 9);
  // By the name of each part, what is changed in it.
  const mutations: Record<string, Record<string, (value: any) => unknown>> = {
    "": {
      proofVersion: () => 2,
      tier: () => PROOF_TIERS.L1_CRYPTOGRAPHIC_PROOF,
      kind: () => "account",
      compressedAccount: () => null,
      poseidonProof: () => undefined,
    },
    compressedAccount: {
      hash: key,
      tree: key,
      leafIndex: (value) => value + 1,
      owner: key,
      lamports: (value) => String(BigInt(value) + 1n),
      address: () => encodeBase58(new Uint8Array(32).fill(3)),
      data: () => null,
    },
    "compressedAccount.data": {
      discriminatorHex: (value) => flipHexBit(value, 3),
      dataHash: key,
      data: (value) => encodeBase64(flipBit(decodeBase64(value), 64)),
    },
    poseidonProof: {
      siblings32B: (value) => value.with(20, key(value[20])),
      onchainRoot: key,
    },
  };
  for (const [part, fields] of Object.entries(mutations)) {
    const partOf = (bundle: any) => (part ? part.split(".").reduce((at, name) => at[name], bundle) : bundle);
    const names = Object.keys(partOf(proof)).filter((name) => name !== "unverified");
    assert.deepEqual(names.toSorted(), Object.keys(fields).toSorted(), `fields of "${part}"`);
    for (const [name, change] of [...Object.entries(fields), ["added", () => 1] as const]) {
      const clone = structuredClone(proof);
      partOf(clone)[name] = change(partOf(clone)[name]);
      const verdict = await verifyBloodProof(clone, options);
      assert.equal(verdict.valid, false, `changing ${part}.${name} has to be noticed`);
      if (name === "added") assert.match(failure(verdict), /UNKNOWN_UNSIGNED_FIELD/);
    }
  }

  const refused = async (change: (clone: any) => void, why: RegExp): Promise<void> => {
    const clone = structuredClone(proof);
    change(clone);
    assert.match(failure(await verifyBloodProof(clone, options)), why);
  };
  // Every byte of the data counts, also those that say that a token is frozen or has a delegate.
  const data = decodeBase64(proof.compressedAccount.data.data);
  for (let at = 0; at < data.byteLength; at += 1) {
    const changed = encodeBase64(flipBit(data, at));
    await refused(({ compressedAccount }) => (compressedAccount.data.data = changed), /^compressed_account_data: NOT_PROVEN/);
  }
  // A way that is too short or too long, and a leaf beside the tree that would lead to the same root.
  await refused(({ poseidonProof }) => poseidonProof.siblings32B.pop(), /A tree of 25 levels has no leaf 60124244/);
  await refused(({ poseidonProof }) => poseidonProof.siblings32B.push(encodeBase58(new Uint8Array(32))), /does not lead/);
  await refused(({ poseidonProof }) => (poseidonProof.siblings32B = []), /siblings32B has to be the list/);
  await refused(({ compressedAccount }) => (compressedAccount.leafIndex += 2 ** 26), /does not give its hash/);
  await refused(({ compressedAccount }) => (compressedAccount.leafIndex += 2 ** 32), /u32 value out of range/);
  // The slot at which our node looked is nothing that the proof shows.
  await refused((clone) => (clone.slot = clone.unverified.slot), /UNKNOWN_UNSIGNED_FIELD: Top-level field\(s\) \[slot\]/);
});

test("FORGERY: a compressed account that somebody makes up leads to a root that no tree has had", async () => {
  const { proof } = await compressedAccounts();
  const options = { trustedOnchainRoots: [proof.poseidonProof.onchainRoot] };
  const forged = structuredClone(proof);
  const { compressedAccount: account, poseidonProof: way } = forged;
  // A hundred times the amount, with the hash of the data, the leaf and the root that belong to it.
  const data = decodeBase64(account.data.data);
  writeU64LE(data, 64, Buffer.from(data).readBigUInt64LE(64) * 100n);
  account.data.data = encodeBase64(data);
  assert.match(failure(await verifyBloodProof(forged, options)), /^compressed_account_data: NOT_PROVEN/);
  const inField = (bytes: Uint8Array): Uint8Array => {
    const hash = keccak256(Uint8Array.of(...bytes, 255));
    hash[0] = 0;
    return hash;
  };
  const amount = new Uint8Array(32);
  amount.set(data.subarray(64, 72), 24);
  account.data.dataHash = encodeBase58(
    poseidonHash(inField(data.subarray(0, 32)), inField(data.subarray(32, 64)), amount),
  );
  assert.match(failure(await verifyBloodProof(forged, options)), /^compressed_account_leaf: /);
  account.hash = encodeBase58(computeCompressedAccountHash(account));
  assert.match(failure(await verifyBloodProof(forged, options)), /^poseidon_state_root: /);
  way.onchainRoot = rootAbove(forged);
  const verdict = await verifyBloodProof(forged, options);
  assert.equal(verdict.trustLevel, "untrusted_rejected");
  assert.match(failure(verdict), /^trusted_poseidon_root: UNTRUSTED_SIGNER/);
  assert.equal(verdict.checks.filter((check) => check.ok).length, 3);
});

test("COMPRESSED ACCOUNT: the roots of a tree are read out of its account, and only out of one of Light's own", async () => {
  const { tree, root, waiting } = await compressedAccounts();
  const roots = readStateTreeRoots(tree).map(encodeBase58);
  assert.equal(roots[0], root);
  assert.ok(roots.length > 1 && !roots.slice(1).includes(root), roots.join(", "));

  const data = decodeBase64(tree.data);
  const refused = (account: { owner: string; data: Uint8Array }, why: RegExp): void => {
    assert.throws(() => readStateTreeRoots(account), why);
  };
  refused({ owner: flipBase58Bit(tree.owner), data }, /not a state tree of Light/);
  // Another kind of account, and a tree that somebody else has made in the same program.
  refused({ owner: tree.owner, data: flipBit(data, 0) }, /not a state tree of Light/);
  refused({ owner: tree.owner, data: flipBit(data, 8) }, /not a state tree of Light/);
  refused({ owner: tree.owner, data: data.subarray(0, 300) }, /cut off/);
  refused({ owner: tree.owner, data: data.subarray(0, 500) }, /cut off/);

  // One in a tree that is filled in batches: its numbers are written the other way round.
  assert.equal(encodeBase58(computeCompressedAccountHash(waiting, true)), waiting.hash);
  assert.notEqual(encodeBase58(computeCompressedAccountHash(waiting)), waiting.hash);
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
  assert.equal(proofs.transaction.entrySets.length, 2);
  assert.equal(proofs.splitTransaction.entrySets.length, 3);
  assert.equal(proofs.account.lamports, "12345678901234567");
  assert.equal(proofs.noAccount.exists, false);
});
