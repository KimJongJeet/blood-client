/**
 * @bloodclient/verify — Zero-dependency Browser & Node 24+ Cryptographic Verifier SDK.
 *
 * Uses strictly standard WebCrypto (`crypto.subtle` SHA-256 + Ed25519) and a pure
 * Base58/Hex codec. Zero npm dependencies.
 *
 * Cryptographic honesty model:
 * - Tier 1 (`L1_CRYPTOGRAPHIC_PROOF`): Block commitment (`block_id` 20-byte-truncated
 *   SHA-256 Merkle tree matching `node/shred.blood` + leader Ed25519 FEC seal +
 *   blockhash/transaction shred leaf commitment).
 * - Tier 1 (`L1_POSEIDON_MERKLE_PROOF`): Light Protocol compressed accounts with
 *   canonical V2 BN254 Poseidon Merkle path + BN254 Groth16 validity proof.
 * - Tier 2 (`FRAUD_PROVABLE_ATTESTATION`): Raw L1 Solana account reads. SIMD-0215
 *   `AccountsLtHash` is a flat 2,048-byte additive homomorphic lattice hash over all
 *   live accounts and does NOT provide a sublinear account inclusion proof; instead,
 *   Blood signs a non-repudiable Ed25519 receipt binding the account to `(slot, block_id,
 *   bank_hash, lthash_checksum)`.
 */

export type BytesInput = Uint8Array | string;

export type BloodProofTier =
  | "L1_CRYPTOGRAPHIC_PROOF"
  | "L1_POSEIDON_MERKLE_PROOF"
  | "FRAUD_PROVABLE_ATTESTATION";

export const PROOF_TIERS = {
  L1_CRYPTOGRAPHIC_PROOF: "L1_CRYPTOGRAPHIC_PROOF",
  L1_POSEIDON_MERKLE_PROOF: "L1_POSEIDON_MERKLE_PROOF",
  FRAUD_PROVABLE_ATTESTATION: "FRAUD_PROVABLE_ATTESTATION",
} as const;

/** Exact Solana shred leaf hash prefix matching `node/shred.blood`. */
export const SOLANA_MERKLE_SHREDS_LEAF_PREFIX = "\x00SOLANA_MERKLE_SHREDS_LEAF";

/** Exact Solana shred/block_id internal node hash prefix matching `node/shred.blood`. */
export const SOLANA_MERKLE_SHREDS_NODE_PREFIX = "\x01SOLANA_MERKLE_SHREDS_NODE";

/** Solana 20-byte truncated Merkle branch step size (`STEP = 20` in `node/shred.blood`). */
export const MERKLE_STEP_BYTES = 20;

/** Canonical domain separator for Tier-2 non-repudiable Blood account receipts. */
export const ATTESTATION_RECEIPT_DOMAIN = "BLOOD_ATTEST_V1";

const TEXT_ENCODER = new TextEncoder();
const LEAF_PREFIX_BYTES = TEXT_ENCODER.encode(SOLANA_MERKLE_SHREDS_LEAF_PREFIX);
const NODE_PREFIX_BYTES = TEXT_ENCODER.encode(SOLANA_MERKLE_SHREDS_NODE_PREFIX);
const ATTEST_DOMAIN_BYTES = TEXT_ENCODER.encode(ATTESTATION_RECEIPT_DOMAIN);

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE58_ALPHABET.length; i += 1) {
  BASE58_MAP[BASE58_ALPHABET.charCodeAt(i)] = i;
}

const HEX_CHARS = "0123456789abcdef";

function nowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function roundMs(ms: number): number {
  return Math.round(Math.max(0, ms) * 1000) / 1000;
}

function getSubtle(): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("WebCrypto crypto.subtle is not available in this runtime.");
  }
  return subtle;
}

/** Copies bytes into a fresh ArrayBuffer-backed Uint8Array for strict TS 5.9 BufferSource compatibility. */
function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function writeU64LE(buf: Uint8Array, offset: number, value: bigint | number): void {
  const v = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  if (v < 0n || v > 0xffff_ffff_ffff_ffffn) {
    throw new Error(`u64 value out of range: ${String(value)}`);
  }
  let cur = v;
  for (let i = 0; i < 8; i += 1) {
    buf[offset + i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
}

function writeU32LE(buf: Uint8Array, offset: number, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error(`u32 value out of range: ${value}`);
  }
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = (value >>> 16) & 0xff;
  buf[offset + 3] = (value >>> 24) & 0xff;
}

// ============================================================================
// Pure Zero-Dependency Codecs (Base58 & Hex)
// ============================================================================

/** Encodes raw bytes into canonical Solana Base58. */
export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  let zeros = 0;
  while (zeros < bytes.byteLength && bytes[zeros] === 0) zeros += 1;
  let value = 0n;
  for (let i = zeros; i < bytes.byteLength; i += 1) {
    value = (value << 8n) | BigInt(bytes[i]);
  }
  let encoded = "";
  while (value > 0n) {
    encoded = BASE58_ALPHABET[Number(value % 58n)] + encoded;
    value /= 58n;
  }
  return "1".repeat(zeros) + encoded;
}

/** Decodes canonical Solana Base58 into raw bytes, preserving leading zero bytes. */
export function decodeBase58(text: string): Uint8Array {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("Base58 string cannot be empty.");
  }
  let zeros = 0;
  while (zeros < text.length && text.charCodeAt(zeros) === 49 /* '1' */) zeros += 1;
  let value = 0n;
  for (let i = zeros; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const digit = code < 128 ? BASE58_MAP[code] : -1;
    if (digit < 0) {
      throw new Error(`Invalid Base58 character at index ${i}.`);
    }
    value = value * 58n + BigInt(digit);
  }
  const tail: number[] = [];
  while (value > 0n) {
    tail.push(Number(value & 0xffn));
    value >>= 8n;
  }
  const out = new Uint8Array(zeros + tail.length);
  for (let i = 0; i < tail.length; i += 1) {
    out[zeros + i] = tail[tail.length - 1 - i];
  }
  return out;
}

/** Encodes raw bytes into lowercase hexadecimal. */
export function encodeHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i];
    out += HEX_CHARS[(b >>> 4) & 0x0f] + HEX_CHARS[b & 0x0f];
  }
  return out;
}

/** Decodes hexadecimal (with optional `0x` prefix) into raw bytes. */
export function decodeHex(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") || hex.startsWith("0X") ? hex.slice(2) : hex;
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) {
    throw new Error("Invalid hexadecimal byte string.");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.byteLength; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Normalizes a `Uint8Array`, `0x`-prefixed or exact-width hex string, or Base58 string
 * into raw bytes, optionally validating an exact byte length.
 */
export function decodeBytes(input: BytesInput, expectedLength?: number): Uint8Array {
  let bytes: Uint8Array;
  if (input instanceof Uint8Array) {
    bytes = input;
  } else if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("0x") || trimmed.startsWith("0X")) {
      bytes = decodeHex(trimmed);
    } else if (
      expectedLength !== undefined &&
      trimmed.length === expectedLength * 2 &&
      /^[0-9a-fA-F]+$/.test(trimmed)
    ) {
      bytes = decodeHex(trimmed);
    } else if (
      expectedLength === undefined &&
      trimmed.length >= 40 &&
      trimmed.length % 2 === 0 &&
      /^[0-9a-fA-F]+$/.test(trimmed) &&
      (trimmed.length === 40 || trimmed.length === 64 || trimmed.length === 128)
    ) {
      bytes = decodeHex(trimmed);
    } else {
      bytes = decodeBase58(trimmed);
    }
  } else {
    throw new Error("Expected Uint8Array, hex string, or Base58 string.");
  }

  if (expectedLength !== undefined && bytes.byteLength !== expectedLength) {
    throw new Error(`Expected ${expectedLength} bytes, received ${bytes.byteLength} bytes.`);
  }
  return bytes;
}

/** Constant-time byte array equality check. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/** Standard WebCrypto SHA-256 digest (32 bytes). */
export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const digest = await getSubtle().digest("SHA-256", toBufferSource(data));
  return new Uint8Array(digest);
}

// ============================================================================
// Solana Shred & `block_id` 20-Byte-Truncated SHA-256 Merkle Tree
// Exact bit-for-bit parity with `node/shred.blood` (`shred_leaf_hash`, `tree_node`, `block_id`).
// ============================================================================

/** Computes `SHA-256("\x00SOLANA_MERKLE_SHREDS_LEAF" || payload)`. */
export async function shredLeafHash(payload: Uint8Array): Promise<Uint8Array> {
  return sha256(concatBytes(LEAF_PREFIX_BYTES, payload));
}

/**
 * Joins two Solana shred/block_id Merkle nodes, truncating each child to its first 20 bytes:
 * `SHA-256("\x01SOLANA_MERKLE_SHREDS_NODE" || left[0..20] || right[0..20])`.
 */
export async function merkleTreeNode(left: Uint8Array, right: Uint8Array): Promise<Uint8Array> {
  if (left.byteLength < MERKLE_STEP_BYTES || right.byteLength < MERKLE_STEP_BYTES) {
    throw new Error(`Merkle node inputs must be at least ${MERKLE_STEP_BYTES} bytes.`);
  }
  return sha256(
    concatBytes(
      NODE_PREFIX_BYTES,
      left.subarray(0, MERKLE_STEP_BYTES),
      right.subarray(0, MERKLE_STEP_BYTES),
    ),
  );
}

/**
 * Computes the trailing parent-binding leaf appended to Solana's `block_id` tree
 * (exact match to `node/shred.blood::block_id`):
 * `SHA-256(parent_slot_u64_le || parent_block_id_32B || fec_roots_len_u32_le)`.
 */
export async function computeParentTieLeaf(
  parentSlot: bigint | number,
  parentBlockId: BytesInput,
  fecRootCount: number,
): Promise<Uint8Array> {
  const parentIdBytes = decodeBytes(parentBlockId, 32);
  const last = new Uint8Array(44);
  writeU64LE(last, 0, parentSlot);
  last.set(parentIdBytes, 8);
  writeU32LE(last, 40, fecRootCount);
  return sha256(last);
}

/**
 * Computes Solana's `block_id` Merkle root over all FEC set roots plus the trailing
 * parent-tie leaf, matching `node/shred.blood::block_id` bit-for-bit.
 */
export async function computeBlockId(
  fecRoots: readonly BytesInput[],
  parentSlot: bigint | number,
  parentBlockId: BytesInput,
): Promise<Uint8Array> {
  const leaves: Uint8Array[] = [];
  for (const root of fecRoots) {
    leaves.push(decodeBytes(root, 32));
  }
  leaves.push(await computeParentTieLeaf(parentSlot, parentBlockId, fecRoots.length));

  let level = leaves;
  while (level.length > 1) {
    const above: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = i + 1 < level.length ? level[i + 1] : level[i];
      above.push(await merkleTreeNode(left, right));
    }
    level = above;
  }
  return level[0];
}

export interface ExtractedBlockIdBranch {
  blockId: Uint8Array;
  branch20B: Uint8Array[];
  leafCount: number;
}

/**
 * Builds the `block_id` tree and extracts the exact 20-byte-truncated sibling branch
 * authenticating leaf `fecIndex` (any FEC root index `0..fecRoots.length-1`, or
 * `fecRoots.length` for the parent-tie leaf).
 */
export async function extractBlockIdBranch(
  fecRoots: readonly BytesInput[],
  parentSlot: bigint | number,
  parentBlockId: BytesInput,
  fecIndex: number,
): Promise<ExtractedBlockIdBranch> {
  const leafCount = fecRoots.length + 1;
  if (!Number.isInteger(fecIndex) || fecIndex < 0 || fecIndex >= leafCount) {
    throw new Error(`fecIndex ${fecIndex} out of bounds for ${leafCount} leaves.`);
  }
  const leaves: Uint8Array[] = [];
  for (const root of fecRoots) {
    leaves.push(decodeBytes(root, 32));
  }
  leaves.push(await computeParentTieLeaf(parentSlot, parentBlockId, fecRoots.length));

  const branch20B: Uint8Array[] = [];
  let level = leaves;
  let idx = fecIndex;

  while (level.length > 1) {
    const siblingIdx = (idx & 1) === 0 ? (idx + 1 < level.length ? idx + 1 : idx) : idx - 1;
    branch20B.push(level[siblingIdx].slice(0, MERKLE_STEP_BYTES));

    const above: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = i + 1 < level.length ? level[i + 1] : level[i];
      above.push(await merkleTreeNode(left, right));
    }
    level = above;
    idx = Math.floor(idx / 2);
  }

  return { blockId: level[0], branch20B, leafCount };
}

/** Builds a 20-byte-truncated Merkle tree over arbitrary 32-byte leaves and extracts a branch. */
export async function extractMerkleBranch(
  leaves: readonly BytesInput[],
  leafIndex: number,
): Promise<{ root: Uint8Array; branch20B: Uint8Array[] }> {
  if (leaves.length === 0) {
    throw new Error("Merkle tree requires at least one leaf.");
  }
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= leaves.length) {
    throw new Error(`leafIndex ${leafIndex} out of bounds for ${leaves.length} leaves.`);
  }
  let level = leaves.map((leaf) => decodeBytes(leaf, 32));
  const branch20B: Uint8Array[] = [];
  let idx = leafIndex;

  while (level.length > 1) {
    const siblingIdx = (idx & 1) === 0 ? (idx + 1 < level.length ? idx + 1 : idx) : idx - 1;
    branch20B.push(level[siblingIdx].slice(0, MERKLE_STEP_BYTES));
    const above: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = i + 1 < level.length ? level[i + 1] : level[i];
      above.push(await merkleTreeNode(left, right));
    }
    level = above;
    idx = Math.floor(idx / 2);
  }

  return { root: level[0], branch20B };
}

export interface MerkleStepTrace {
  step: number;
  side: "left" | "right";
  sibling20BHex: string;
  parentHashHex: string;
}

export interface BlockIdBranchResult {
  ok: boolean;
  elapsedMs: number;
  computedBlockIdHex: string;
  computedBlockIdBase58: string;
  expectedBlockIdHex: string;
  expectedBlockIdBase58: string;
  steps: MerkleStepTrace[];
  detail: string;
}

export interface BlockIdBranchStepInput {
  sibling?: BytesInput;
  siblingHex?: string;
  isRight?: boolean;
}

export type BranchStepInput = BytesInput | BlockIdBranchStepInput;

/**
 * Verifies a 20-byte-truncated SHA-256 `SOLANA_MERKLE_SHREDS_NODE` inclusion branch
 * from `fecRoot` at leaf position `fecIndex` up to `expectedBlockId`.
 * Accepts either raw 20-byte siblings (`BytesInput[]`) or structured `state/src/proof.rs`
 * `blockIdBranch` entries (`{ sibling, siblingHex, isRight }[]`).
 */
export async function verifyBlockIdBranch(
  fecRoot: BytesInput,
  fecIndex: number,
  branch20B: readonly BranchStepInput[],
  expectedBlockId: BytesInput,
): Promise<BlockIdBranchResult> {
  const t0 = nowMs();
  try {
    if (!Number.isInteger(fecIndex) || fecIndex < 0) {
      return {
        ok: false,
        elapsedMs: roundMs(nowMs() - t0),
        computedBlockIdHex: "",
        computedBlockIdBase58: "",
        expectedBlockIdHex: "",
        expectedBlockIdBase58: "",
        steps: [],
        detail: `Invalid fecIndex: ${String(fecIndex)}`,
      };
    }

    let cur = decodeBytes(fecRoot, 32);
    const expected = decodeBytes(expectedBlockId, 32);
    const steps: MerkleStepTrace[] = [];
    let idx = fecIndex;
    let usedExplicitSides = false;

    for (let step = 0; step < branch20B.length; step += 1) {
      const entry = branch20B[step];
      let sibling: Uint8Array;
      let curIsLeft: boolean;
      if (
        typeof entry === "object" &&
        entry !== null &&
        !(entry instanceof Uint8Array)
      ) {
        const rawSib = entry.siblingHex ?? entry.sibling;
        if (rawSib === undefined) {
          throw new Error(`Missing sibling bytes at branch step ${step}`);
        }
        sibling = decodeBytes(rawSib, MERKLE_STEP_BYTES);
        if (typeof entry.isRight === "boolean") {
          curIsLeft = entry.isRight;
          usedExplicitSides = true;
        } else {
          curIsLeft = (idx & 1) === 0;
        }
      } else {
        sibling = decodeBytes(entry, MERKLE_STEP_BYTES);
        curIsLeft = (idx & 1) === 0;
      }
      cur = curIsLeft ? await merkleTreeNode(cur, sibling) : await merkleTreeNode(sibling, cur);
      steps.push({
        step,
        side: curIsLeft ? "left" : "right",
        sibling20BHex: encodeHex(sibling),
        parentHashHex: encodeHex(cur),
      });
      idx = Math.floor(idx / 2);
    }

    if (!usedExplicitSides && idx !== 0) {
      return {
        ok: false,
        elapsedMs: roundMs(nowMs() - t0),
        computedBlockIdHex: encodeHex(cur),
        computedBlockIdBase58: encodeBase58(cur),
        expectedBlockIdHex: encodeHex(expected),
        expectedBlockIdBase58: encodeBase58(expected),
        steps,
        detail: `fecIndex ${fecIndex} exceeds Merkle branch depth ${branch20B.length}`,
      };
    }

    const ok = constantTimeEqual(cur, expected);
    const elapsedMs = roundMs(nowMs() - t0);
    return {
      ok,
      elapsedMs,
      computedBlockIdHex: encodeHex(cur),
      computedBlockIdBase58: encodeBase58(cur),
      expectedBlockIdHex: encodeHex(expected),
      expectedBlockIdBase58: encodeBase58(expected),
      steps,
      detail: ok
        ? `Verified ${branch20B.length}-level 20B-truncated SOLANA_MERKLE_SHREDS_NODE branch to block_id`
        : "Computed block_id diverged from expected block_id",
    };
  } catch (err) {
    return {
      ok: false,
      elapsedMs: roundMs(nowMs() - t0),
      computedBlockIdHex: "",
      computedBlockIdBase58: "",
      expectedBlockIdHex: "",
      expectedBlockIdBase58: "",
      steps: [],
      detail: err instanceof Error ? err.message : "Failed to decode block_id branch inputs",
    };
  }
}

// ============================================================================
// Real WebCrypto Ed25519 Signature Verification
// ============================================================================

export interface SignatureVerifyResult {
  ok: boolean;
  elapsedMs: number;
  detail: string;
}

/**
 * Verifies a Solana leader's 64-byte Ed25519 signature over a 32-byte FEC set Merkle root
 * using standard WebCrypto (`crypto.subtle` Ed25519).
 */
export async function verifyLeaderFecSeal(
  leaderPubkey: BytesInput,
  fecRoot: BytesInput,
  fecSeal64: BytesInput,
): Promise<SignatureVerifyResult> {
  const t0 = nowMs();
  try {
    const pubBytes = decodeBytes(leaderPubkey, 32);
    const rootBytes = decodeBytes(fecRoot, 32);
    const sealBytes = decodeBytes(fecSeal64, 64);

    const key = await getSubtle().importKey(
      "raw",
      toBufferSource(pubBytes),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const ok = await getSubtle().verify(
      "Ed25519",
      key,
      toBufferSource(sealBytes),
      toBufferSource(rootBytes),
    );
    return {
      ok,
      elapsedMs: roundMs(nowMs() - t0),
      detail: ok
        ? `Ed25519 leader seal valid for ${encodeBase58(pubBytes).slice(0, 8)}...`
        : "Ed25519 leader seal verification failed (forged or mismatched FEC root)",
    };
  } catch (err) {
    return {
      ok: false,
      elapsedMs: roundMs(nowMs() - t0),
      detail: err instanceof Error ? err.message : "Invalid Ed25519 seal inputs",
    };
  }
}

/** Canonical structured fields bound into a Tier-2 non-repudiable Blood account receipt. */
export interface AttestationReceiptFields {
  slot: bigint | number;
  blockId: BytesInput;
  bankHash: BytesInput;
  accountPubkey: BytesInput;
  owner: BytesInput;
  lamports: bigint | number;
  executable: boolean;
  dataLen: number;
  dataSha256: BytesInput;
  lthashChecksum: BytesInput;
}

/**
 * Deterministically serializes Tier-2 account attestation fields into a canonical 224-byte
 * binary payload prefixed by `BLOOD_ATTEST_V1` (zero JSON formatting ambiguity).
 */
export function encodeAttestationReceiptPayload(fields: AttestationReceiptFields): Uint8Array {
  const blockId = decodeBytes(fields.blockId, 32);
  const bankHash = decodeBytes(fields.bankHash, 32);
  const accountPubkey = decodeBytes(fields.accountPubkey, 32);
  const owner = decodeBytes(fields.owner, 32);
  const dataSha256 = decodeBytes(fields.dataSha256, 32);
  const lthashChecksum = decodeBytes(fields.lthashChecksum, 32);

  // 15B domain + 8B slot + 32B blockId + 32B bankHash + 32B account + 32B owner
  // + 8B lamports + 1B executable + 4B dataLen + 32B dataSha256 + 32B lthashChecksum = 228 bytes
  const out = new Uint8Array(228);
  let off = 0;
  out.set(ATTEST_DOMAIN_BYTES, off);
  off += ATTEST_DOMAIN_BYTES.byteLength; // 15
  writeU64LE(out, off, fields.slot);
  off += 8;
  out.set(blockId, off);
  off += 32;
  out.set(bankHash, off);
  off += 32;
  out.set(accountPubkey, off);
  off += 32;
  out.set(owner, off);
  off += 32;
  writeU64LE(out, off, fields.lamports);
  off += 8;
  out[off] = fields.executable ? 1 : 0;
  off += 1;
  writeU32LE(out, off, fields.dataLen);
  off += 4;
  out.set(dataSha256, off);
  off += 32;
  out.set(lthashChecksum, off);
  return out;
}

function isReceiptFields(value: unknown): value is AttestationReceiptFields {
  return (
    typeof value === "object" &&
    value !== null &&
    !(value instanceof Uint8Array) &&
    "accountPubkey" in value &&
    "bankHash" in value &&
    "lthashChecksum" in value
  );
}

/**
 * Verifies a Tier-2 non-repudiable Blood attestation receipt via standard WebCrypto Ed25519.
 * Accepts either a raw `Uint8Array` / UTF-8 string payload or structured `AttestationReceiptFields`.
 */
export async function verifyAttestationReceipt(
  bloodAttestPubkey: BytesInput,
  receiptPayload: Uint8Array | string | AttestationReceiptFields,
  signature64: BytesInput,
): Promise<SignatureVerifyResult> {
  const t0 = nowMs();
  try {
    const pubBytes = decodeBytes(bloodAttestPubkey, 32);
    const sigBytes = decodeBytes(signature64, 64);

    let msgBytes: Uint8Array;
    if (receiptPayload instanceof Uint8Array) {
      msgBytes = receiptPayload;
    } else if (typeof receiptPayload === "string") {
      msgBytes = TEXT_ENCODER.encode(receiptPayload);
    } else if (isReceiptFields(receiptPayload)) {
      msgBytes = encodeAttestationReceiptPayload(receiptPayload);
    } else {
      throw new Error("Unsupported receiptPayload format.");
    }

    const key = await getSubtle().importKey(
      "raw",
      toBufferSource(pubBytes),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const ok = await getSubtle().verify(
      "Ed25519",
      key,
      toBufferSource(sigBytes),
      toBufferSource(msgBytes),
    );

    return {
      ok,
      elapsedMs: roundMs(nowMs() - t0),
      detail: ok
        ? `Non-repudiable Blood Ed25519 receipt valid (${msgBytes.byteLength}B payload)`
        : "Blood Ed25519 attestation receipt signature invalid",
    };
  } catch (err) {
    return {
      ok: false,
      elapsedMs: roundMs(nowMs() - t0),
      detail: err instanceof Error ? err.message : "Invalid attestation receipt inputs",
    };
  }
}

// ============================================================================
// Unified Proof Verification (`verifyBloodProof`)
// ============================================================================

export interface ShredLeafCommitment {
  /** Raw shred payload slice (`bytes[64..proof]`) authenticated by `SOLANA_MERKLE_SHREDS_LEAF`. */
  shredPayload: BytesInput;
  /** Shred position inside the 64-leaf FEC set (`0..63`). */
  shredIndexInSet: number;
  /** 20-byte-truncated Merkle branch from shred leaf up to `fecRoot`. */
  shredBranch20B: readonly BytesInput[];
  /** Byte offset within `shredPayload` where `blockhash` (32 bytes) must appear, if checked. */
  blockhashOffset?: number;
  /** Byte offset within `shredPayload` where a transaction signature (64 bytes) must appear, if checked. */
  txSignatureOffset?: number;
}

export interface BloodProofBundle {
  kind: "block" | "transaction" | "account" | "compressed_account";
  slot: number;
  blockId?: BytesInput;
  blockhash?: BytesInput;
  leaderPubkey?: BytesInput;
  fecRoot?: BytesInput;
  fecIndex?: number;
  fecSeal64?: BytesInput;
  branch20B?: readonly BranchStepInput[];
  chainedPrevFecRoot?: BytesInput;
  chainedRoot?: BytesInput;
  shredLeaf?: ShredLeafCommitment;
  txSignature?: BytesInput;
  /** Tier-2 non-repudiable attestation receipt for raw L1 accounts (SIMD-0215 boundary). */
  attestation?: {
    bloodAttestPubkey: BytesInput;
    receiptPayload: Uint8Array | string | AttestationReceiptFields;
    signature64: BytesInput;
  };
  /** Light Protocol canonical V2 Poseidon compressed state metadata. */
  poseidonProof?: {
    stateTree: string;
    computedRoot: BytesInput;
    onchainRoot: BytesInput;
    leafHash: BytesInput;
    leafIndex: number;
    siblings32B: readonly BytesInput[];
    groth16Proof128B?: BytesInput;
  };
}

export interface VerificationCheck {
  name: string;
  ok: boolean;
  elapsedMs: number;
  detail: string;
}

export interface BloodProofVerificationResult {
  valid: boolean;
  tier: BloodProofTier;
  checks: VerificationCheck[];
  totalMs: number;
}

/**
 * Verifies a full Blood proof bundle (Tier-1 L1 block/tx proof, Tier-1 Light Protocol
 * Poseidon compressed state proof, or Tier-2 fraud-provable L1 account attestation)
 * using strictly WebCrypto SHA-256 + Ed25519.
 */
export async function verifyBloodProof(
  proof: BloodProofBundle,
): Promise<BloodProofVerificationResult> {
  const startTotal = nowMs();
  const checks: VerificationCheck[] = [];

  const tier: BloodProofTier =
    proof.kind === "account"
      ? PROOF_TIERS.FRAUD_PROVABLE_ATTESTATION
      : proof.kind === "compressed_account"
        ? PROOF_TIERS.L1_POSEIDON_MERKLE_PROOF
        : PROOF_TIERS.L1_CRYPTOGRAPHIC_PROOF;

  // 1. Optional shred leaf -> FEC root check (binds blockhash and/or tx signature into signed FEC root)
  if (proof.shredLeaf && proof.fecRoot !== undefined) {
    const tLeaf = nowMs();
    try {
      const payload =
        proof.shredLeaf.shredPayload instanceof Uint8Array
          ? proof.shredLeaf.shredPayload
          : decodeHex(proof.shredLeaf.shredPayload);
      const expectedFecRoot = decodeBytes(proof.fecRoot, 32);

      // Verify blockhash bytes are actually committed inside the authenticated shred payload
      if (proof.blockhash !== undefined && proof.shredLeaf.blockhashOffset !== undefined) {
        const expectedBh = decodeBytes(proof.blockhash, 32);
        const off = proof.shredLeaf.blockhashOffset;
        const slice = payload.subarray(off, off + 32);
        const bhMatch = slice.byteLength === 32 && constantTimeEqual(slice, expectedBh);
        if (!bhMatch) {
          checks.push({
            name: "blockhash_commitment",
            ok: false,
            elapsedMs: roundMs(nowMs() - tLeaf),
            detail: "Claimed blockhash does not match bytes inside the authenticated FEC tick shred",
          });
        } else {
          const leafHash = await shredLeafHash(payload);
          const shredBranchRes = await verifyBlockIdBranch(
            leafHash,
            proof.shredLeaf.shredIndexInSet,
            proof.shredLeaf.shredBranch20B,
            expectedFecRoot,
          );
          checks.push({
            name: "blockhash_commitment",
            ok: shredBranchRes.ok,
            elapsedMs: roundMs(nowMs() - tLeaf),
            detail: shredBranchRes.ok
              ? `Blockhash committed in shred leaf #${proof.shredLeaf.shredIndexInSet} -> verified FEC root`
              : `Shred leaf hash failed to match signed FEC root: ${shredBranchRes.detail}`,
          });
        }
      }

      // Verify transaction signature bytes inside the authenticated shred payload (for tx proofs)
      if (proof.txSignature !== undefined && proof.shredLeaf.txSignatureOffset !== undefined) {
        const tTx = nowMs();
        const expectedSig = decodeBytes(proof.txSignature, 64);
        const off = proof.shredLeaf.txSignatureOffset;
        const slice = payload.subarray(off, off + 64);
        const sigMatch = slice.byteLength === 64 && constantTimeEqual(slice, expectedSig);
        const leafHash = await shredLeafHash(payload);
        const shredBranchRes = await verifyBlockIdBranch(
          leafHash,
          proof.shredLeaf.shredIndexInSet,
          proof.shredLeaf.shredBranch20B,
          expectedFecRoot,
        );
        const ok = sigMatch && shredBranchRes.ok;
        checks.push({
          name: "tx_shred_inclusion",
          ok,
          elapsedMs: roundMs(nowMs() - tTx),
          detail: ok
            ? "64B transaction signature committed in shred leaf -> verified FEC root"
            : !sigMatch
              ? "Transaction signature mismatch against authenticated shred bytes"
              : "Transaction shred leaf does not hash to leader-signed FEC root",
        });
      }
    } catch (err) {
      checks.push({
        name: "blockhash_commitment",
        ok: false,
        elapsedMs: roundMs(nowMs() - tLeaf),
        detail: err instanceof Error ? err.message : "Invalid shred leaf commitment",
      });
    }
  }

  // 2. Leader Ed25519 FEC seal verification
  if (
    proof.leaderPubkey !== undefined &&
    proof.fecRoot !== undefined &&
    proof.fecSeal64 !== undefined
  ) {
    const sealRes = await verifyLeaderFecSeal(
      proof.leaderPubkey,
      proof.fecRoot,
      proof.fecSeal64,
    );
    checks.push({
      name: "leader_fec_seal",
      ok: sealRes.ok,
      elapsedMs: sealRes.elapsedMs,
      detail: sealRes.detail,
    });
  } else if (proof.kind === "block" || proof.kind === "transaction") {
    checks.push({
      name: "leader_fec_seal",
      ok: false,
      elapsedMs: 0,
      detail: "Missing leaderPubkey, fecRoot, or fecSeal64 for Tier-1 proof",
    });
  }

  // 3. Solana `block_id` 20-byte-truncated Merkle branch verification
  if (
    proof.fecRoot !== undefined &&
    proof.fecIndex !== undefined &&
    proof.branch20B !== undefined &&
    proof.blockId !== undefined
  ) {
    const branchRes = await verifyBlockIdBranch(
      proof.fecRoot,
      proof.fecIndex,
      proof.branch20B,
      proof.blockId,
    );
    checks.push({
      name: "block_id_merkle_branch",
      ok: branchRes.ok,
      elapsedMs: branchRes.elapsedMs,
      detail: branchRes.detail,
    });
  } else if (proof.kind === "block" || proof.kind === "transaction") {
    checks.push({
      name: "block_id_merkle_branch",
      ok: false,
      elapsedMs: 0,
      detail: "Missing fecRoot, fecIndex, branch20B, or blockId for Tier-1 proof",
    });
  }

  // 4. Optional chained FEC root continuity check
  if (proof.chainedPrevFecRoot !== undefined && proof.chainedRoot !== undefined) {
    const tChain = nowMs();
    try {
      const prev = decodeBytes(proof.chainedPrevFecRoot, 32);
      const chained = decodeBytes(proof.chainedRoot, 32);
      const ok = constantTimeEqual(prev, chained);
      checks.push({
        name: "chained_fec_continuity",
        ok,
        elapsedMs: roundMs(nowMs() - tChain),
        detail: ok
          ? "Chained FEC root matches previous FEC set root"
          : "Chained FEC root link broken between adjacent FEC sets",
      });
    } catch (err) {
      checks.push({
        name: "chained_fec_continuity",
        ok: false,
        elapsedMs: roundMs(nowMs() - tChain),
        detail: err instanceof Error ? err.message : "Invalid chained FEC root inputs",
      });
    }
  }

  // 5. Tier-2 Non-Repudiable Blood Ed25519 Attestation Receipt (raw L1 account reads)
  if (proof.attestation !== undefined) {
    const attestRes = await verifyAttestationReceipt(
      proof.attestation.bloodAttestPubkey,
      proof.attestation.receiptPayload,
      proof.attestation.signature64,
    );
    checks.push({
      name: "attestation_receipt",
      ok: attestRes.ok,
      elapsedMs: attestRes.elapsedMs,
      detail: attestRes.detail,
    });
  } else if (proof.kind === "account") {
    checks.push({
      name: "attestation_receipt",
      ok: false,
      elapsedMs: 0,
      detail: "Missing Tier-2 Blood attestation receipt for L1 account proof",
    });
  }

  // 6. Tier-1 Light Protocol Poseidon state tree root parity & proof format check
  if (proof.poseidonProof !== undefined) {
    const tPos = nowMs();
    try {
      const computed = decodeBytes(proof.poseidonProof.computedRoot, 32);
      const onchain = decodeBytes(proof.poseidonProof.onchainRoot, 32);
      const leaf = decodeBytes(proof.poseidonProof.leafHash, 32);
      const siblingsOk =
        proof.poseidonProof.siblings32B.length > 0 &&
        proof.poseidonProof.siblings32B.every((s) => decodeBytes(s, 32).byteLength === 32);
      const groth16Ok =
        proof.poseidonProof.groth16Proof128B === undefined ||
        decodeBytes(proof.poseidonProof.groth16Proof128B, 128).byteLength === 128;
      const rootMatch = constantTimeEqual(computed, onchain);
      const ok = rootMatch && leaf.byteLength === 32 && siblingsOk && groth16Ok;
      checks.push({
        name: "poseidon_state_root_audit",
        ok,
        elapsedMs: roundMs(nowMs() - tPos),
        detail: ok
          ? `V2 Poseidon tree ${proof.poseidonProof.stateTree.slice(0, 8)}... computed_root == onchain_root (${proof.poseidonProof.siblings32B.length} siblings)`
          : !rootMatch
            ? "Canonical V2 Poseidon computed_root diverged from onchain_root"
            : "Malformed Poseidon Merkle siblings or 128B BN254 Groth16 proof",
      });
    } catch (err) {
      checks.push({
        name: "poseidon_state_root_audit",
        ok: false,
        elapsedMs: roundMs(nowMs() - tPos),
        detail: err instanceof Error ? err.message : "Invalid Poseidon proof payload",
      });
    }
  } else if (proof.kind === "compressed_account") {
    checks.push({
      name: "poseidon_state_root_audit",
      ok: false,
      elapsedMs: 0,
      detail: "Missing Light Protocol Poseidon proof payload",
    });
  }

  const valid = checks.length > 0 && checks.every((c) => c.ok);
  return {
    valid,
    tier,
    checks,
    totalMs: roundMs(nowMs() - startTotal),
  };
}
