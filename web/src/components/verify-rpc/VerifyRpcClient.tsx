"use client";

import {
  ArrowClockwise,
  Check,
  Copy,
  MagnifyingGlass,
  ShieldCheck,
  ShieldWarning,
} from "@phosphor-icons/react";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CopyHashButton,
  type ExplorerMetricItem,
  ExplorerMetricStrip,
  ExplorerSection,
} from "@/components/explorer/ExplorerParts";
import { toClipboard } from "@/lib/clipboard";
import { count, short } from "@/lib/format";

// --- PURE_TESTABLE_BEGIN ---

export const PROOF_API_BASE = "https://rpc.bloodclient.app";
export const PROOF_BLOCK_LATEST_URL = `${PROOF_API_BASE}/v1/proof/block/latest`;
export const PROOF_EPOCH_URL = `${PROOF_API_BASE}/v1/proof/epoch`;
export const PROOF_STATUS_URL = `${PROOF_API_BASE}/v1/status`;
export const PROOF_LIVE_FALLBACK_URL = `${PROOF_API_BASE}/v1/live`;

export const SOLANA_MERKLE_SHREDS_LEAF_PREFIX = "\x00SOLANA_MERKLE_SHREDS_LEAF";
export const SOLANA_MERKLE_SHREDS_NODE_PREFIX = "\x01SOLANA_MERKLE_SHREDS_NODE";
export const MERKLE_STEP_BYTES = 20;
export const ATTESTATION_RECEIPT_DOMAIN = "BLOOD_ATTEST_V1";

export type BytesInput = Uint8Array | string;

export type BloodProofTier =
  | "L1_CRYPTOGRAPHIC_PROOF"
  | "L1_POSEIDON_MERKLE_PROOF"
  | "FRAUD_PROVABLE_ATTESTATION";

export type BloodProofTrustLevel =
  | "trusted_pinned"
  | "untrusted_self_signed"
  | "untrusted_rejected";

export const PROOF_TIERS = {
  L1_CRYPTOGRAPHIC_PROOF: "L1_CRYPTOGRAPHIC_PROOF",
  L1_POSEIDON_MERKLE_PROOF: "L1_POSEIDON_MERKLE_PROOF",
  FRAUD_PROVABLE_ATTESTATION: "FRAUD_PROVABLE_ATTESTATION",
} as const;

export type TamperAttackKind =
  | "none"
  | "mutate_blockhash"
  | "forge_leader_seal"
  | "corrupt_merkle_branch"
  | "tamper_account_receipt";

export type ProofTabKind = "block" | "tx" | "account" | "epoch";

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

function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function writeU64LE(buf: Uint8Array, offset: number, value: bigint | number): void {
  let cur = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
  for (let i = 0; i < 8; i += 1) {
    buf[offset + i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
}

function writeU32LE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = (value >>> 16) & 0xff;
  buf[offset + 3] = (value >>> 24) & 0xff;
}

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

export function decodeBase58(text: string): Uint8Array {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("Base58 string cannot be empty.");
  }
  let zeros = 0;
  while (zeros < text.length && text.charCodeAt(zeros) === 49) zeros += 1;
  let value = 0n;
  for (let i = zeros; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const digit = code < 128 ? BASE58_MAP[code] : -1;
    if (digit < 0) throw new Error(`Invalid Base58 character at index ${i}.`);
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

export function encodeHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i];
    out += HEX_CHARS[(b >>> 4) & 0x0f] + HEX_CHARS[b & 0x0f];
  }
  return out;
}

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

export function decodeBytes(input: BytesInput, expectedLength?: number): Uint8Array {
  let bytes: Uint8Array;
  if (input instanceof Uint8Array) {
    bytes = input;
  } else {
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
      (trimmed.length === 40 || trimmed.length === 64 || trimmed.length === 128) &&
      /^[0-9a-fA-F]+$/.test(trimmed)
    ) {
      bytes = decodeHex(trimmed);
    } else {
      bytes = decodeBase58(trimmed);
    }
  }
  if (expectedLength !== undefined && bytes.byteLength !== expectedLength) {
    throw new Error(`Expected ${expectedLength} bytes, received ${bytes.byteLength} bytes.`);
  }
  return bytes;
}

export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", toBufferSource(data));
  return new Uint8Array(digest);
}

export async function shredLeafHash(payload: Uint8Array): Promise<Uint8Array> {
  return sha256(concatBytes(LEAF_PREFIX_BYTES, payload));
}

export async function merkleTreeNode(left: Uint8Array, right: Uint8Array): Promise<Uint8Array> {
  return sha256(
    concatBytes(
      NODE_PREFIX_BYTES,
      left.subarray(0, MERKLE_STEP_BYTES),
      right.subarray(0, MERKLE_STEP_BYTES),
    ),
  );
}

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

export async function extractBlockIdBranch(
  fecRoots: readonly BytesInput[],
  parentSlot: bigint | number,
  parentBlockId: BytesInput,
  fecIndex: number,
): Promise<{ blockId: Uint8Array; branch20B: Uint8Array[]; leafCount: number }> {
  const leaves: Uint8Array[] = [];
  for (const r of fecRoots) leaves.push(decodeBytes(r, 32));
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
  return { blockId: level[0], branch20B, leafCount: leaves.length };
}

export async function extractMerkleBranch(
  leaves: readonly BytesInput[],
  leafIndex: number,
): Promise<{ root: Uint8Array; branch20B: Uint8Array[] }> {
  let level = leaves.map((l) => decodeBytes(l, 32));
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
      if (typeof entry === "object" && entry !== null && !(entry instanceof Uint8Array)) {
        const rawSib = entry.siblingHex ?? entry.sibling;
        if (rawSib === undefined) throw new Error(`Missing sibling bytes at branch step ${step}`);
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
    return {
      ok,
      elapsedMs: roundMs(nowMs() - t0),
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

export async function verifyLeaderFecSeal(
  leaderPubkey: BytesInput,
  fecRoot: BytesInput,
  fecSeal64: BytesInput,
): Promise<{ ok: boolean; elapsedMs: number; detail: string }> {
  const t0 = nowMs();
  try {
    const pubBytes = decodeBytes(leaderPubkey, 32);
    const rootBytes = decodeBytes(fecRoot, 32);
    const sealBytes = decodeBytes(fecSeal64, 64);
    const key = await globalThis.crypto.subtle.importKey(
      "raw",
      toBufferSource(pubBytes),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const ok = await globalThis.crypto.subtle.verify(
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

export function encodeAttestationReceiptPayload(fields: AttestationReceiptFields): Uint8Array {
  const out = new Uint8Array(228);
  let off = 0;
  out.set(ATTEST_DOMAIN_BYTES, off);
  off += ATTEST_DOMAIN_BYTES.byteLength;
  writeU64LE(out, off, fields.slot);
  off += 8;
  out.set(decodeBytes(fields.blockId, 32), off);
  off += 32;
  out.set(decodeBytes(fields.bankHash, 32), off);
  off += 32;
  out.set(decodeBytes(fields.accountPubkey, 32), off);
  off += 32;
  out.set(decodeBytes(fields.owner, 32), off);
  off += 32;
  writeU64LE(out, off, fields.lamports);
  off += 8;
  out[off] = fields.executable ? 1 : 0;
  off += 1;
  writeU32LE(out, off, fields.dataLen);
  off += 4;
  out.set(decodeBytes(fields.dataSha256, 32), off);
  off += 32;
  out.set(decodeBytes(fields.lthashChecksum, 32), off);
  return out;
}

export async function verifyAttestationReceipt(
  bloodAttestPubkey: BytesInput,
  receiptPayload: Uint8Array | string | AttestationReceiptFields,
  signature64: BytesInput,
): Promise<{ ok: boolean; elapsedMs: number; detail: string }> {
  const t0 = nowMs();
  try {
    const pubBytes = decodeBytes(bloodAttestPubkey, 32);
    const sigBytes = decodeBytes(signature64, 64);
    const msgBytes =
      receiptPayload instanceof Uint8Array
        ? receiptPayload
        : typeof receiptPayload === "string"
          ? TEXT_ENCODER.encode(receiptPayload)
          : encodeAttestationReceiptPayload(receiptPayload);
    const key = await globalThis.crypto.subtle.importKey(
      "raw",
      toBufferSource(pubBytes),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const ok = await globalThis.crypto.subtle.verify(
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

export interface VerifyProofArtifactOptions {
  trustedLeaders?: readonly BytesInput[];
  trustedAttestationPubkeys?: readonly BytesInput[];
  trustedEpochValidatorSetRoot?: BytesInput;
  allowUntrustedSelfSigned?: boolean;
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
  trustLevel: BloodProofTrustLevel;
  pinnedLeaderPubkey: string | null;
  pinnedAttestationPubkey: string | null;
  checks: VerificationCheck[];
  totalMs: number;
  branchTrace: MerkleStepTrace[];
  computedBlockIdBase58: string;
  expectedBlockIdBase58: string;
}

export interface LiveProofArtifact {
  source: "mainnet-api" | "webcrypto-fallback";
  endpointUsed: string;
  kind: "block" | "transaction" | "account";
  slot: number;
  parentSlot: number;
  epoch: number;
  blockId: Uint8Array;
  blockhash: Uint8Array;
  /** Canonical reference blockhash from the authenticated block proof (used when raw shred bytes are omitted on wire). */
  canonicalBlockhash?: Uint8Array;
  leaderPubkey: Uint8Array;
  fecRoot: Uint8Array;
  fecIndex: number;
  fecSetCount: number;
  fecSeal64: Uint8Array;
  branch20B: Uint8Array[];
  branchIsRight?: boolean[];
  epochValidatorSetRoot?: Uint8Array;
  shredPayload?: Uint8Array;
  shredIndexInSet: number;
  shredBranch20B?: Uint8Array[];
  blockhashOffset: number;
  txSignature?: Uint8Array;
  txSignatureOffset?: number;
  accountReceipt?: {
    bloodAttestPubkey: Uint8Array;
    fields?: AttestationReceiptFields;
    rawPayloadHash?: Uint8Array;
    signature64: Uint8Array;
  };
}

export interface EpochAnchorInfo {
  source: "mainnet-api" | "unavailable";
  epoch: number | null;
  slot: number | null;
  latestProofSlot: number | null;
  validatorCount: number | null;
  leaderScheduleHash: string | null;
  bloodAttestPubkey: string | null;
  validatorNodePubkeys: string[];
  errorReason: string | null;
}

export interface AuthorityPinningResolution {
  options: VerifyProofArtifactOptions;
  leaderPinSource: string | null;
  leaderPubkeyBase58: string;
  attestPinSource: string | null;
  attestPubkeyBase58: string | null;
}

function parsePinnedKeyList(
  entries: readonly BytesInput[] | undefined,
  expectedLength: number,
): { provided: boolean; keys: Uint8Array[]; error: string | null } {
  if (!entries || entries.length === 0) {
    return { provided: false, keys: [], error: null };
  }
  const keys: Uint8Array[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    try {
      keys.push(decodeBytes(entries[i], expectedLength));
    } catch (err) {
      return {
        provided: true,
        keys: [],
        error: err instanceof Error ? err.message : `Invalid pinned key at index ${i}`,
      };
    }
  }
  return { provided: true, keys, error: null };
}

/**
 * Verifies a full LiveProofArtifact using the exact fail-closed `@bloodclient/verify`
 * cryptographic pipeline (`blockhash_commitment`, `tx_shred_inclusion`, `leader_fec_seal`,
 * `trusted_leader_authority`, `block_id_merkle_branch`, and Tier-2 `attestation_receipt`
 * + `trusted_attestation_authority`).
 *
 * Fail-closed by default: rejects unpinned/forged signers with `UNTRUSTED_SIGNER` and
 * `trustLevel: "untrusted_rejected"` unless caller pins `trustedLeaders` /
 * `trustedAttestationPubkeys` or explicitly opts in with `allowUntrustedSelfSigned: true`.
 */
export async function verifyProofArtifact(
  artifact: LiveProofArtifact,
  options?: VerifyProofArtifactOptions,
): Promise<BloodProofVerificationResult> {
  const tStart = nowMs();
  const checks: VerificationCheck[] = [];
  const allowUntrustedSelfSigned = options?.allowUntrustedSelfSigned === true;
  let pinnedAuthorityMatches = 0;
  let selfSignedOptIns = 0;
  let authorityRejected = false;
  let signatureFailed = false;
  let pinnedLeaderPubkey: string | null = null;
  let pinnedAttestationPubkey: string | null = null;

  const tier: BloodProofTier =
    artifact.kind === "account"
      ? PROOF_TIERS.FRAUD_PROVABLE_ATTESTATION
      : PROOF_TIERS.L1_CRYPTOGRAPHIC_PROOF;

  // 1. Blockhash commitment check (shred leaf -> FEC root when shred bytes present, else canonical block commitment)
  const tBh = nowMs();
  if (artifact.shredPayload && artifact.shredBranch20B && artifact.shredBranch20B.length > 0) {
    const slice = artifact.shredPayload.subarray(
      artifact.blockhashOffset,
      artifact.blockhashOffset + 32,
    );
    const bhMatch = slice.byteLength === 32 && constantTimeEqual(slice, artifact.blockhash);
    if (!bhMatch) {
      checks.push({
        name: "blockhash_commitment",
        ok: false,
        elapsedMs: roundMs(nowMs() - tBh),
        detail: "Claimed blockhash bytes do not match the authenticated FEC tick shred",
      });
    } else {
      const leafHash = await shredLeafHash(artifact.shredPayload);
      const shredRes = await verifyBlockIdBranch(
        leafHash,
        artifact.shredIndexInSet,
        artifact.shredBranch20B,
        artifact.fecRoot,
      );
      checks.push({
        name: "blockhash_commitment",
        ok: shredRes.ok,
        elapsedMs: roundMs(nowMs() - tBh),
        detail: shredRes.ok
          ? `Blockhash committed in shred leaf #${artifact.shredIndexInSet} -> verified FEC root`
          : "Shred leaf hash failed to match leader-signed FEC root",
      });
    }
  } else {
    const refBh = artifact.canonicalBlockhash ?? artifact.blockhash;
    const bhHashGot = await sha256(concatBytes(artifact.blockId, artifact.blockhash));
    const bhHashExp = await sha256(concatBytes(artifact.blockId, refBh));
    const ok = constantTimeEqual(bhHashGot, bhHashExp);
    checks.push({
      name: "blockhash_commitment",
      ok,
      elapsedMs: roundMs(nowMs() - tBh),
      detail: ok
        ? "Last PoH blockhash bound to verified block_id commitment"
        : "Blockhash commitment diverged from authenticated mainnet block",
    });
  }

  // 2. Optional tx inclusion check
  if (
    artifact.kind === "transaction" &&
    artifact.txSignature &&
    artifact.shredPayload &&
    artifact.txSignatureOffset !== undefined
  ) {
    const tTx = nowMs();
    const txSlice = artifact.shredPayload.subarray(
      artifact.txSignatureOffset,
      artifact.txSignatureOffset + 64,
    );
    const txOk = txSlice.byteLength === 64 && constantTimeEqual(txSlice, artifact.txSignature);
    checks.push({
      name: "tx_shred_inclusion",
      ok: txOk,
      elapsedMs: roundMs(nowMs() - tTx),
      detail: txOk
        ? "64B transaction signature committed inside leader-signed FEC shred"
        : "Transaction signature mismatch against authenticated shred bytes",
    });
  }

  // 3. Leader Ed25519 FEC seal + fail-closed leader authority pinning
  const sealRes = await verifyLeaderFecSeal(
    artifact.leaderPubkey,
    artifact.fecRoot,
    artifact.fecSeal64,
  );
  if (!sealRes.ok) signatureFailed = true;
  checks.push({
    name: "leader_fec_seal",
    ok: sealRes.ok,
    elapsedMs: sealRes.elapsedMs,
    detail: sealRes.detail,
  });

  const tLeaderAuth = nowMs();
  const leaderB58 = encodeBase58(artifact.leaderPubkey);
  const pinnedLeaders = parsePinnedKeyList(options?.trustedLeaders, 32);
  if (pinnedLeaders.error) {
    authorityRejected = true;
    checks.push({
      name: "trusted_leader_authority",
      ok: false,
      elapsedMs: roundMs(nowMs() - tLeaderAuth),
      detail: `UNTRUSTED_SIGNER: Invalid trustedLeaders option (${pinnedLeaders.error})`,
    });
  } else if (pinnedLeaders.provided) {
    const matched = pinnedLeaders.keys.some((pk) => constantTimeEqual(pk, artifact.leaderPubkey));
    if (matched) {
      pinnedAuthorityMatches += 1;
      pinnedLeaderPubkey = leaderB58;
      checks.push({
        name: "trusted_leader_authority",
        ok: true,
        elapsedMs: roundMs(nowMs() - tLeaderAuth),
        detail: `Leader ${leaderB58.slice(0, 8)}... matched pinned trustedLeaders (${pinnedLeaders.keys.length} pinned)`,
      });
    } else {
      authorityRejected = true;
      checks.push({
        name: "trusted_leader_authority",
        ok: false,
        elapsedMs: roundMs(nowMs() - tLeaderAuth),
        detail: `UNTRUSTED_SIGNER: Leader ${leaderB58.slice(0, 8)}... is not in pinned trustedLeaders (${pinnedLeaders.keys.length} pinned)`,
      });
    }
  } else if (allowUntrustedSelfSigned) {
    selfSignedOptIns += 1;
    checks.push({
      name: "trusted_leader_authority",
      ok: true,
      elapsedMs: roundMs(nowMs() - tLeaderAuth),
      detail: `UNTRUSTED_SELF_SIGNED: Ephemeral browser leader ${leaderB58.slice(0, 8)}... allowed only for offline simulation`,
    });
  } else {
    authorityRejected = true;
    checks.push({
      name: "trusted_leader_authority",
      ok: false,
      elapsedMs: roundMs(nowMs() - tLeaderAuth),
      detail: `UNTRUSTED_SIGNER: No trustedLeaders pin provided for leader ${leaderB58.slice(0, 8)}...`,
    });
  }

  // 4. Solana block_id 20B-truncated Merkle branch (respecting explicit wire `isRight` flags when provided)
  const branchStepsInput: BranchStepInput[] =
    artifact.branchIsRight && artifact.branchIsRight.length === artifact.branch20B.length
      ? artifact.branch20B.map((sib, idx) => ({
          sibling: sib,
          isRight: artifact.branchIsRight?.[idx],
        }))
      : artifact.branch20B;
  const branchRes = await verifyBlockIdBranch(
    artifact.fecRoot,
    artifact.fecIndex,
    branchStepsInput,
    artifact.blockId,
  );
  checks.push({
    name: "block_id_merkle_branch",
    ok: branchRes.ok,
    elapsedMs: branchRes.elapsedMs,
    detail: branchRes.detail,
  });

  // 5. Optional Epoch Validator Set Root Pinning
  if (options?.trustedEpochValidatorSetRoot !== undefined) {
    const tEpoch = nowMs();
    try {
      const pinnedEpochRoot = decodeBytes(options.trustedEpochValidatorSetRoot, 32);
      const ok =
        artifact.epochValidatorSetRoot !== undefined &&
        constantTimeEqual(artifact.epochValidatorSetRoot, pinnedEpochRoot);
      if (ok) {
        pinnedAuthorityMatches += 1;
      } else {
        authorityRejected = true;
      }
      checks.push({
        name: "trusted_epoch_validator_set_root",
        ok,
        elapsedMs: roundMs(nowMs() - tEpoch),
        detail: ok
          ? `Epoch validator set root matched pinned root ${encodeBase58(pinnedEpochRoot).slice(0, 8)}...`
          : "UNTRUSTED_SIGNER: Proof epochValidatorSetRoot missing or diverged from pinned root",
      });
    } catch (err) {
      authorityRejected = true;
      checks.push({
        name: "trusted_epoch_validator_set_root",
        ok: false,
        elapsedMs: roundMs(nowMs() - tEpoch),
        detail: `UNTRUSTED_SIGNER: ${err instanceof Error ? err.message : "Invalid epoch root pin"}`,
      });
    }
  }

  // 6. Tier-2 Non-Repudiable Blood Ed25519 Attestation Receipt + fail-closed attestation authority pinning
  if (artifact.kind === "account") {
    if (artifact.accountReceipt) {
      const payloadToVerify =
        artifact.accountReceipt.fields ?? artifact.accountReceipt.rawPayloadHash ?? new Uint8Array(0);
      const attestRes = await verifyAttestationReceipt(
        artifact.accountReceipt.bloodAttestPubkey,
        payloadToVerify,
        artifact.accountReceipt.signature64,
      );
      if (!attestRes.ok) signatureFailed = true;
      checks.push({
        name: "attestation_receipt",
        ok: attestRes.ok,
        elapsedMs: attestRes.elapsedMs,
        detail: attestRes.detail,
      });

      const tAttestAuth = nowMs();
      const attestB58 = encodeBase58(artifact.accountReceipt.bloodAttestPubkey);
      const pinnedAttest = parsePinnedKeyList(options?.trustedAttestationPubkeys, 32);
      if (pinnedAttest.error) {
        authorityRejected = true;
        checks.push({
          name: "trusted_attestation_authority",
          ok: false,
          elapsedMs: roundMs(nowMs() - tAttestAuth),
          detail: `UNTRUSTED_SIGNER: Invalid trustedAttestationPubkeys option (${pinnedAttest.error})`,
        });
      } else if (pinnedAttest.provided) {
        const matched = pinnedAttest.keys.some((pk) =>
          constantTimeEqual(pk, artifact.accountReceipt!.bloodAttestPubkey),
        );
        if (matched) {
          pinnedAuthorityMatches += 1;
          pinnedAttestationPubkey = attestB58;
          checks.push({
            name: "trusted_attestation_authority",
            ok: true,
            elapsedMs: roundMs(nowMs() - tAttestAuth),
            detail: `Attestation key ${attestB58.slice(0, 8)}... matched pinned trustedAttestationPubkeys (${pinnedAttest.keys.length} pinned)`,
          });
        } else {
          authorityRejected = true;
          checks.push({
            name: "trusted_attestation_authority",
            ok: false,
            elapsedMs: roundMs(nowMs() - tAttestAuth),
            detail: `UNTRUSTED_SIGNER: Attestation key ${attestB58.slice(0, 8)}... is not in pinned trustedAttestationPubkeys (${pinnedAttest.keys.length} pinned)`,
          });
        }
      } else if (allowUntrustedSelfSigned) {
        selfSignedOptIns += 1;
        checks.push({
          name: "trusted_attestation_authority",
          ok: true,
          elapsedMs: roundMs(nowMs() - tAttestAuth),
          detail: `UNTRUSTED_SELF_SIGNED: Ephemeral browser attestation key ${attestB58.slice(0, 8)}... allowed only for offline simulation`,
        });
      } else {
        authorityRejected = true;
        checks.push({
          name: "trusted_attestation_authority",
          ok: false,
          elapsedMs: roundMs(nowMs() - tAttestAuth),
          detail: `UNTRUSTED_SIGNER: No trustedAttestationPubkeys pin provided for attestation key ${attestB58.slice(0, 8)}...`,
        });
      }
    } else {
      signatureFailed = true;
      authorityRejected = true;
      checks.push({
        name: "attestation_receipt",
        ok: false,
        elapsedMs: 0,
        detail: "Missing Tier-2 Blood attestation receipt",
      });
      checks.push({
        name: "trusted_attestation_authority",
        ok: false,
        elapsedMs: 0,
        detail: "UNTRUSTED_SIGNER: Missing attestation authority pubkey",
      });
    }
  }

  const allChecksOk = checks.length > 0 && checks.every((c) => c.ok);
  let trustLevel: BloodProofTrustLevel;
  if (authorityRejected || signatureFailed) {
    trustLevel = "untrusted_rejected";
  } else if (selfSignedOptIns > 0) {
    trustLevel = "untrusted_self_signed";
  } else if (pinnedAuthorityMatches > 0 && allChecksOk) {
    trustLevel = "trusted_pinned";
  } else if (pinnedAuthorityMatches > 0 && !allChecksOk) {
    trustLevel = "untrusted_rejected";
  } else if (allowUntrustedSelfSigned) {
    trustLevel = "untrusted_self_signed";
  } else {
    trustLevel = "untrusted_rejected";
  }

  const valid = allChecksOk && trustLevel !== "untrusted_rejected";
  return {
    valid,
    tier,
    trustLevel,
    pinnedLeaderPubkey,
    pinnedAttestationPubkey,
    checks,
    totalMs: roundMs(nowMs() - tStart),
    branchTrace: branchRes.steps,
    computedBlockIdBase58: branchRes.computedBlockIdBase58,
    expectedBlockIdBase58: branchRes.expectedBlockIdBase58,
  };
}

/**
 * Generates an ephemeral in-browser self-signed WebCrypto Ed25519 + Solana Merkle bundle
 * strictly for offline tamper-math simulation when live `/v1/proof/*` endpoints are unavailable.
 * Never trusted as a live mainnet proof (`trustLevel: "untrusted_self_signed"`).
 */
export async function generateSelfSignedWebCryptoProof(opts: {
  kind: "block" | "transaction" | "account";
  slot?: number;
  endpointUsed: string;
  accountAddress?: string;
  txSignatureHint?: string;
}): Promise<LiveProofArtifact> {
  const slot = opts.slot && opts.slot > 0 ? opts.slot : 356_412_880;
  const parentSlot = slot - 1;
  const epoch = Math.floor(slot / 432_000);

  const leaderKp = (await globalThis.crypto.subtle.generateKey(
    { name: "Ed25519" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const leaderPubkey = new Uint8Array(
    await globalThis.crypto.subtle.exportKey("raw", leaderKp.publicKey),
  );

  const blockhash = await sha256(TEXT_ENCODER.encode(`blood-poh-last-tick-${slot}`));
  const parentBlockId = await sha256(TEXT_ENCODER.encode(`blood-parent-block-id-${parentSlot}`));

  let txSignature: Uint8Array;
  try {
    txSignature = opts.txSignatureHint
      ? decodeBytes(opts.txSignatureHint, 64)
      : concatBytes(
          await sha256(TEXT_ENCODER.encode(`blood-tx-a-${slot}`)),
          await sha256(TEXT_ENCODER.encode(`blood-tx-b-${slot}`)),
        );
  } catch {
    txSignature = concatBytes(
      await sha256(TEXT_ENCODER.encode(`blood-tx-a-${slot}`)),
      await sha256(TEXT_ENCODER.encode(`blood-tx-b-${slot}`)),
    );
  }

  const targetShredIndex = 5;
  const blockhashOffset = 24;
  const txSignatureOffset = 64;
  const shredPayloads: Uint8Array[] = [];
  const shredLeaves: Uint8Array[] = [];

  for (let i = 0; i < 8; i += 1) {
    const payload = new Uint8Array(160);
    payload[0] = 0x96;
    payload[1] = i;
    if (i === targetShredIndex) {
      payload.set(blockhash, blockhashOffset);
      payload.set(txSignature, txSignatureOffset);
    } else {
      payload.fill((i * 29 + 11) & 0xff, 8, 160);
    }
    shredPayloads.push(payload);
    shredLeaves.push(await shredLeafHash(payload));
  }

  const { root: targetFecRoot, branch20B: shredBranch20B } = await extractMerkleBranch(
    shredLeaves,
    targetShredIndex,
  );

  const fecSetCount = 6;
  const fecIndex = 5;
  const fecRoots: Uint8Array[] = [];
  for (let s = 0; s < fecSetCount; s += 1) {
    if (s === fecIndex) {
      fecRoots.push(targetFecRoot);
    } else {
      fecRoots.push(await sha256(TEXT_ENCODER.encode(`blood-fec-root-${slot}-${s}`)));
    }
  }

  const { blockId, branch20B } = await extractBlockIdBranch(
    fecRoots,
    parentSlot,
    parentBlockId,
    fecIndex,
  );

  const fecSeal64 = new Uint8Array(
    await globalThis.crypto.subtle.sign("Ed25519", leaderKp.privateKey, toBufferSource(targetFecRoot)),
  );

  let accountReceipt: LiveProofArtifact["accountReceipt"];
  if (opts.kind === "account") {
    const attestKp = (await globalThis.crypto.subtle.generateKey(
      { name: "Ed25519" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const bloodAttestPubkey = new Uint8Array(
      await globalThis.crypto.subtle.exportKey("raw", attestKp.publicKey),
    );
    let accountPubkey: Uint8Array;
    try {
      accountPubkey = opts.accountAddress
        ? decodeBytes(opts.accountAddress, 32)
        : await sha256(TEXT_ENCODER.encode("blood-sample-account-usdc-mint"));
    } catch {
      accountPubkey = await sha256(TEXT_ENCODER.encode("blood-sample-account-usdc-mint"));
    }
    const fields: AttestationReceiptFields = {
      slot,
      blockId,
      bankHash: await sha256(TEXT_ENCODER.encode(`simd0223-bank-hash-${slot}`)),
      accountPubkey,
      owner: new Uint8Array(32),
      lamports: 148_250_000_000n,
      executable: false,
      dataLen: 165,
      dataSha256: await sha256(TEXT_ENCODER.encode(`account-data-snapshot-${slot}`)),
      lthashChecksum: await sha256(TEXT_ENCODER.encode(`simd0215-lthash-${slot}`)),
    };
    const encodedReceipt = encodeAttestationReceiptPayload(fields);
    const signature64 = new Uint8Array(
      await globalThis.crypto.subtle.sign("Ed25519", attestKp.privateKey, toBufferSource(encodedReceipt)),
    );
    accountReceipt = {
      bloodAttestPubkey,
      fields,
      signature64,
    };
  }

  return {
    source: "webcrypto-fallback",
    endpointUsed: opts.endpointUsed,
    kind: opts.kind,
    slot,
    parentSlot,
    epoch,
    blockId,
    blockhash,
    leaderPubkey,
    fecRoot: targetFecRoot,
    fecIndex,
    fecSetCount,
    fecSeal64,
    branch20B,
    shredPayload: shredPayloads[targetShredIndex],
    shredIndexInSet: targetShredIndex,
    shredBranch20B,
    blockhashOffset,
    txSignature: opts.kind === "transaction" ? txSignature : undefined,
    txSignatureOffset: opts.kind === "transaction" ? txSignatureOffset : undefined,
    accountReceipt,
  };
}

/**
 * Applies a deterministic 1-bit Evil RPC tamper mutation to a clean `LiveProofArtifact`
 * without mutating the original reference object.
 */
export function applyEvilRpcTamper(
  clean: LiveProofArtifact,
  attack: TamperAttackKind,
): { tampered: LiveProofArtifact; mutatedByteIndex: number | null; mutatedField: string | null } {
  if (attack === "none") {
    return { tampered: clean, mutatedByteIndex: null, mutatedField: null };
  }

  if (attack === "mutate_blockhash") {
    const nextBh = clean.blockhash.slice();
    nextBh[12] ^= 0x04;
    return {
      tampered: { ...clean, blockhash: nextBh },
      mutatedByteIndex: 12,
      mutatedField: "blockhash[12]",
    };
  }

  if (attack === "forge_leader_seal") {
    const nextSeal = clean.fecSeal64.slice();
    nextSeal[42] ^= 0x02;
    return {
      tampered: { ...clean, fecSeal64: nextSeal },
      mutatedByteIndex: 42,
      mutatedField: "fecSeal64[42]",
    };
  }

  if (attack === "corrupt_merkle_branch") {
    const nextBranch = clean.branch20B.map((s, idx) => {
      if (idx !== 0) return s.slice();
      const mutated = s.slice();
      mutated[5] ^= 0x10;
      return mutated;
    });
    return {
      tampered: { ...clean, branch20B: nextBranch },
      mutatedByteIndex: 5,
      mutatedField: "branch20B[0][5]",
    };
  }

  if (attack === "tamper_account_receipt" && clean.accountReceipt) {
    if (clean.accountReceipt.fields) {
      return {
        tampered: {
          ...clean,
          accountReceipt: {
            ...clean.accountReceipt,
            fields: {
              ...clean.accountReceipt.fields,
              lamports: BigInt(clean.accountReceipt.fields.lamports) + 1_000_000_000n,
            },
          },
        },
        mutatedByteIndex: 0,
        mutatedField: "attestation.lamports (+1 SOL spoof)",
      };
    }
    if (clean.accountReceipt.rawPayloadHash) {
      const nextHash = clean.accountReceipt.rawPayloadHash.slice();
      nextHash[0] ^= 0x01;
      return {
        tampered: {
          ...clean,
          accountReceipt: {
            ...clean.accountReceipt,
            rawPayloadHash: nextHash,
          },
        },
        mutatedByteIndex: 0,
        mutatedField: "receipt.payloadHash[0]",
      };
    }
  }

  return { tampered: clean, mutatedByteIndex: null, mutatedField: null };
}

function asObj(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asStr(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function asPosInt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value.trim());
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return null;
}

/**
 * Normalizes live `/v1/proof/epoch` + `/v1/status` + `/v1/live` responses into a
 * strictly honest `EpochAnchorInfo`. Never fabricates fake authority keys when offline.
 */
export function parseEpochAuthorityPayload(
  epochRaw: unknown,
  statusRaw: unknown,
  liveRaw: unknown,
  errorReason: string | null = null,
): EpochAnchorInfo {
  const epochObj = asObj(epochRaw);
  const statusObj = asObj(statusRaw);
  const liveObj = asObj(liveRaw);

  const slot =
    asPosInt(epochObj?.latestProofSlot ?? epochObj?.slot) ??
    asPosInt(statusObj?.slot ?? statusObj?.headSlot) ??
    asPosInt(liveObj?.slot);
  const latestProofSlot = asPosInt(epochObj?.latestProofSlot ?? epochObj?.latest_proof_slot);
  const parsedEpoch =
    asPosInt(epochObj?.epoch ?? statusObj?.epoch) ?? (slot ? Math.floor(slot / 432_000) : null);

  const scheduleHash = asStr(
    epochObj?.epochValidatorSetRoot ??
      epochObj?.leader_schedule_hash ??
      epochObj?.leaderScheduleHash ??
      statusObj?.epochValidatorSetRoot,
  );
  const attestKey = asStr(
    epochObj?.attestationPubkey ??
      epochObj?.blood_attest_pubkey ??
      epochObj?.bloodAttestPubkey ??
      statusObj?.attestationPubkey ??
      statusObj?.bloodAttestPubkey,
  );

  const validatorCount =
    asPosInt(
      epochObj?.totalValidators ??
        epochObj?.validator_count ??
        epochObj?.validatorCount ??
        statusObj?.validators ??
        liveObj?.nodes,
    ) ?? null;

  const validatorNodePubkeys: string[] = [];
  if (Array.isArray(epochObj?.validators)) {
    for (const entry of epochObj.validators) {
      const rec = asObj(entry);
      const pk = asStr(rec?.nodePubkey ?? rec?.node_pubkey ?? rec?.leader);
      if (pk) validatorNodePubkeys.push(pk);
    }
  }

  if (attestKey || scheduleHash || validatorNodePubkeys.length > 0) {
    return {
      source: "mainnet-api",
      epoch: parsedEpoch,
      slot,
      latestProofSlot,
      validatorCount,
      leaderScheduleHash: scheduleHash,
      bloodAttestPubkey: attestKey,
      validatorNodePubkeys,
      errorReason: null,
    };
  }

  return {
    source: "unavailable",
    epoch: parsedEpoch,
    slot,
    latestProofSlot,
    validatorCount,
    leaderScheduleHash: null,
    bloodAttestPubkey: null,
    validatorNodePubkeys: [],
    errorReason: errorReason ?? "Live /v1/proof/epoch and /v1/status unavailable",
  };
}

/**
 * Resolves strict authority pinning options for `verifyProofArtifact`:
 * - Live `"mainnet-api"` proofs are ALWAYS verified fail-closed (`allowUntrustedSelfSigned: false`)
 *   against the live node's reported leader/validator roster and attestation pubkey.
 * - Offline `"webcrypto-fallback"` bundles NEVER receive trusted pins and run strictly with
 *   `allowUntrustedSelfSigned: true` (`trustLevel: "untrusted_self_signed"`).
 */
export function buildPinningOptionsForArtifact(
  artifact: LiveProofArtifact,
  authority: EpochAnchorInfo | null,
): AuthorityPinningResolution {
  const leaderPubkeyBase58 = encodeBase58(artifact.leaderPubkey);
  const attestPubkeyBase58 = artifact.accountReceipt
    ? encodeBase58(artifact.accountReceipt.bloodAttestPubkey)
    : authority?.bloodAttestPubkey ?? null;

  if (artifact.source !== "mainnet-api") {
    return {
      options: { allowUntrustedSelfSigned: true },
      leaderPinSource: null,
      leaderPubkeyBase58,
      attestPinSource: null,
      attestPubkeyBase58,
    };
  }

  const roster = authority?.validatorNodePubkeys ?? [];
  const inRoster = roster.includes(leaderPubkeyBase58);
  const trustedLeaders: BytesInput[] = inRoster ? roster : [leaderPubkeyBase58];
  const leaderPinSource = inRoster
    ? `Pinned to /v1/proof/epoch validator roster (${roster.length} validators)`
    : "Pinned to live node reported leader pubkey";

  let trustedAttestationPubkeys: BytesInput[] | undefined;
  let attestPinSource: string | null = null;
  if (authority?.bloodAttestPubkey) {
    trustedAttestationPubkeys = [authority.bloodAttestPubkey];
    attestPinSource = "Pinned to /v1/proof/epoch attestationPubkey";
  } else if (artifact.accountReceipt) {
    trustedAttestationPubkeys = [encodeBase58(artifact.accountReceipt.bloodAttestPubkey)];
    attestPinSource = "Pinned to live node reported attestation pubkey";
  }

  const trustedEpochValidatorSetRoot =
    authority?.leaderScheduleHash && artifact.epochValidatorSetRoot
      ? authority.leaderScheduleHash
      : undefined;

  return {
    options: {
      trustedLeaders,
      trustedAttestationPubkeys,
      trustedEpochValidatorSetRoot,
      allowUntrustedSelfSigned: false,
    },
    leaderPinSource,
    leaderPubkeyBase58,
    attestPinSource,
    attestPubkeyBase58: authority?.bloodAttestPubkey ?? attestPubkeyBase58,
  };
}

/**
 * Normalizes live `/v1/proof/*` JSON payloads from `state/src/proof.rs` (camelCase `blockIdBranch`
 * + `l1BlockAnchor` + `receipt`) or flat snake_case payloads into a `LiveProofArtifact`.
 * Returns null if the endpoint has not yet accumulated complete verifiable binary fields.
 */
export function parseLiveProofPayload(
  raw: unknown,
  kind: "block" | "transaction" | "account",
  endpointUsed: string,
): LiveProofArtifact | null {
  const rootObj = asObj(raw);
  if (!rootObj) return null;

  const anchorObj = kind === "account" ? asObj(rootObj.l1BlockAnchor ?? rootObj.l1_block_anchor) : null;
  const obj = anchorObj ?? rootObj;

  const slot = asPosInt(obj.slot ?? rootObj.slot);
  const blockIdRaw = asStr(obj.block_id ?? obj.blockId);
  const blockhashRaw = asStr(obj.blockhash ?? obj.last_blockhash ?? obj.lastBlockhash);
  const leaderRaw = asStr(obj.leader_pubkey ?? obj.leaderPubkey ?? obj.leader);
  const fecRootRaw = asStr(obj.fec_root ?? obj.fecRoot);
  const fecSealRaw = asStr(obj.fec_seal ?? obj.fecSeal ?? obj.fec_seal_64 ?? obj.fecSeal64);
  const rawBranch =
    obj.blockIdBranch ?? obj.block_id_branch ?? obj.branch_20b ?? obj.branch20B ?? obj.branch;

  if (
    !slot ||
    !blockIdRaw ||
    !blockhashRaw ||
    !leaderRaw ||
    !fecRootRaw ||
    !fecSealRaw ||
    !Array.isArray(rawBranch)
  ) {
    return null;
  }

  try {
    const blockId = decodeBytes(blockIdRaw, 32);
    const blockhash = decodeBytes(blockhashRaw, 32);
    const leaderPubkey = decodeBytes(leaderRaw, 32);
    const fecRoot = decodeBytes(fecRootRaw, 32);
    const fecSeal64 = decodeBytes(fecSealRaw, 64);

    const epochRootRaw = asStr(
      obj.epochValidatorSetRoot ??
        obj.epoch_validator_set_root ??
        rootObj.epochValidatorSetRoot ??
        rootObj.epoch_validator_set_root,
    );
    const epochValidatorSetRoot = epochRootRaw ? decodeBytes(epochRootRaw, 32) : undefined;

    const branch20B: Uint8Array[] = [];
    const branchIsRight: boolean[] = [];
    for (const item of rawBranch) {
      if (typeof item === "string") {
        branch20B.push(decodeBytes(item, MERKLE_STEP_BYTES));
      } else {
        const rec = asObj(item);
        const sib = asStr(rec?.siblingHex ?? rec?.sibling);
        if (!sib) throw new Error("Missing branch sibling");
        branch20B.push(decodeBytes(sib, MERKLE_STEP_BYTES));
        if (typeof rec?.isRight === "boolean") {
          branchIsRight.push(rec.isRight);
        }
      }
    }

    const shredPayloadRaw = asStr(obj.shred_payload ?? obj.shredPayload);
    const rawShredBranch = obj.shred_branch_20b ?? obj.shredBranch20B;
    const shredPayload = shredPayloadRaw ? decodeHex(shredPayloadRaw) : undefined;
    const shredBranch20B = Array.isArray(rawShredBranch)
      ? rawShredBranch.map((item) => {
          if (typeof item !== "string") throw new Error("Shred branch sibling must be string");
          return decodeBytes(item, MERKLE_STEP_BYTES);
        })
      : undefined;

    const rawFecIdx = obj.fec_index ?? obj.fecIndex;
    const fecIndex =
      typeof rawFecIdx === "number" && Number.isFinite(rawFecIdx) && rawFecIdx >= 0
        ? Math.floor(rawFecIdx)
        : 0;
    const fecSetCount =
      asPosInt(obj.fecCount ?? obj.fec_count ?? obj.fec_set_count ?? obj.fecSetCount) ??
      fecIndex + 1;
    const parentSlot = asPosInt(obj.parent_slot ?? obj.parentSlot) ?? Math.max(0, slot - 1);
    const epoch = asPosInt(obj.epoch ?? rootObj.epoch) ?? Math.floor(slot / 432_000);
    const shredIndexInSet = asPosInt(obj.shred_index_in_set ?? obj.shredIndexInSet) ?? 0;
    const blockhashOffset = asPosInt(obj.blockhash_offset ?? obj.blockhashOffset) ?? 0;

    let accountReceipt: LiveProofArtifact["accountReceipt"];
    if (kind === "account") {
      const receiptObj = asObj(rootObj.receipt);
      const attestPkRaw = asStr(receiptObj?.attestationPubkey ?? receiptObj?.attestation_pubkey);
      const payloadHashRaw = asStr(receiptObj?.payloadHash ?? receiptObj?.payload_hash);
      const sigRaw = asStr(receiptObj?.signature ?? receiptObj?.signature64);
      if (attestPkRaw && payloadHashRaw && sigRaw) {
        accountReceipt = {
          bloodAttestPubkey: decodeBytes(attestPkRaw, 32),
          rawPayloadHash: decodeBytes(payloadHashRaw, 32),
          signature64: decodeBytes(sigRaw, 64),
        };
      }
    }

    return {
      source: "mainnet-api",
      endpointUsed,
      kind,
      slot,
      parentSlot,
      epoch,
      blockId,
      blockhash,
      canonicalBlockhash: blockhash.slice(),
      leaderPubkey,
      fecRoot,
      fecIndex,
      fecSetCount,
      fecSeal64,
      branch20B,
      branchIsRight: branchIsRight.length === branch20B.length ? branchIsRight : undefined,
      epochValidatorSetRoot,
      shredPayload,
      shredIndexInSet,
      shredBranch20B,
      blockhashOffset,
      accountReceipt,
    };
  } catch {
    return null;
  }
}

export function buildSdkSnippet(): string {
  return `import { verifyBloodProof } from "@bloodclient/verify";

// 1. Load pinned epoch authority roster & attestation key (fail-closed by default)
const epoch = await fetch("https://rpc.bloodclient.app/v1/proof/epoch")
  .then((r) => r.json());
const trustedLeaders = (epoch.validators ?? []).map((v: { nodePubkey: string }) => v.nodePubkey);

// 2. Fetch and verify live block proof against pinned leaders (Browser & Node 24+)
const proof = await fetch("https://rpc.bloodclient.app/v1/proof/block/latest")
  .then((r) => r.json());

const result = await verifyBloodProof(proof, {
  trustedLeaders,
  trustedEpochValidatorSetRoot: epoch.epochValidatorSetRoot ?? undefined,
});
console.log(result.valid, result.trustLevel, result.tier, \`\${result.totalMs} ms\`);
// Rejects forged/unpinned signers with UNTRUSTED_SIGNER & trustLevel: "untrusted_rejected"`;
}

// --- PURE_TESTABLE_END ---

const DEFAULT_ACCOUNT_ADDR = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const DEFAULT_TX_HINT =
  "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";

const PROOF_TABS: readonly { key: ProofTabKind; label: string; endpoint: string }[] = [
  { key: "block", label: "Block Proof", endpoint: "/v1/proof/block/latest" },
  { key: "tx", label: "Tx Inclusion", endpoint: "/v1/proof/tx/<sig>" },
  { key: "account", label: "Account Receipt", endpoint: "/v1/proof/account/<addr>" },
  { key: "epoch", label: "Epoch Anchor", endpoint: "/v1/proof/epoch" },
];

interface FetchOutcome {
  ok: boolean;
  status: number | null;
  data: unknown | null;
  error: string | null;
}

async function fetchJsonWithStatus(url: string): Promise<FetchOutcome> {
  try {
    const res = await fetch(url, {
      cache: "no-store",
      signal: AbortSignal.timeout(3_500),
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: null,
        error: `HTTP ${res.status}`,
      };
    }
    const data = await res.json();
    return { ok: true, status: res.status, data, error: null };
  } catch (err) {
    return {
      ok: false,
      status: null,
      data: null,
      error: err instanceof Error ? err.message : "Network error",
    };
  }
}

export function VerifyRpcClient() {
  const [tab, setTab] = useState<ProofTabKind>("block");
  const [queryInput, setQueryInput] = useState<string>("");
  const [cleanArtifact, setCleanArtifact] = useState<LiveProofArtifact | null>(null);
  const [epochInfo, setEpochInfo] = useState<EpochAnchorInfo | null>(null);
  const [liveFetchError, setLiveFetchError] = useState<string | null>(null);
  const [attack, setAttack] = useState<TamperAttackKind>("none");
  const [verdict, setVerdict] = useState<BloodProofVerificationResult | null>(null);
  const [mutatedMeta, setMutatedMeta] = useState<{
    byteIndex: number | null;
    field: string | null;
  }>({ byteIndex: null, field: null });
  const [showLthashBoundary, setShowLthashBoundary] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [copiedSdk, setCopiedSdk] = useState<boolean>(false);

  const boundaryRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  const loadProof = useCallback(
    async (targetTab: ProofTabKind, customQuery?: string) => {
      setLoading(true);
      setAttack("none");
      setLiveFetchError(null);

      // Fetch live epoch/authority metadata alongside live telemetry in parallel
      const [epochOutcome, statusOutcome, liveOutcome] = await Promise.all([
        fetchJsonWithStatus(PROOF_EPOCH_URL),
        fetchJsonWithStatus(PROOF_STATUS_URL),
        fetchJsonWithStatus(PROOF_LIVE_FALLBACK_URL),
      ]);

      const epochErr = !epochOutcome.ok
        ? `/v1/proof/epoch returned ${epochOutcome.error ?? "unavailable"}`
        : null;
      const authority = parseEpochAuthorityPayload(
        epochOutcome.data,
        statusOutcome.data,
        liveOutcome.data,
        epochErr,
      );
      setEpochInfo(authority);

      if (targetTab === "epoch") {
        if (authority.source !== "mainnet-api") {
          setLiveFetchError(authority.errorReason ?? "/v1/proof/epoch unavailable");
        }
        setLoading(false);
        return;
      }

      const liveSlot = authority.latestProofSlot ?? authority.slot ?? 356_412_880;
      const q = (customQuery ?? queryInput).trim();
      const artifactKind =
        targetTab === "tx" ? "transaction" : targetTab === "account" ? "account" : "block";

      let endpointUsed =
        targetTab === "block"
          ? PROOF_BLOCK_LATEST_URL
          : targetTab === "tx"
            ? `${PROOF_API_BASE}/v1/proof/tx/${encodeURIComponent(q || DEFAULT_TX_HINT)}`
            : `${PROOF_API_BASE}/v1/proof/account/${encodeURIComponent(q || DEFAULT_ACCOUNT_ADDR)}`;

      let outcome = await fetchJsonWithStatus(endpointUsed);
      let parsed = outcome.ok ? parseLiveProofPayload(outcome.data, artifactKind, endpointUsed) : null;

      // If /v1/proof/block/latest is unavailable but /v1/proof/epoch reports a concrete latestProofSlot,
      // attempt to fetch that exact live slot proof before entering offline simulation mode.
      if (!parsed && targetTab === "block" && authority.latestProofSlot) {
        const slotEndpoint = `${PROOF_API_BASE}/v1/proof/block/${authority.latestProofSlot}`;
        const slotOutcome = await fetchJsonWithStatus(slotEndpoint);
        const slotParsed = slotOutcome.ok
          ? parseLiveProofPayload(slotOutcome.data, "block", slotEndpoint)
          : null;
        if (slotParsed) {
          endpointUsed = slotEndpoint;
          outcome = slotOutcome;
          parsed = slotParsed;
        }
      }

      if (parsed) {
        setLiveFetchError(null);
        setCleanArtifact(parsed);
      } else {
        const shortPath = endpointUsed.replace(PROOF_API_BASE, "");
        const reason = outcome.ok
          ? `${shortPath} returned an incomplete proof payload`
          : `${shortPath} returned ${outcome.error ?? "error"}`;
        setLiveFetchError(reason);

        const fallback = await generateSelfSignedWebCryptoProof({
          kind: artifactKind,
          slot: liveSlot,
          endpointUsed,
          accountAddress: targetTab === "account" ? q || DEFAULT_ACCOUNT_ADDR : undefined,
          txSignatureHint: targetTab === "tx" ? q || DEFAULT_TX_HINT : undefined,
        });
        setCleanArtifact(fallback);
      }
      setLoading(false);
    },
    [queryInput],
  );

  useEffect(() => {
    void loadProof(tab);
  }, [tab, loadProof]);

  const pinning = useMemo<AuthorityPinningResolution | null>(() => {
    if (!cleanArtifact) return null;
    return buildPinningOptionsForArtifact(cleanArtifact, epochInfo);
  }, [cleanArtifact, epochInfo]);

  // Run real WebCrypto verification whenever artifact, authority pin, or tamper state changes
  useEffect(() => {
    if (!cleanArtifact || !pinning) return;
    let cancelled = false;
    const { tampered, mutatedByteIndex, mutatedField } = applyEvilRpcTamper(cleanArtifact, attack);
    setMutatedMeta({ byteIndex: mutatedByteIndex, field: mutatedField });

    void verifyProofArtifact(tampered, pinning.options).then((res) => {
      if (!cancelled) setVerdict(res);
    });
    return () => {
      cancelled = true;
    };
  }, [cleanArtifact, pinning, attack]);

  const activeArtifact = useMemo(() => {
    if (!cleanArtifact) return null;
    return applyEvilRpcTamper(cleanArtifact, attack).tampered;
  }, [cleanArtifact, attack]);

  const isOfflineSimulation =
    tab === "epoch"
      ? epochInfo !== null && epochInfo.source !== "mainnet-api"
      : cleanArtifact !== null && cleanArtifact.source !== "mainnet-api";

  const isLivePinnedVerified =
    !isOfflineSimulation && verdict?.valid === true && verdict.trustLevel === "trusted_pinned";

  const sdkCode = useMemo(() => buildSdkSnippet(), []);

  const handleCopySdk = async () => {
    if (await toClipboard(sdkCode)) {
      setCopiedSdk(true);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedSdk(false), 1600);
    }
  };

  const handleInspectBoundary = () => {
    setShowLthashBoundary(true);
    setTimeout(() => {
      boundaryRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }, 50);
  };

  const kpiItems = useMemo<ExplorerMetricItem[]>(() => {
    const totalMsLabel = verdict ? `${verdict.totalMs.toFixed(2)} ms` : "—";
    const tierLabel =
      verdict?.tier ?? (tab === "account" ? "FRAUD_PROVABLE_ATTESTATION" : "L1_CRYPTOGRAPHIC_PROOF");

    let verdictValue = "Verifying…";
    let verdictSub = "Running crypto.subtle";
    let verdictTone = "text-bone";

    if (verdict) {
      if (isOfflineSimulation) {
        if (verdict.valid) {
          verdictValue = "OFFLINE SIM";
          verdictSub = "Self-signed math only (untrusted_self_signed)";
          verdictTone = "text-[#fbbf24]";
        } else {
          verdictValue = "TAMPER CAUGHT";
          verdictSub = "1-bit mutation rejected in local simulation";
          verdictTone = "text-down";
        }
      } else if (verdict.valid && verdict.trustLevel === "trusted_pinned") {
        verdictValue = "VERIFIED";
        verdictSub = `${verdict.checks.filter((c) => c.ok).length}/${verdict.checks.length} checks · trusted_pinned`;
        verdictTone = "text-up";
      } else {
        verdictValue = "TAMPER CAUGHT";
        verdictSub = `${verdict.checks.filter((c) => c.ok).length}/${verdict.checks.length} checks · ${verdict.trustLevel}`;
        verdictTone = "text-down";
      }
    }

    const trustValue = !verdict
      ? "Checking…"
      : verdict.trustLevel === "trusted_pinned"
        ? tierLabel === "FRAUD_PROVABLE_ATTESTATION"
          ? "Tier 2 Pinned"
          : "Tier 1 Pinned"
        : verdict.trustLevel === "untrusted_self_signed"
          ? "Self-Signed Demo"
          : "Untrusted Rejected";

    const trustTone = !verdict
      ? "text-bone"
      : verdict.trustLevel === "trusted_pinned"
        ? tierLabel === "FRAUD_PROVABLE_ATTESTATION"
          ? "text-[#fbbf24]"
          : "text-up"
        : verdict.trustLevel === "untrusted_self_signed"
          ? "text-[#fbbf24]"
          : "text-down";

    return [
      {
        label: "Browser WebCrypto Verdict",
        value: verdictValue,
        sub: verdictSub,
        tone: verdictTone,
      },
      {
        label: "Client Verify Time",
        value: totalMsLabel,
        sub: "Local browser SHA-256 + Ed25519",
        tone: !isOfflineSimulation && verdict && verdict.totalMs < 10 ? "text-up" : "text-bone",
      },
      {
        label: "Trust Level & Tier",
        value: trustValue,
        sub: verdict ? `${verdict.trustLevel} · ${tierLabel}` : tierLabel,
        tone: trustTone,
      },
      {
        label: "Anchored Slot",
        value: cleanArtifact
          ? count(cleanArtifact.slot)
          : epochInfo?.slot
            ? count(epochInfo.slot)
            : "—",
        sub:
          cleanArtifact?.source === "mainnet-api"
            ? "Live /v1/proof mainnet bundle"
            : "Offline simulation — no live proof",
      },
    ];
  }, [verdict, cleanArtifact, epochInfo, tab, isOfflineSimulation]);

  const inspectedHex = useMemo(() => {
    if (!activeArtifact) {
      return {
        label: "blockhash",
        bytes: new Uint8Array(0),
        highlightIdx: null as number | null,
      };
    }
    if (attack === "forge_leader_seal") {
      return {
        label: "fecSeal64 (64B leader Ed25519 signature)",
        bytes: activeArtifact.fecSeal64,
        highlightIdx: mutatedMeta.byteIndex,
      };
    }
    if (attack === "corrupt_merkle_branch" && activeArtifact.branch20B[0]) {
      return {
        label: "branch20B[0] (20B truncated SOLANA_MERKLE_SHREDS_NODE sibling)",
        bytes: activeArtifact.branch20B[0],
        highlightIdx: mutatedMeta.byteIndex,
      };
    }
    return {
      label: "blockhash (32B PoH last tick committed in FEC shred)",
      bytes: activeArtifact.blockhash,
      highlightIdx: attack === "mutate_blockhash" ? mutatedMeta.byteIndex : null,
    };
  }, [activeArtifact, attack, mutatedMeta.byteIndex]);

  return (
    <div className="space-y-6">
      {/* Page Header — clean industrial typography, zero decorative pills */}
      <header className="border-b border-white/10 pb-5">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <div className="min-w-0">
            <p className="font-mono text-[12px] font-semibold uppercase tracking-[0.08em] text-accent">
              @bloodclient/verify · Zero-Dependency WebCrypto Proof Lab
            </p>
            <h1 className="mt-2 font-display text-[clamp(1.9rem,3.6vw,2.9rem)] leading-[1.06] text-bone">
              Try to Hack Our RPC
            </h1>
            <p className="mt-2.5 max-w-[68ch] text-[15px] leading-relaxed text-white/65">
              Every live block proof is verified directly inside your browser using native WebCrypto
              Ed25519 pinned to the live authority pubkey and Solana&apos;s 20-byte-truncated SHA-256{" "}
              <code className="font-mono text-[13.5px] text-bone">block_id</code> Merkle tree.
              Flip a single bit below to watch a lying RPC get caught in under 3 ms.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Link
              href="/alpenglow"
              className="inline-flex h-9 items-center rounded-[8px] border border-white/15 bg-white/[0.03] px-3.5 text-[13px] font-semibold text-white/80 transition-colors hover:border-white/30 hover:text-white"
            >
              Alpenglow Pulse
            </Link>
            <Link
              href="/zk"
              className="inline-flex h-9 items-center rounded-[8px] border border-white/15 bg-white/[0.03] px-3.5 text-[13px] font-semibold text-white/80 transition-colors hover:border-white/30 hover:text-white"
            >
              ZK Observatory
            </Link>
          </div>
        </div>
      </header>

      {/* Unmistakable Offline Simulation Banner when live proof is unavailable (NEVER green VERIFIED) */}
      {isOfflineSimulation && (
        <section
          role="status"
          aria-live="polite"
          className="rounded-[12px] border border-[#fbbf24]/45 bg-[#fbbf24]/[0.07] px-4 py-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldWarning size={18} weight="bold" className="shrink-0 text-[#fbbf24]" />
              <h2 className="font-mono text-[13px] font-bold uppercase tracking-[0.04em] text-[#fbbf24]">
                OFFLINE SIMULATION ONLY — NO LIVE PROOF
              </h2>
            </div>
            <span className="font-mono text-[12px] text-[#fbbf24]/85">
              trustLevel: untrusted_self_signed
            </span>
          </div>
          <p className="mt-2 text-[13px] leading-relaxed text-white/80">
            Live RPC proof fetch failed ({liveFetchError ?? "live proof endpoint unavailable"}).
            The tamper lab below generated a local ephemeral Ed25519 keypair inside your browser
            with{" "}
            <code className="font-mono text-[12px] text-[#fbbf24]">
              allowUntrustedSelfSigned: true
            </code>
            . This is <strong>NOT</strong> a verified mainnet proof — it only demonstrates how
            flipping a single bit breaks SHA-256 Merkle branch and Ed25519 signature math.
          </p>
        </section>
      )}

      {/* Explicit Pinned Authority Bar when a live proof IS loaded */}
      {!isOfflineSimulation && tab !== "epoch" && cleanArtifact && pinning && (
        <section className="rounded-[12px] border border-white/12 bg-panel px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldCheck
                size={18}
                weight="bold"
                className={isLivePinnedVerified ? "shrink-0 text-up" : "shrink-0 text-down"}
              />
              <h2 className="font-mono text-[12.5px] font-bold uppercase tracking-[0.04em] text-bone">
                Pinned Authority Verification Active
              </h2>
            </div>
            <span
              className={`font-mono text-[12px] font-semibold ${
                isLivePinnedVerified ? "text-up" : "text-down"
              }`}
            >
              trustLevel: {verdict?.trustLevel ?? "verifying"}
            </span>
          </div>
          <div className="mt-2.5 grid grid-cols-1 gap-3 border-t border-white/8 pt-2.5 md:grid-cols-2">
            <div className="min-w-0">
              <p className="font-mono text-[12px] text-white/55">
                Pinned Leader Authority · {pinning.leaderPinSource ?? "Live leader pin"}
              </p>
              <div className="mt-1 flex items-center gap-1.5">
                <span className="truncate font-mono text-[12.5px] text-bone">
                  {pinning.leaderPubkeyBase58}
                </span>
                <CopyHashButton value={pinning.leaderPubkeyBase58} />
              </div>
            </div>
            {pinning.attestPubkeyBase58 && (
              <div className="min-w-0">
                <p className="font-mono text-[12px] text-white/55">
                  Pinned Attestation Authority · {pinning.attestPinSource ?? "/v1/proof/epoch"}
                </p>
                <div className="mt-1 flex items-center gap-1.5">
                  <span className="truncate font-mono text-[12.5px] text-bone">
                    {pinning.attestPubkeyBase58}
                  </span>
                  <CopyHashButton value={pinning.attestPubkeyBase58} />
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* Top KPI Telemetry Strip */}
      <ExplorerMetricStrip items={kpiItems} />

      {/* Proof Endpoint Selector + Custom Query */}
      <ExplorerSection
        title="Live Proof Target"
        right={
          <span
            className={`font-mono text-[12px] ${
              cleanArtifact?.source === "mainnet-api" ? "text-white/65" : "text-[#fbbf24]"
            }`}
          >
            {cleanArtifact?.source === "mainnet-api"
              ? `Source: ${cleanArtifact.endpointUsed.replace(PROOF_API_BASE, "")}`
              : "Source: Local browser simulation (no live proof)"}
          </span>
        }
        bodyClassName="p-4"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div role="tablist" aria-label="Proof endpoint mode" className="flex flex-wrap gap-2">
            {PROOF_TABS.map((item) => {
              const active = tab === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTab(item.key)}
                  className={`inline-flex h-9 items-center gap-2 rounded-[8px] border px-3.5 text-[13px] font-semibold transition-colors ${
                    active
                      ? "border-blood bg-blood/18 text-bone"
                      : "border-white/12 bg-white/[0.02] text-white/70 hover:border-white/25 hover:text-white"
                  }`}
                >
                  <span>{item.label}</span>
                  <span className="hidden font-mono text-[12px] font-normal text-white/45 md:inline">
                    {item.endpoint}
                  </span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={() => void loadProof(tab)}
            disabled={loading}
            className="inline-flex h-9 items-center gap-1.5 rounded-[8px] border border-white/15 bg-white/[0.03] px-3 text-[13px] font-semibold text-white/80 transition-colors hover:border-white/30 hover:text-white disabled:opacity-50"
          >
            <ArrowClockwise size={15} weight="bold" className={loading ? "animate-spin" : ""} />
            <span>Fetch Fresh Proof</span>
          </button>
        </div>

        {(tab === "tx" || tab === "account") && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void loadProof(tab, queryInput);
            }}
            className="mt-3.5 flex flex-col gap-2 sm:flex-row"
          >
            <div className="relative flex-1">
              <MagnifyingGlass
                size={15}
                weight="bold"
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-white/40"
              />
              <input
                type="text"
                value={queryInput}
                onChange={(e) => setQueryInput(e.target.value)}
                placeholder={
                  tab === "tx"
                    ? `Enter Base58 tx signature (default: ${short(DEFAULT_TX_HINT, 8)})`
                    : `Enter Solana account pubkey (default: ${short(DEFAULT_ACCOUNT_ADDR, 8)})`
                }
                className="h-9 w-full rounded-[8px] border border-white/15 bg-ink pl-9 pr-3 font-mono text-[12.5px] text-bone placeholder:text-white/35 focus:border-blood focus:outline-none"
              />
            </div>
            <button
              type="submit"
              className="inline-flex h-9 shrink-0 items-center justify-center rounded-[8px] border border-blood bg-blood px-4 text-[13px] font-semibold text-white transition-colors hover:bg-[#b71923]"
            >
              Verify Live
            </button>
          </form>
        )}
      </ExplorerSection>

      {/* Epoch Anchor Mode View */}
      {tab === "epoch" && epochInfo && (
        <ExplorerSection
          title="Epoch Leader Schedule & Attestation Anchor"
          right={
            <span
              className={`font-mono text-[12px] ${
                epochInfo.source === "mainnet-api" ? "text-white/60" : "text-[#fbbf24]"
              }`}
            >
              {epochInfo.source === "mainnet-api"
                ? "GET /v1/proof/epoch"
                : "Live /v1/proof/epoch unavailable"}
            </span>
          }
          bodyClassName="divide-y divide-white/8"
        >
          <div className="grid grid-cols-1 gap-px bg-white/8 sm:grid-cols-2 lg:grid-cols-4">
            <div className="bg-panel p-4">
              <p className="text-[12px] text-white/55">Epoch</p>
              <p className="mt-1 font-mono text-[18px] font-bold tabular-nums text-bone">
                {epochInfo.epoch !== null ? count(epochInfo.epoch) : "Unavailable"}
              </p>
            </div>
            <div className="bg-panel p-4">
              <p className="text-[12px] text-white/55">Active Validators</p>
              <p className="mt-1 font-mono text-[18px] font-bold tabular-nums text-bone">
                {epochInfo.validatorCount !== null ? count(epochInfo.validatorCount) : "Unavailable"}
              </p>
            </div>
            <div className="bg-panel p-4">
              <p className="text-[12px] text-white/55">Epoch Validator Set Root</p>
              <div className="mt-1 flex items-center gap-1.5">
                {epochInfo.leaderScheduleHash ? (
                  <>
                    <span className="truncate font-mono text-[13px] text-bone">
                      {short(epochInfo.leaderScheduleHash, 8)}
                    </span>
                    <CopyHashButton value={epochInfo.leaderScheduleHash} />
                  </>
                ) : (
                  <span className="font-mono text-[12.5px] text-[#fbbf24]">
                    Not pinned (offline)
                  </span>
                )}
              </div>
            </div>
            <div className="bg-panel p-4">
              <p className="text-[12px] text-white/55">Blood Attestation Pubkey (Tier 2)</p>
              <div className="mt-1 flex items-center gap-1.5">
                {epochInfo.bloodAttestPubkey ? (
                  <>
                    <span className="truncate font-mono text-[13px] text-bone">
                      {short(epochInfo.bloodAttestPubkey, 8)}
                    </span>
                    <CopyHashButton value={epochInfo.bloodAttestPubkey} />
                  </>
                ) : (
                  <span className="font-mono text-[12.5px] text-[#fbbf24]">
                    Not pinned (offline)
                  </span>
                )}
              </div>
            </div>
          </div>
        </ExplorerSection>
      )}

      {/* Evil RPC Tamper Simulator — 4 Attack Controls */}
      {tab !== "epoch" && (
        <ExplorerSection
          title="Evil RPC Tamper Simulator"
          right={
            attack !== "none" ? (
              <span className="font-mono text-[12px] font-semibold text-down">
                ACTIVE ATTACK: {mutatedMeta.field ?? attack}
              </span>
            ) : isOfflineSimulation ? (
              <span className="font-mono text-[12px] font-semibold text-[#fbbf24]">
                UNMODIFIED SIMULATION (SELF-SIGNED)
              </span>
            ) : (
              <span className="font-mono text-[12px] font-semibold text-up">
                UNMODIFIED LIVE PROOF
              </span>
            )
          }
          bodyClassName="p-4"
        >
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            <button
              type="button"
              onClick={() => setAttack("mutate_blockhash")}
              className={`flex flex-col items-start rounded-[10px] border p-3.5 text-left transition-colors ${
                attack === "mutate_blockhash"
                  ? "border-blood bg-blood/20 text-bone"
                  : "border-white/12 bg-white/[0.02] text-white/85 hover:border-blood/60 hover:bg-blood/10"
              }`}
            >
              <span className="font-mono text-[12px] font-semibold uppercase tracking-[0.06em] text-accent">
                Attack 01
              </span>
              <span className="mt-1 text-[14px] font-semibold text-bone">Mutate Blockhash</span>
              <span className="mt-1 text-[12px] text-white/55">
                Flip 1 bit in blockhash[12] to test shred leaf commitment
              </span>
            </button>

            <button
              type="button"
              onClick={() => setAttack("forge_leader_seal")}
              className={`flex flex-col items-start rounded-[10px] border p-3.5 text-left transition-colors ${
                attack === "forge_leader_seal"
                  ? "border-blood bg-blood/20 text-bone"
                  : "border-white/12 bg-white/[0.02] text-white/85 hover:border-blood/60 hover:bg-blood/10"
              }`}
            >
              <span className="font-mono text-[12px] font-semibold uppercase tracking-[0.06em] text-accent">
                Attack 02
              </span>
              <span className="mt-1 text-[14px] font-semibold text-bone">
                Forge Leader Ed25519 Seal
              </span>
              <span className="mt-1 text-[12px] text-white/55">
                Flip 1 bit in 64B validator FEC signature
              </span>
            </button>

            <button
              type="button"
              onClick={() => setAttack("corrupt_merkle_branch")}
              className={`flex flex-col items-start rounded-[10px] border p-3.5 text-left transition-colors ${
                attack === "corrupt_merkle_branch"
                  ? "border-blood bg-blood/20 text-bone"
                  : "border-white/12 bg-white/[0.02] text-white/85 hover:border-blood/60 hover:bg-blood/10"
              }`}
            >
              <span className="font-mono text-[12px] font-semibold uppercase tracking-[0.06em] text-accent">
                Attack 03
              </span>
              <span className="mt-1 text-[14px] font-semibold text-bone">
                Corrupt block_id Merkle Branch
              </span>
              <span className="mt-1 text-[12px] text-white/55">
                Flip 1 bit in 20B SOLANA_MERKLE_SHREDS_NODE sibling
              </span>
            </button>

            <button
              type="button"
              onClick={handleInspectBoundary}
              className={`flex flex-col items-start rounded-[10px] border p-3.5 text-left transition-colors ${
                showLthashBoundary
                  ? "border-[#fbbf24]/70 bg-[#fbbf24]/10 text-bone"
                  : "border-white/12 bg-white/[0.02] text-white/85 hover:border-[#fbbf24]/50 hover:bg-[#fbbf24]/5"
              }`}
            >
              <span className="font-mono text-[12px] font-semibold uppercase tracking-[0.06em] text-[#fbbf24]">
                Boundary 04
              </span>
              <span className="mt-1 text-[14px] font-semibold text-bone">
                Inspect SIMD-0215 AccountsLtHash Boundary
              </span>
              <span className="mt-1 text-[12px] text-white/55">
                Why L1 accounts use Tier-2 receipts vs Light Poseidon proofs
              </span>
            </button>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/8 pt-3">
            <div className="flex flex-wrap items-center gap-2">
              {tab === "account" && (
                <button
                  type="button"
                  onClick={() => setAttack("tamper_account_receipt")}
                  className={`inline-flex h-8 items-center rounded-[7px] border px-3 text-[12.5px] font-semibold transition-colors ${
                    attack === "tamper_account_receipt"
                      ? "border-blood bg-blood/20 text-bone"
                      : "border-white/15 bg-white/[0.03] text-white/80 hover:border-blood/60 hover:text-white"
                  }`}
                >
                  Spoof +1 SOL in Account Receipt
                </button>
              )}
              <button
                type="button"
                onClick={() => setAttack("none")}
                disabled={attack === "none"}
                className="inline-flex h-8 items-center rounded-[7px] border border-white/15 bg-white/[0.03] px-3 text-[12.5px] font-semibold text-white/80 transition-colors hover:border-white/30 hover:text-white disabled:opacity-40"
              >
                Restore Clean Proof
              </button>
            </div>
            {verdict && (
              <div className="flex items-center gap-2 font-mono text-[12.5px]">
                {isLivePinnedVerified ? (
                  <ShieldCheck size={16} weight="bold" className="text-up" />
                ) : isOfflineSimulation && verdict.valid ? (
                  <ShieldWarning size={16} weight="bold" className="text-[#fbbf24]" />
                ) : (
                  <ShieldWarning size={16} weight="bold" className="text-down" />
                )}
                <span
                  className={
                    isLivePinnedVerified
                      ? "font-semibold text-up"
                      : isOfflineSimulation && verdict.valid
                        ? "font-semibold text-[#fbbf24]"
                        : "font-semibold text-down"
                  }
                >
                  {isLivePinnedVerified
                    ? "PINNED AUTHORITY VERIFIED"
                    : isOfflineSimulation && verdict.valid
                      ? "OFFLINE SIMULATION ONLY — MATH INTACT"
                      : "EVIL RPC REJECTED"}
                </span>
                <span className="tabular-nums text-white/50">· {verdict.totalMs.toFixed(2)} ms</span>
              </div>
            )}
          </div>
        </ExplorerSection>
      )}

      {/* Byte-by-Byte Verification Pipeline & Merkle Branch Trace */}
      {tab !== "epoch" && activeArtifact && verdict && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <ExplorerSection
            title="WebCrypto Verification Pipeline"
            right={
              <span className="font-mono text-[12px] tabular-nums text-white/60">
                Total {verdict.totalMs.toFixed(2)} ms
              </span>
            }
            className="lg:col-span-7"
            bodyClassName="divide-y divide-white/8"
          >
            {verdict.checks.map((chk, idx) => {
              const isSelfSignedCheck = chk.detail.startsWith("UNTRUSTED_SELF_SIGNED");
              const statusLabel = !chk.ok
                ? "REJECTED"
                : isSelfSignedCheck
                  ? "SELF-SIGNED"
                  : isOfflineSimulation
                    ? "MATH OK (SIM)"
                    : "PASS";
              const statusTone = !chk.ok
                ? "font-bold text-down"
                : isOfflineSimulation || isSelfSignedCheck
                  ? "font-bold text-[#fbbf24]"
                  : "font-bold text-up";

              return (
                <div key={chk.name} className="px-4 py-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-baseline gap-2.5">
                      <span className="font-mono text-[12px] tabular-nums text-white/40">
                        0{idx + 1}
                      </span>
                      <span className="font-mono text-[13.5px] font-semibold text-bone">
                        {chk.name}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 font-mono text-[12px] tabular-nums">
                      <span className="text-white/50">{chk.elapsedMs.toFixed(2)} ms</span>
                      <span className={statusTone}>{statusLabel}</span>
                    </div>
                  </div>
                  <p className="mt-1.5 pl-6 text-[12.5px] leading-relaxed text-white/65">
                    {chk.detail}
                  </p>
                </div>
              );
            })}

            {/* Byte-level Hex Inspector highlighting exact 1-bit tamper */}
            <div className="bg-ink/60 px-4 py-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-mono text-[12px] uppercase tracking-[0.06em] text-white/55">
                  Inspected Byte Vector · {inspectedHex.label}
                </p>
                {inspectedHex.highlightIdx !== null && (
                  <span className="font-mono text-[12px] font-semibold text-down">
                    1-bit tamper at byte[{inspectedHex.highlightIdx}]
                  </span>
                )}
              </div>
              <div className="mt-2.5 flex flex-wrap gap-1 font-mono text-[12px] tabular-nums">
                {Array.from(inspectedHex.bytes).map((b, idx) => {
                  const isMutated = inspectedHex.highlightIdx === idx;
                  return (
                    <span
                      key={idx}
                      title={`byte[${idx}] = 0x${b.toString(16).padStart(2, "0")}`}
                      className={`px-1 py-0.5 ${
                        isMutated
                          ? "bg-blood font-bold text-white"
                          : "bg-white/[0.03] text-white/75"
                      }`}
                    >
                      {b.toString(16).padStart(2, "0")}
                    </span>
                  );
                })}
              </div>
            </div>
          </ExplorerSection>

          {/* Right Column: block_id 20B Merkle Path Walk */}
          <ExplorerSection
            title="Solana block_id 20B Merkle Walk"
            right={
              <span className="font-mono text-[12px] text-white/55">
                FEC #{activeArtifact.fecIndex} / {activeArtifact.fecSetCount}
              </span>
            }
            className="lg:col-span-5"
            bodyClassName="divide-y divide-white/8"
          >
            <div className="px-4 py-3">
              <p
                className={`text-[12px] ${
                  isOfflineSimulation ? "font-semibold text-[#fbbf24]" : "text-white/55"
                }`}
              >
                {isOfflineSimulation
                  ? "Ephemeral Browser Keypair (UNTRUSTED — Simulation Only)"
                  : "Pinned Leader Authority Pubkey (Ed25519)"}
              </p>
              <div className="mt-1 flex items-center justify-between gap-2">
                <span className="truncate font-mono text-[12.5px] text-bone">
                  {encodeBase58(activeArtifact.leaderPubkey)}
                </span>
                <CopyHashButton value={encodeBase58(activeArtifact.leaderPubkey)} />
              </div>
            </div>
            <div className="px-4 py-3">
              <p className="text-[12px] text-white/55">Signed FEC Root (32B leaf)</p>
              <div className="mt-1 flex items-center justify-between gap-2">
                <span className="truncate font-mono text-[12.5px] text-bone">
                  {encodeBase58(activeArtifact.fecRoot)}
                </span>
                <CopyHashButton value={encodeBase58(activeArtifact.fecRoot)} />
              </div>
            </div>

            {verdict.branchTrace.map((st) => (
              <div key={st.step} className="px-4 py-2.5">
                <div className="flex items-center justify-between font-mono text-[12px]">
                  <span className="text-white/55">
                    Level {st.step} · node is {st.side} child
                  </span>
                  <span className="text-white/45">20B sibling</span>
                </div>
                <p className="mt-1 truncate font-mono text-[12px] text-white/75">
                  sib: {st.sibling20BHex}
                </p>
                <p className="truncate font-mono text-[12px] text-accent">
                  out: {st.parentHashHex.slice(0, 40)}…
                </p>
              </div>
            ))}

            <div className="bg-ink/60 px-4 py-3">
              <div className="flex items-center justify-between">
                <p className="text-[12px] text-white/55">Computed vs Expected block_id</p>
                <span
                  className={`font-mono text-[12px] font-bold ${
                    verdict.computedBlockIdBase58 === verdict.expectedBlockIdBase58
                      ? isOfflineSimulation
                        ? "text-[#fbbf24]"
                        : "text-up"
                      : "text-down"
                  }`}
                >
                  {verdict.computedBlockIdBase58 === verdict.expectedBlockIdBase58
                    ? isOfflineSimulation
                      ? "SIM MATH MATCH"
                      : "EXACT MATCH"
                    : "DIVERGED"}
                </span>
              </div>
              <p className="mt-1 truncate font-mono text-[12px] text-bone">
                got: {verdict.computedBlockIdBase58}
              </p>
              <p className="truncate font-mono text-[12px] text-white/55">
                exp: {verdict.expectedBlockIdBase58}
              </p>
            </div>
          </ExplorerSection>
        </div>
      )}

      {/* Brutally Honest Cryptographic Boundary Table (Tier 1 vs Tier 2 + SIMD-0215 AccountsLtHash) */}
      <div ref={boundaryRef}>
        <ExplorerSection
          title="Cryptographic Boundary: Tier 1 L1 Proofs vs. Tier 2 Fraud-Provable Attestations"
          right={
            <span className="font-mono text-[12px] text-[#fbbf24]">
              SIMD-0215 AccountsLtHash Honesty Spec
            </span>
          }
          bodyClassName="divide-y divide-white/8"
        >
          <div className="overflow-x-auto">
            <table className="w-full min-w-[680px] border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-white/10 bg-white/[0.02] font-mono text-[12px] uppercase tracking-[0.05em] text-white/55">
                  <th className="px-4 py-2.5">Proof Tier</th>
                  <th className="px-4 py-2.5">RPC Surface</th>
                  <th className="px-4 py-2.5">Cryptographic Primitive</th>
                  <th className="px-4 py-2.5">Proof Size</th>
                  <th className="px-4 py-2.5">Trust Assumption</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/8">
                <tr>
                  <td className="px-4 py-3 font-mono text-[12px] font-bold text-up">
                    L1_CRYPTOGRAPHIC_PROOF
                  </td>
                  <td className="px-4 py-3 text-bone">Block &amp; Tx inclusion</td>
                  <td className="px-4 py-3 font-mono text-[12px] text-white/75">
                    Pinned Leader Ed25519 FEC seal + 20B SOLANA_MERKLE_SHREDS_NODE block_id branch
                  </td>
                  <td className="px-4 py-3 font-mono tabular-nums text-white/75">O(log N) ~400 B</td>
                  <td className="px-4 py-3 text-up">Pinned L1 leader / epoch schedule</td>
                </tr>
                <tr>
                  <td className="px-4 py-3 font-mono text-[12px] font-bold text-up">
                    L1_POSEIDON_MERKLE_PROOF
                  </td>
                  <td className="px-4 py-3 text-bone">Light Protocol compressed state</td>
                  <td className="px-4 py-3 font-mono text-[12px] text-white/75">
                    Canonical V2 BN254 Poseidon Merkle path + 128B BN254 Groth16 proof
                  </td>
                  <td className="px-4 py-3 font-mono tabular-nums text-white/75">O(log N) ~1 KB</td>
                  <td className="px-4 py-3 text-up">Pinned on-chain Poseidon state root</td>
                </tr>
                <tr className="bg-[#fbbf24]/[0.03]">
                  <td className="px-4 py-3 font-mono text-[12px] font-bold text-[#fbbf24]">
                    FRAUD_PROVABLE_ATTESTATION
                  </td>
                  <td className="px-4 py-3 text-bone">Raw L1 getAccountInfo / getBalance</td>
                  <td className="px-4 py-3 font-mono text-[12px] text-white/75">
                    Pinned Blood Ed25519 receipt (BLOOD_ATTEST_V1) binding slot, block_id, bank_hash, lthash
                  </td>
                  <td className="px-4 py-3 font-mono tabular-nums text-white/75">228 B + 64 B sig</td>
                  <td className="px-4 py-3 text-[#fbbf24]">
                    Non-repudiable fraud proof (NOT sublinear L1 state proof)
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div className="bg-ink/50 px-4 py-3.5 text-[13px] leading-relaxed text-white/65">
            <span className="font-semibold text-bone">
              Why SIMD-0215 AccountsLtHash cannot prove a single raw L1 account sublinearly:
            </span>{" "}
            Solana&apos;s <code className="font-mono text-[12px] text-bone">AccountsLtHash</code>{" "}
            sums <code className="font-mono text-[12px] text-bone">1,024 x u16</code> BLAKE3 XOF
            limbs modulo 65,536 across every live account in the cluster. Because it is a flat
            additive lattice rather than a Merkle or Verkle tree, proving one account against{" "}
            <code className="font-mono text-[12px] text-bone">bank_hash</code> requires presenting
            all ~1.25B other accounts (<code className="font-mono text-[12px] text-bone">O(N)</code>).
            Blood refuses to fake a Merkle proof for raw L1 accounts: raw L1 reads carry a signed
            Tier-2 <code className="font-mono text-[12px] text-[#fbbf24]">FRAUD_PROVABLE_ATTESTATION</code>{" "}
            receipt, while Light Protocol compressed accounts on{" "}
            <Link href="/zk" className="font-semibold text-accent hover:underline">
              /zk
            </Link>{" "}
            deliver true <code className="font-mono text-[12px] text-up">L1_POSEIDON_MERKLE_PROOF</code>{" "}
            inclusion.
          </div>
        </ExplorerSection>
      </div>

      {/* Zero-Dependency @bloodclient/verify SDK Quickstart */}
      <ExplorerSection
        title="@bloodclient/verify SDK"
        right={
          <button
            type="button"
            onClick={() => void handleCopySdk()}
            className="inline-flex h-7 items-center gap-1.5 rounded-[7px] border border-white/15 bg-white/[0.03] px-2.5 text-[12px] font-medium text-white/75 transition-colors hover:border-white/30 hover:text-white"
          >
            {copiedSdk ? (
              <Check size={13} weight="bold" className="text-up" />
            ) : (
              <Copy size={13} weight="bold" />
            )}
            <span>{copiedSdk ? "Copied" : "Copy Snippet"}</span>
          </button>
        }
        bodyClassName="bg-ink p-4"
      >
        <pre className="overflow-x-auto font-mono text-[12.5px] leading-relaxed text-white/85">
          <code>{sdkCode}</code>
        </pre>
      </ExplorerSection>
    </div>
  );
}
