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
import { atNode } from "@/lib/door";
import { count, short } from "@/lib/format";

// --- PURE_TESTABLE_BEGIN ---

export const PROOF_API_BASE = "https://rpc.bloodclient.app";
export const PROOF_BLOCK_LATEST_URL = `${PROOF_API_BASE}/v1/proof/block/latest`;
export const PROOF_EPOCH_URL = `${PROOF_API_BASE}/v1/proof/epoch`;
export const PROOF_STATUS_URL = `${PROOF_API_BASE}/v1/status`;

/** Official pinned Blood Client Mainnet Ed25519 attestation pubkey for Tier-2 receipts. */
export const BLOOD_MAINNET_ATTESTATION_PUBKEY = "5WyFkG44zGTj5GjZbAoiKuTcDvAjuLZ78Jgmay9sKvcm";

export const SOLANA_MERKLE_SHREDS_LEAF_PREFIX = "\x00SOLANA_MERKLE_SHREDS_LEAF";
export const SOLANA_MERKLE_SHREDS_NODE_PREFIX = "\x01SOLANA_MERKLE_SHREDS_NODE";
export const MERKLE_STEP_BYTES = 20;
export const ACCOUNT_STATE_V2_DOMAIN = "BLOOD_ACCOUNT_STATE_V2";
export const PROOF_RECEIPT_V2_DOMAIN = "BLOOD_PROOF_RECEIPT_V2";

export const SOLANA_DATA_SHRED_SIZE = 1203;
export const SOLANA_SHRED_SEAL_LEN = 64;
export const SOLANA_DATA_SHRED_HEADER_LEN = 88;
export const SOLANA_FEC_SET_DATA_SHREDS = 32;

const MAX_U64 = 0xffff_ffff_ffff_ffffn;
const EMPTY_SHA256_HEX = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export type BytesInput = Uint8Array | string;
export type U64Input = bigint | number | string;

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
  | "change_lamports"
  | "change_owner"
  | "change_slot"
  | "change_tx_signature"
  | "change_blockhash"
  | "forge_leader_seal"
  | "corrupt_merkle_branch";

export type ProofTabKind = "block" | "tx" | "account" | "epoch";

const TEXT_ENCODER = new TextEncoder();
const LEAF_PREFIX_BYTES = TEXT_ENCODER.encode(SOLANA_MERKLE_SHREDS_LEAF_PREFIX);
const NODE_PREFIX_BYTES = TEXT_ENCODER.encode(SOLANA_MERKLE_SHREDS_NODE_PREFIX);
const ACCOUNT_STATE_V2_BYTES = TEXT_ENCODER.encode(ACCOUNT_STATE_V2_DOMAIN);
const PROOF_RECEIPT_V2_BYTES = TEXT_ENCODER.encode(PROOF_RECEIPT_V2_DOMAIN);

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE58_ALPHABET.length; i += 1) {
  BASE58_MAP[BASE58_ALPHABET.charCodeAt(i)] = i;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_MAP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE64_ALPHABET.length; i += 1) {
  BASE64_MAP[BASE64_ALPHABET.charCodeAt(i)] = i;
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

function parseU64(value: unknown, label: string): bigint {
  if (typeof value === "bigint") {
    if (value < 0n || value > MAX_U64) throw new Error(`${label} out of u64 range`);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${label} must be a non-negative safe integer`);
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^(0|[1-9][0-9]*)$/.test(trimmed)) {
      throw new Error(`${label} must be an unsigned decimal integer string`);
    }
    const parsed = BigInt(trimmed);
    if (parsed < 0n || parsed > MAX_U64) throw new Error(`${label} out of u64 range`);
    return parsed;
  }
  throw new Error(`${label} must be a u64`);
}

function writeU64LE(buf: Uint8Array, offset: number, value: U64Input): void {
  let cur = parseU64(value, "u64");
  for (let i = 0; i < 8; i += 1) {
    buf[offset + i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
}

function readU16LE(buf: Uint8Array, offset: number): number {
  return buf[offset] | (buf[offset + 1] << 8);
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset] |
      (buf[offset + 1] << 8) |
      (buf[offset + 2] << 16) |
      (buf[offset + 3] << 24)) >>>
    0
  );
}

function readU64LE(buf: Uint8Array, offset: number): bigint {
  let out = 0n;
  for (let i = 7; i >= 0; i -= 1) {
    out = (out << 8n) | BigInt(buf[offset + i]);
  }
  return out;
}

function isAllZero(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

function findUnknownKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): string[] {
  const unknown: string[] = [];
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) unknown.push(key);
  }
  return unknown;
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

export function decodeBase64(b64: string): Uint8Array {
  const clean = b64.trim();
  if (clean.length === 0 || clean.length % 4 !== 0) {
    throw new Error("Invalid Base64 byte string.");
  }
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const outLen = (clean.length / 4) * 3 - pad;
  const out = new Uint8Array(outLen);
  let outPos = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const v0 = clean.charCodeAt(i) < 128 ? BASE64_MAP[clean.charCodeAt(i)] : -1;
    const v1 = clean.charCodeAt(i + 1) < 128 ? BASE64_MAP[clean.charCodeAt(i + 1)] : -1;
    const v2 =
      clean.charCodeAt(i + 2) === 61
        ? 0
        : clean.charCodeAt(i + 2) < 128
          ? BASE64_MAP[clean.charCodeAt(i + 2)]
          : -1;
    const v3 =
      clean.charCodeAt(i + 3) === 61
        ? 0
        : clean.charCodeAt(i + 3) < 128
          ? BASE64_MAP[clean.charCodeAt(i + 3)]
          : -1;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) throw new Error("Invalid Base64 character.");
    const trip = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (outPos < outLen) out[outPos++] = (trip >>> 16) & 0xff;
    if (outPos < outLen) out[outPos++] = (trip >>> 8) & 0xff;
    if (outPos < outLen) out[outPos++] = trip & 0xff;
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

export interface ParsedSolanaDataShred {
  variant: number;
  proofSteps: number;
  proofOff: number;
  chained: boolean;
  maxDataEnd: number;
  slot: bigint;
  shredIndex: number;
  shredIndexInSet: number;
  fecSetIndex: number;
  flags: number;
  dataEnd: number;
  headerSeal: Uint8Array;
  leafPayload: Uint8Array;
  dataPayload: Uint8Array;
  chainedRoot: Uint8Array | null;
}

export function parseSolanaDataShred(raw: Uint8Array): ParsedSolanaDataShred {
  if (!(raw instanceof Uint8Array) || raw.byteLength < SOLANA_DATA_SHRED_HEADER_LEN) {
    throw new Error(`Truncated Solana data shred (${raw?.byteLength ?? 0} bytes).`);
  }
  const variant = raw[SOLANA_SHRED_SEAL_LEN];
  const kindNibble = variant & 0xf0;
  const proofSteps = variant & 0x0f;
  let proofOff: number;
  let chained: boolean;
  if (kindNibble === 0x80) {
    proofOff = SOLANA_DATA_SHRED_SIZE - proofSteps * MERKLE_STEP_BYTES;
    chained = false;
  } else if (kindNibble === 0x90) {
    proofOff = SOLANA_DATA_SHRED_SIZE - proofSteps * MERKLE_STEP_BYTES;
    chained = true;
  } else if (kindNibble === 0xb0) {
    proofOff = SOLANA_DATA_SHRED_SIZE - 64 - proofSteps * MERKLE_STEP_BYTES;
    chained = true;
  } else {
    throw new Error(`Unsupported Solana Merkle data shred variant 0x${variant.toString(16)}.`);
  }
  const minProofOff = SOLANA_DATA_SHRED_HEADER_LEN + (chained ? 32 : 0);
  if (proofOff < minProofOff) {
    throw new Error(`Invalid shred proof offset ${proofOff}.`);
  }
  if (raw.byteLength !== SOLANA_DATA_SHRED_SIZE && raw.byteLength !== proofOff) {
    throw new Error(`Invalid Solana data shred length ${raw.byteLength}.`);
  }
  const maxDataEnd = chained ? proofOff - 32 : proofOff;
  const slot = readU64LE(raw, 65);
  const shredIndex = readU32LE(raw, 73);
  const fecSetIndex = readU32LE(raw, 79);
  const flags = raw[85];
  const dataEnd = readU16LE(raw, 86);
  if (dataEnd < SOLANA_DATA_SHRED_HEADER_LEN || dataEnd > maxDataEnd) {
    throw new Error(`Shred data end ${dataEnd} out of bounds.`);
  }
  const shredIndexInSet = shredIndex % SOLANA_FEC_SET_DATA_SHREDS;
  if (fecSetIndex !== shredIndex - shredIndexInSet) {
    throw new Error(`Shred fecSetIndex ${fecSetIndex} conflicts with shredIndex ${shredIndex}.`);
  }
  return {
    variant,
    proofSteps,
    proofOff,
    chained,
    maxDataEnd,
    slot,
    shredIndex,
    shredIndexInSet,
    fecSetIndex,
    flags,
    dataEnd,
    headerSeal: raw.subarray(0, SOLANA_SHRED_SEAL_LEN),
    leafPayload: raw.subarray(SOLANA_SHRED_SEAL_LEN, proofOff),
    dataPayload: raw.subarray(SOLANA_DATA_SHRED_HEADER_LEN, dataEnd),
    chainedRoot: chained ? raw.subarray(proofOff - 32, proofOff) : null,
  };
}

export interface MerkleStepTrace {
  step: number;
  side: "left" | "right";
  sibling20BHex: string;
  parentHashHex: string;
}

export interface BlockIdBranchStepInput {
  sibling?: BytesInput;
  siblingHex?: string;
  isRight?: boolean;
}

export type BranchStepInput = BytesInput | BlockIdBranchStepInput;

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

const ALLOWED_BRANCH_STEP_KEYS = new Set(["sibling", "siblingHex", "isRight"]);

function decodeBranchStep(
  entry: BranchStepInput,
  step: number,
  expectedCurIsLeft: boolean,
): { sibling: Uint8Array; curIsLeft: boolean } {
  if (typeof entry === "object" && entry !== null && !(entry instanceof Uint8Array)) {
    const unknown = findUnknownKeys(entry as Record<string, unknown>, ALLOWED_BRANCH_STEP_KEYS);
    if (unknown.length > 0) {
      throw new Error(`Unknown branch step key(s) at step ${step}: ${unknown.join(", ")}`);
    }
    const sibFromHex = entry.siblingHex !== undefined ? decodeBytes(entry.siblingHex, MERKLE_STEP_BYTES) : null;
    const sibFromField = entry.sibling !== undefined ? decodeBytes(entry.sibling, MERKLE_STEP_BYTES) : null;
    if (sibFromHex !== null && sibFromField !== null && !constantTimeEqual(sibFromHex, sibFromField)) {
      throw new Error(`Branch step ${step} sibling and siblingHex disagree.`);
    }
    const sibling = sibFromHex ?? sibFromField;
    if (!sibling) throw new Error(`Missing sibling bytes at branch step ${step}`);
    if (entry.isRight !== undefined) {
      if (typeof entry.isRight !== "boolean" || entry.isRight !== expectedCurIsLeft) {
        throw new Error(`Branch step ${step} isRight conflicts with leaf index parity`);
      }
    }
    return { sibling, curIsLeft: expectedCurIsLeft };
  }
  return { sibling: decodeBytes(entry, MERKLE_STEP_BYTES), curIsLeft: expectedCurIsLeft };
}

export async function verifyBlockIdBranch(
  fecRoot: BytesInput,
  fecIndex: number,
  branch20B: readonly BranchStepInput[],
  expectedBlockId: BytesInput,
): Promise<BlockIdBranchResult> {
  const t0 = nowMs();
  try {
    if (!Number.isSafeInteger(fecIndex) || fecIndex < 0) {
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
    for (let step = 0; step < branch20B.length; step += 1) {
      const expectedCurIsLeft = (idx & 1) === 0;
      const { sibling, curIsLeft } = decodeBranchStep(branch20B[step], step, expectedCurIsLeft);
      cur = curIsLeft ? await merkleTreeNode(cur, sibling) : await merkleTreeNode(sibling, cur);
      steps.push({
        step,
        side: curIsLeft ? "left" : "right",
        sibling20BHex: encodeHex(sibling),
        parentHashHex: encodeHex(cur),
      });
      idx = Math.floor(idx / 2);
    }
    if (idx !== 0) {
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
        ? `Verified ${branch20B.length}-level 20B-truncated SOLANA_MERKLE_SHREDS_NODE branch`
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
      detail: err instanceof Error ? err.message : "Failed to decode Merkle branch inputs",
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

export interface AccountCommitmentV2Fields {
  pubkey: BytesInput;
  slot: U64Input;
  exists: boolean;
  accountSlot?: U64Input | null;
  lamports?: U64Input;
  owner?: BytesInput | null;
  executable?: boolean;
  rentEpoch?: U64Input;
  space?: U64Input;
  dataSha256?: BytesInput | null;
  sure: boolean;
  stale: boolean;
}

export async function computeAccountCommitmentV2(
  fields: AccountCommitmentV2Fields,
): Promise<Uint8Array> {
  const pubkey = decodeBytes(fields.pubkey, 32);
  const effSlot = parseU64(fields.slot, "slot");
  if (fields.exists) {
    const accountSlot = parseU64(fields.accountSlot, "accountSlot");
    const lamports = parseU64(fields.lamports, "lamports");
    if (lamports === 0n) throw new Error("lamports must be > 0 when exists is true");
    const owner = decodeBytes(fields.owner as BytesInput, 32);
    const rentEpoch = parseU64(fields.rentEpoch, "rentEpoch");
    const space = parseU64(fields.space, "space");
    const dataSha256 = decodeBytes(fields.dataSha256 as BytesInput, 32);
    const buf = new Uint8Array(162);
    let off = 0;
    buf.set(ACCOUNT_STATE_V2_BYTES, off);
    off += 22;
    buf.set(pubkey, off);
    off += 32;
    writeU64LE(buf, off, effSlot);
    off += 8;
    buf[off++] = 1;
    writeU64LE(buf, off, accountSlot);
    off += 8;
    writeU64LE(buf, off, lamports);
    off += 8;
    buf.set(owner, off);
    off += 32;
    buf[off++] = fields.executable ? 1 : 0;
    writeU64LE(buf, off, rentEpoch);
    off += 8;
    writeU64LE(buf, off, space);
    off += 8;
    buf.set(dataSha256, off);
    off += 32;
    buf[off++] = fields.sure ? 1 : 0;
    buf[off++] = fields.stale ? 1 : 0;
    return sha256(buf);
  }
  const buf = new Uint8Array(65);
  let off = 0;
  buf.set(ACCOUNT_STATE_V2_BYTES, off);
  off += 22;
  buf.set(pubkey, off);
  off += 32;
  writeU64LE(buf, off, effSlot);
  off += 8;
  buf[off++] = 0;
  buf[off++] = fields.sure ? 1 : 0;
  buf[off++] = fields.stale ? 1 : 0;
  return sha256(buf);
}

export interface BloodProofReceiptV2Fields {
  pubkey: BytesInput;
  slot: U64Input;
  accountHash: BytesInput;
  sure: boolean;
  stale: boolean;
  anchorSlot: U64Input;
  anchorBlockId: BytesInput;
  anchorBankHash: BytesInput;
  lastWriteSig?: BytesInput | null;
  timestampMs: U64Input;
}

export function encodeBloodProofReceiptV2(fields: BloodProofReceiptV2Fields): Uint8Array {
  const pubkey = decodeBytes(fields.pubkey, 32);
  const effSlot = parseU64(fields.slot, "slot");
  const accountHash = decodeBytes(fields.accountHash, 32);
  const anchorSlot = parseU64(fields.anchorSlot, "anchorSlot");
  const anchorBlockId = decodeBytes(fields.anchorBlockId, 32);
  const anchorBankHash = decodeBytes(fields.anchorBankHash, 32);
  const lastWriteSig =
    fields.lastWriteSig !== undefined && fields.lastWriteSig !== null
      ? decodeBytes(fields.lastWriteSig, 64)
      : null;
  const timestampMs = parseU64(fields.timestampMs, "timestampMs");

  const out = new Uint8Array(lastWriteSig ? 241 : 177);
  let off = 0;
  out.set(PROOF_RECEIPT_V2_BYTES, off);
  off += 22;
  out.set(pubkey, off);
  off += 32;
  writeU64LE(out, off, effSlot);
  off += 8;
  out.set(accountHash, off);
  off += 32;
  out[off++] = fields.sure ? 1 : 0;
  out[off++] = fields.stale ? 1 : 0;
  writeU64LE(out, off, anchorSlot);
  off += 8;
  out.set(anchorBlockId, off);
  off += 32;
  out.set(anchorBankHash, off);
  off += 32;
  if (lastWriteSig) {
    out[off++] = 1;
    out.set(lastWriteSig, off);
    off += 64;
  } else {
    out[off++] = 0;
  }
  writeU64LE(out, off, timestampMs);
  return out;
}

export interface BlockShredLeafInput {
  slot: U64Input;
  fecSetIndex: number;
  shredIndexInSet: number;
  blockhashOffset: number;
  shredBytesHex?: string;
  shredBytesBase64?: string;
  shredPayload?: BytesInput;
  shredBranch20B: readonly BranchStepInput[];
  fecRoot: BytesInput;
  fecSeal: BytesInput;
}

export interface TxShredLeafInput {
  slot: U64Input;
  fecSetIndex: number;
  fecIndex: number;
  shredIndexInSet: number;
  shredBytesHex?: string;
  shredBytesBase64?: string;
  shredPayload?: BytesInput;
  shredBranch20B: readonly BranchStepInput[];
  fecRoot: BytesInput;
  fecSeal: BytesInput;
  blockIdBranch: readonly BranchStepInput[];
  signatureOffsetInConcat: number;
}

export interface BloodProofReceiptV2Input {
  version: number;
  algorithm: string;
  attestationPubkey: BytesInput;
  payloadHash: BytesInput;
  signature?: BytesInput;
  signature64?: BytesInput;
  timestampMs: U64Input;
}

export interface BloodProofBundle {
  proofVersion?: number;
  tier?: BloodProofTier | string;
  kind: "block" | "blockhash" | "transaction" | "tx" | "account";
  slot: U64Input;
  leader?: BytesInput;
  leaderPubkey?: BytesInput;
  blockId?: BytesInput;
  lastBlockhash?: BytesInput;
  blockhash?: BytesInput;
  fecIndex?: number;
  fecRoot?: BytesInput;
  fecSeal?: BytesInput;
  fecSeal64?: BytesInput;
  blockIdBranch?: readonly BranchStepInput[];
  branch20B?: readonly BranchStepInput[];
  shredLeaf?: BlockShredLeafInput;
  chainedRoot?: BytesInput;
  chainedPrevFecRoot?: BytesInput;
  txSignature?: BytesInput;
  txShredLeaves?: readonly TxShredLeafInput[];
  epochValidatorSetRoot?: BytesInput;
  pubkey?: BytesInput;
  exists?: boolean;
  lamports?: U64Input;
  owner?: BytesInput | null;
  executable?: boolean;
  rentEpoch?: U64Input;
  space?: U64Input;
  dataSha256?: BytesInput | null;
  accountSlot?: U64Input | null;
  sure?: boolean;
  stale?: boolean;
  accountHash?: BytesInput;
  anchorSlot?: U64Input;
  anchorBlockId?: BytesInput;
  anchorBankHash?: BytesInput;
  lastWriteSig?: BytesInput | null;
  l1BlockAnchor?: Omit<BloodProofBundle, "l1BlockAnchor"> | null;
  receipt?: BloodProofReceiptV2Input;
  unverified?: Record<string, unknown>;
}

export interface VerifyProofOptions {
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
  computed?: string;
  expected?: string;
}

export interface BloodProofVerificationResult {
  valid: boolean;
  tier: BloodProofTier;
  trustLevel: BloodProofTrustLevel;
  checks: VerificationCheck[];
  totalMs: number;
  branchTrace: MerkleStepTrace[];
  computedBlockIdBase58: string;
  expectedBlockIdBase58: string;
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
  options: VerifyProofOptions;
  leaderPinSource: string | null;
  leaderPubkeyBase58: string | null;
  attestPinSource: string;
  attestPubkeyBase58: string;
}

const ALLOWED_BLOCK_KEYS = new Set([
  "proofVersion",
  "tier",
  "kind",
  "slot",
  "leader",
  "leaderPubkey",
  "blockId",
  "lastBlockhash",
  "blockhash",
  "fecIndex",
  "fecRoot",
  "fecSeal",
  "fecSeal64",
  "blockIdBranch",
  "branch20B",
  "shredLeaf",
  "chainedPrevFecRoot",
  "chainedRoot",
  "epochValidatorSetRoot",
  "unverified",
]);

const ALLOWED_TX_KEYS = new Set([...ALLOWED_BLOCK_KEYS, "txSignature", "txShredLeaves"]);

const ALLOWED_ACCOUNT_KEYS = new Set([
  "proofVersion",
  "tier",
  "kind",
  "pubkey",
  "slot",
  "exists",
  "lamports",
  "owner",
  "executable",
  "rentEpoch",
  "space",
  "dataSha256",
  "accountSlot",
  "sure",
  "stale",
  "accountHash",
  "anchorSlot",
  "anchorBlockId",
  "anchorBankHash",
  "lastWriteSig",
  "l1BlockAnchor",
  "receipt",
  "epochValidatorSetRoot",
  "unverified",
]);

const ALLOWED_SHRED_LEAF_KEYS = new Set([
  "slot",
  "fecSetIndex",
  "shredIndexInSet",
  "blockhashOffset",
  "shredBytesHex",
  "shredBytesBase64",
  "shredPayload",
  "shredBranch20B",
  "fecRoot",
  "fecSeal",
]);

const ALLOWED_TX_SHRED_LEAF_KEYS = new Set([
  "slot",
  "fecSetIndex",
  "fecIndex",
  "shredIndexInSet",
  "shredBytesHex",
  "shredBytesBase64",
  "shredPayload",
  "shredBranch20B",
  "fecRoot",
  "fecSeal",
  "blockIdBranch",
  "signatureOffsetInConcat",
]);

const ALLOWED_RECEIPT_V2_KEYS = new Set([
  "version",
  "algorithm",
  "attestationPubkey",
  "payloadHash",
  "signature",
  "signature64",
  "timestampMs",
]);

function decodeRawShredInput(leaf: {
  shredBytesHex?: string;
  shredBytesBase64?: string;
  shredPayload?: BytesInput;
}): Uint8Array {
  let raw: Uint8Array | null = null;
  if (leaf.shredBytesHex !== undefined) raw = decodeHex(leaf.shredBytesHex);
  if (leaf.shredBytesBase64 !== undefined) {
    const b64 = decodeBase64(leaf.shredBytesBase64);
    if (raw !== null && !constantTimeEqual(raw, b64)) {
      throw new Error("shredBytesHex and shredBytesBase64 disagree.");
    }
    raw = b64;
  }
  if (leaf.shredPayload !== undefined) {
    const p = leaf.shredPayload instanceof Uint8Array ? leaf.shredPayload : decodeHex(leaf.shredPayload);
    if (raw !== null && !constantTimeEqual(raw, p)) {
      throw new Error("shredPayload disagrees with shredBytesHex.");
    }
    raw = p;
  }
  if (!raw) throw new Error("Missing raw shred bytes.");
  return raw;
}

function parsePinnedKeyList(
  entries: readonly BytesInput[] | undefined,
  expectedLength: number,
): { provided: boolean; keys: Uint8Array[]; error: string | null } {
  if (!entries || entries.length === 0) return { provided: false, keys: [], error: null };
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

function resolveAliasedBytes(
  primary: BytesInput | undefined,
  alias: BytesInput | undefined,
  expectedLen: number,
  name: string,
): Uint8Array {
  const a = primary !== undefined ? decodeBytes(primary, expectedLen) : null;
  const b = alias !== undefined ? decodeBytes(alias, expectedLen) : null;
  if (a !== null && b !== null && !constantTimeEqual(a, b)) {
    throw new Error(`Conflicting alias values for ${name}.`);
  }
  const out = a ?? b;
  if (!out) throw new Error(`Missing required field ${name}.`);
  return out;
}

/**
 * Verifies a full V2 `BloodProofBundle` using the exact fail-closed `@bloodclient/verify`
 * pipeline: full `BLOOD_ACCOUNT_STATE_V2` & `BLOOD_PROOF_RECEIPT_V2` reconstruction for
 * accounts, mandatory authenticated Solana shreds (`shredLeaf` / `txShredLeaves`) for blocks
 * and transactions, strict top-level field binding, and mandatory authority pinning.
 */
export async function verifyProofBundle(
  proof: BloodProofBundle,
  options?: VerifyProofOptions,
): Promise<BloodProofVerificationResult> {
  const tStart = nowMs();
  const checks: VerificationCheck[] = [];
  let branchTrace: MerkleStepTrace[] = [];
  let computedBlockIdBase58 = "";
  let expectedBlockIdBase58 = "";

  const allowUntrustedSelfSigned = options?.allowUntrustedSelfSigned === true;
  let pinnedAuthorityMatches = 0;
  let selfSignedOptIns = 0;
  let authorityRejected = false;
  let signatureFailed = false;

  const isBlockKind = proof.kind === "block" || proof.kind === "blockhash";
  const isTxKind = proof.kind === "tx" || proof.kind === "transaction";
  const isTier1BlockOrTx = isBlockKind || isTxKind;
  const isAccountKind = proof.kind === "account";

  const tier: BloodProofTier = isAccountKind
    ? PROOF_TIERS.FRAUD_PROVABLE_ATTESTATION
    : PROOF_TIERS.L1_CRYPTOGRAPHIC_PROOF;

  if (!isTier1BlockOrTx && !isAccountKind) {
    return {
      valid: false,
      tier,
      trustLevel: "untrusted_rejected",
      checks: [
        {
          name: "proof_structure",
          ok: false,
          elapsedMs: 0,
          detail: `Unsupported proof kind "${String((proof as { kind?: unknown }).kind)}"`,
        },
      ],
      totalMs: roundMs(nowMs() - tStart),
      branchTrace,
      computedBlockIdBase58,
      expectedBlockIdBase58,
    };
  }

  const allowedKeys = isAccountKind
    ? ALLOWED_ACCOUNT_KEYS
    : isTxKind
      ? ALLOWED_TX_KEYS
      : ALLOWED_BLOCK_KEYS;
  const unknownTop = findUnknownKeys(proof as unknown as Record<string, unknown>, allowedKeys);
  if (unknownTop.length > 0) {
    checks.push({
      name: "strict_field_binding",
      ok: false,
      elapsedMs: 0,
      detail: `UNKNOWN_UNSIGNED_FIELD: Top-level field(s) [${unknownTop.join(", ")}] are not cryptographically bound`,
    });
  }
  if (proof.tier !== undefined && proof.tier !== tier) {
    checks.push({
      name: "strict_field_binding",
      ok: false,
      elapsedMs: 0,
      detail: `Claimed tier "${String(proof.tier)}" does not match expected tier "${tier}"`,
      computed: tier,
      expected: String(proof.tier),
    });
  }
  if (proof.proofVersion !== 2) {
    checks.push({
      name: "strict_field_binding",
      ok: false,
      elapsedMs: 0,
      detail: `Expected proofVersion 2, received ${String(proof.proofVersion)}`,
      computed: "2",
      expected: String(proof.proofVersion),
    });
  }

  let proofSlot: bigint | null = null;
  try {
    proofSlot = parseU64(proof.slot, "slot");
  } catch (err) {
    checks.push({
      name: "proof_structure",
      ok: false,
      elapsedMs: 0,
      detail: err instanceof Error ? err.message : "Invalid slot",
    });
  }

  if (isTier1BlockOrTx) {
    let leaderBytes: Uint8Array | null = null;
    let blockIdBytes: Uint8Array | null = null;
    let blockhashBytes: Uint8Array | null = null;
    let fecRootBytes: Uint8Array | null = null;
    let fecSealBytes: Uint8Array | null = null;
    let branchInput: readonly BranchStepInput[] | null = null;

    try {
      leaderBytes = resolveAliasedBytes(proof.leader, proof.leaderPubkey, 32, "leader");
      blockIdBytes = decodeBytes(proof.blockId as BytesInput, 32);
      blockhashBytes = resolveAliasedBytes(proof.lastBlockhash, proof.blockhash, 32, "blockhash");
      fecRootBytes = decodeBytes(proof.fecRoot as BytesInput, 32);
      fecSealBytes = resolveAliasedBytes(proof.fecSeal, proof.fecSeal64, 64, "fecSeal");
      branchInput = proof.blockIdBranch ?? proof.branch20B ?? null;
      if (!Array.isArray(branchInput)) throw new Error("Missing blockIdBranch.");
      if (typeof proof.fecIndex !== "number" || !Number.isSafeInteger(proof.fecIndex) || proof.fecIndex < 0) {
        throw new Error("Invalid fecIndex.");
      }
    } catch (err) {
      checks.push({
        name: "proof_structure",
        ok: false,
        elapsedMs: 0,
        detail: err instanceof Error ? err.message : "Missing required Tier-1 proof fields",
      });
    }

    const tLeaf = nowMs();
    let parsedTick: ParsedSolanaDataShred | null = null;
    if (!proof.shredLeaf || typeof proof.shredLeaf !== "object") {
      checks.push({
        name: "shred_leaf_commitment",
        ok: false,
        elapsedMs: roundMs(nowMs() - tLeaf),
        detail: "MISSING_SHRED_LEAF: Tier-1 block/tx proofs require an authenticated Solana tick shredLeaf",
      });
    } else {
      const unknownLeaf = findUnknownKeys(
        proof.shredLeaf as unknown as Record<string, unknown>,
        ALLOWED_SHRED_LEAF_KEYS,
      );
      if (unknownLeaf.length > 0) {
        checks.push({
          name: "strict_field_binding",
          ok: false,
          elapsedMs: 0,
          detail: `UNKNOWN_UNSIGNED_FIELD: shredLeaf has unknown key(s): ${unknownLeaf.join(", ")}`,
        });
      }
      try {
        const rawTick = decodeRawShredInput(proof.shredLeaf);
        const parsed = parseSolanaDataShred(rawTick);
        parsedTick = parsed;

        const leafSlot = parseU64(proof.shredLeaf.slot, "shredLeaf.slot");
        const slotOk = proofSlot !== null && parsed.slot === proofSlot && leafSlot === proofSlot;
        checks.push({
          name: "shred_header_slot",
          ok: slotOk,
          elapsedMs: roundMs(nowMs() - tLeaf),
          detail: slotOk
            ? `Shred header slot (bytes 65..73 LE) matches slot ${parsed.slot.toString()}`
            : `Shred header slot (${parsed.slot.toString()}) diverged from claimed proof.slot (${proofSlot?.toString() ?? "invalid"})`,
          computed: parsed.slot.toString(),
          expected: proofSlot?.toString() ?? String(proof.slot),
        });

        const leafFecRoot = decodeBytes(proof.shredLeaf.fecRoot, 32);
        const leafFecSeal = decodeBytes(proof.shredLeaf.fecSeal, 64);
        const headerMetaOk =
          proof.shredLeaf.shredIndexInSet === parsed.shredIndexInSet &&
          proof.shredLeaf.fecSetIndex === parsed.fecSetIndex &&
          constantTimeEqual(parsed.headerSeal, leafFecSeal) &&
          (fecRootBytes === null || constantTimeEqual(leafFecRoot, fecRootBytes)) &&
          (fecSealBytes === null || constantTimeEqual(leafFecSeal, fecSealBytes));

        const bhOff = proof.shredLeaf.blockhashOffset;
        const bhOffValid =
          Number.isSafeInteger(bhOff) &&
          bhOff >= SOLANA_DATA_SHRED_HEADER_LEN &&
          bhOff + 32 <= parsed.dataEnd;
        const bhSlice = bhOffValid ? rawTick.subarray(bhOff, bhOff + 32) : new Uint8Array(0);
        const bhMatch =
          bhOffValid &&
          blockhashBytes !== null &&
          bhSlice.byteLength === 32 &&
          constantTimeEqual(bhSlice, blockhashBytes);

        checks.push({
          name: "blockhash_commitment",
          ok: bhMatch,
          elapsedMs: roundMs(nowMs() - tLeaf),
          detail: bhMatch
            ? `Blockhash bytes at shred offset ${bhOff} match authenticated tick shred`
            : "Claimed blockhash diverged from authenticated tick shred bytes",
          computed: bhSlice.byteLength === 32 ? encodeBase58(bhSlice) : "out_of_bounds",
          expected: blockhashBytes ? encodeBase58(blockhashBytes) : String(proof.lastBlockhash ?? proof.blockhash),
        });

        const lh = await shredLeafHash(parsed.leafPayload);
        const shredBr = await verifyBlockIdBranch(
          lh,
          proof.shredLeaf.shredIndexInSet,
          proof.shredLeaf.shredBranch20B,
          leafFecRoot,
        );
        const merkleOk = headerMetaOk && shredBr.ok;
        checks.push({
          name: "shred_leaf_merkle",
          ok: merkleOk,
          elapsedMs: roundMs(nowMs() - tLeaf),
          detail: merkleOk
            ? `Tick shred leaf #${parsed.shredIndexInSet} hashed cleanly to leader-signed FEC root`
            : "Shred leaf hash or header metadata diverged from leader-signed FEC root",
          computed: shredBr.computedBlockIdBase58,
          expected: encodeBase58(leafFecRoot),
        });
      } catch (err) {
        checks.push({
          name: "shred_leaf_commitment",
          ok: false,
          elapsedMs: roundMs(nowMs() - tLeaf),
          detail: err instanceof Error ? err.message : "Invalid shredLeaf",
        });
      }
    }

    if (leaderBytes && fecRootBytes && fecSealBytes) {
      const sealRes = await verifyLeaderFecSeal(leaderBytes, fecRootBytes, fecSealBytes);
      if (!sealRes.ok) signatureFailed = true;
      checks.push({
        name: "leader_fec_seal",
        ok: sealRes.ok,
        elapsedMs: sealRes.elapsedMs,
        detail: sealRes.detail,
      });
    } else {
      signatureFailed = true;
      checks.push({
        name: "leader_fec_seal",
        ok: false,
        elapsedMs: 0,
        detail: "Missing leader, fecRoot, or fecSeal",
      });
    }

    const tLeaderAuth = nowMs();
    if (!leaderBytes) {
      authorityRejected = true;
      checks.push({
        name: "trusted_leader_authority",
        ok: false,
        elapsedMs: roundMs(nowMs() - tLeaderAuth),
        detail: "UNTRUSTED_SIGNER: Missing 32-byte leader pubkey",
      });
    } else {
      const leaderShort = `${encodeBase58(leaderBytes).slice(0, 8)}...`;
      const pinned = parsePinnedKeyList(options?.trustedLeaders, 32);
      if (pinned.error) {
        authorityRejected = true;
        checks.push({
          name: "trusted_leader_authority",
          ok: false,
          elapsedMs: roundMs(nowMs() - tLeaderAuth),
          detail: `UNTRUSTED_SIGNER: Invalid trustedLeaders option (${pinned.error})`,
        });
      } else if (pinned.provided) {
        const matched = pinned.keys.some((pk) => constantTimeEqual(pk, leaderBytes));
        if (matched) {
          pinnedAuthorityMatches += 1;
          checks.push({
            name: "trusted_leader_authority",
            ok: true,
            elapsedMs: roundMs(nowMs() - tLeaderAuth),
            detail: `Leader ${leaderShort} matched pinned trustedLeaders (${pinned.keys.length} pinned)`,
          });
        } else {
          authorityRejected = true;
          checks.push({
            name: "trusted_leader_authority",
            ok: false,
            elapsedMs: roundMs(nowMs() - tLeaderAuth),
            detail: `UNTRUSTED_SIGNER: Leader ${leaderShort} is not in pinned trustedLeaders`,
          });
        }
      } else if (allowUntrustedSelfSigned) {
        selfSignedOptIns += 1;
        checks.push({
          name: "trusted_leader_authority",
          ok: true,
          elapsedMs: roundMs(nowMs() - tLeaderAuth),
          detail: `UNTRUSTED_SELF_SIGNED: Leader ${leaderShort} allowed only via explicit opt-in`,
        });
      } else {
        authorityRejected = true;
        checks.push({
          name: "trusted_leader_authority",
          ok: false,
          elapsedMs: roundMs(nowMs() - tLeaderAuth),
          detail: `UNTRUSTED_SIGNER: No trustedLeaders pin provided for leader ${leaderShort}`,
        });
      }
    }

    if (fecRootBytes && proof.fecIndex !== undefined && branchInput && blockIdBytes) {
      const brRes = await verifyBlockIdBranch(fecRootBytes, proof.fecIndex, branchInput, blockIdBytes);
      branchTrace = brRes.steps;
      computedBlockIdBase58 = brRes.computedBlockIdBase58;
      expectedBlockIdBase58 = brRes.expectedBlockIdBase58;
      checks.push({
        name: "block_id_merkle_branch",
        ok: brRes.ok,
        elapsedMs: brRes.elapsedMs,
        detail: brRes.detail,
        computed: brRes.computedBlockIdBase58,
        expected: brRes.expectedBlockIdBase58,
      });
    } else {
      checks.push({
        name: "block_id_merkle_branch",
        ok: false,
        elapsedMs: 0,
        detail: "Missing fecRoot, fecIndex, blockIdBranch, or blockId",
      });
    }

    if (proof.chainedRoot !== undefined || proof.chainedPrevFecRoot !== undefined) {
      const tChain = nowMs();
      try {
        if (!parsedTick?.chainedRoot) throw new Error("Shred has no chained previous FEC root");
        let ok = true;
        if (proof.chainedRoot !== undefined) {
          ok = ok && constantTimeEqual(decodeBytes(proof.chainedRoot, 32), parsedTick.chainedRoot);
        }
        if (proof.chainedPrevFecRoot !== undefined) {
          ok = ok && constantTimeEqual(decodeBytes(proof.chainedPrevFecRoot, 32), parsedTick.chainedRoot);
        }
        checks.push({
          name: "chained_fec_continuity",
          ok,
          elapsedMs: roundMs(nowMs() - tChain),
          detail: ok
            ? "Chained previous FEC root matches authenticated shred header"
            : "Claimed chained root diverged from authenticated shred",
          computed: encodeBase58(parsedTick.chainedRoot),
          expected: encodeBase58(
            decodeBytes((proof.chainedRoot ?? proof.chainedPrevFecRoot) as BytesInput, 32),
          ),
        });
      } catch (err) {
        checks.push({
          name: "chained_fec_continuity",
          ok: false,
          elapsedMs: roundMs(nowMs() - tChain),
          detail: err instanceof Error ? err.message : "Invalid chained root",
        });
      }
    }

    if (isTxKind) {
      const tTx = nowMs();
      if (proof.txSignature === undefined) {
        checks.push({
          name: "tx_signature_in_shred",
          ok: false,
          elapsedMs: 0,
          detail: "Missing txSignature on transaction proof",
        });
      } else if (
        !Array.isArray(proof.txShredLeaves) ||
        proof.txShredLeaves.length < 1 ||
        proof.txShredLeaves.length > 2
      ) {
        checks.push({
          name: "tx_signature_in_shred",
          ok: false,
          elapsedMs: 0,
          detail: "MISSING_TX_SHRED_LEAF: Transaction proofs require 1 or 2 consecutive authenticated txShredLeaves",
        });
      } else {
        try {
          const expectedTxSig = decodeBytes(proof.txSignature, 64);
          const parsedLeaves: ParsedSolanaDataShred[] = [];
          const cleanPayloads: Uint8Array[] = [];
          let sigOffset: number | null = null;
          let failDetail = "";

          for (let i = 0; i < proof.txShredLeaves.length; i += 1) {
            const leaf = proof.txShredLeaves[i];
            const unknownLeaf = findUnknownKeys(
              leaf as unknown as Record<string, unknown>,
              ALLOWED_TX_SHRED_LEAF_KEYS,
            );
            if (unknownLeaf.length > 0) {
              failDetail = `UNKNOWN_UNSIGNED_FIELD: txShredLeaves[${i}] has unknown key(s): ${unknownLeaf.join(", ")}`;
              break;
            }
            if (!Number.isSafeInteger(leaf.signatureOffsetInConcat) || leaf.signatureOffsetInConcat < 0) {
              failDetail = `Invalid txShredLeaves[${i}].signatureOffsetInConcat`;
              break;
            }
            if (sigOffset === null) sigOffset = leaf.signatureOffsetInConcat;
            else if (sigOffset !== leaf.signatureOffsetInConcat) {
              failDetail = "Mismatched signatureOffsetInConcat across split tx shreds";
              break;
            }

            const raw = decodeRawShredInput(leaf);
            const parsed = parseSolanaDataShred(raw);
            const leafSlot = parseU64(leaf.slot, `txShredLeaves[${i}].slot`);
            if (proofSlot === null || parsed.slot !== proofSlot || leafSlot !== proofSlot) {
              failDetail = `txShredLeaves[${i}] header slot (${parsed.slot.toString()}) diverged from proof.slot (${proofSlot?.toString() ?? "invalid"})`;
              break;
            }

            const leafFecRoot = decodeBytes(leaf.fecRoot, 32);
            const leafFecSeal = decodeBytes(leaf.fecSeal, 64);
            if (
              leaf.shredIndexInSet !== parsed.shredIndexInSet ||
              leaf.fecSetIndex !== parsed.fecSetIndex ||
              !constantTimeEqual(parsed.headerSeal, leafFecSeal)
            ) {
              failDetail = `txShredLeaves[${i}] metadata conflicts with raw shred header`;
              break;
            }
            const lh = await shredLeafHash(parsed.leafPayload);
            const leafBr = await verifyBlockIdBranch(lh, leaf.shredIndexInSet, leaf.shredBranch20B, leafFecRoot);
            if (!leafBr.ok) {
              failDetail = `txShredLeaves[${i}] shred Merkle branch failed`;
              break;
            }
            if (!leaderBytes || !(await verifyLeaderFecSeal(leaderBytes, leafFecRoot, leafFecSeal)).ok) {
              signatureFailed = true;
              failDetail = `txShredLeaves[${i}] Ed25519 leader FEC seal invalid`;
              break;
            }
            if (
              !blockIdBytes ||
              !(await verifyBlockIdBranch(leafFecRoot, leaf.fecIndex, leaf.blockIdBranch, blockIdBytes)).ok
            ) {
              failDetail = `txShredLeaves[${i}] blockIdBranch failed`;
              break;
            }
            parsedLeaves.push(parsed);
            cleanPayloads.push(parsed.dataPayload);
          }

          if (failDetail) {
            checks.push({
              name: "tx_signature_in_shred",
              ok: false,
              elapsedMs: roundMs(nowMs() - tTx),
              detail: failDetail,
            });
          } else {
            if (parsedLeaves.length === 2) {
              if (parsedLeaves[1].shredIndex !== parsedLeaves[0].shredIndex + 1) {
                throw new Error("Split tx shreds are not consecutive.");
              }
              if ((parsedLeaves[0].flags & 0x40) !== 0) {
                throw new Error("Split tx signature cannot cross DATA_COMPLETE_SHRED boundary.");
              }
              const p0Len = cleanPayloads[0].byteLength;
              if (sigOffset === null || sigOffset >= p0Len || sigOffset + 64 <= p0Len) {
                throw new Error("2-shred tx proof offset does not span shred boundary.");
              }
            }
            const concatPayload =
              cleanPayloads.length === 1 ? cleanPayloads[0] : concatBytes(cleanPayloads[0], cleanPayloads[1]);
            const off = sigOffset ?? 0;
            if (off + 64 > concatPayload.byteLength) {
              checks.push({
                name: "tx_signature_in_shred",
                ok: false,
                elapsedMs: roundMs(nowMs() - tTx),
                detail: `signatureOffsetInConcat out of concatenated shred payload bounds`,
              });
            } else {
              const extracted = concatPayload.subarray(off, off + 64);
              const ok = constantTimeEqual(extracted, expectedTxSig);
              checks.push({
                name: "tx_signature_in_shred",
                ok,
                elapsedMs: roundMs(nowMs() - tTx),
                detail: ok
                  ? `64B txSignature verified at offset ${off} across ${cleanPayloads.length} authenticated data shred(s)`
                  : `Claimed txSignature diverged from authenticated shred payload bytes at offset ${off}`,
                computed: encodeBase58(extracted),
                expected: encodeBase58(expectedTxSig),
              });
            }
          }
        } catch (err) {
          checks.push({
            name: "tx_signature_in_shred",
            ok: false,
            elapsedMs: roundMs(nowMs() - tTx),
            detail: err instanceof Error ? err.message : "Invalid txShredLeaves",
          });
        }
      }
    }
  }

  if (isAccountKind) {
    const tAcct = nowMs();
    let computedAccountHash: Uint8Array | null = null;
    let anchorSlotVal: bigint | null = null;
    let anchorBlockIdBytes: Uint8Array | null = null;
    let resolvedAttestBytes: Uint8Array | null = null;

    try {
      if (proof.pubkey === undefined || proofSlot === null) throw new Error("Missing pubkey or slot.");
      if (typeof proof.exists !== "boolean" || typeof proof.sure !== "boolean" || typeof proof.stale !== "boolean") {
        throw new Error("Missing exists/sure/stale booleans.");
      }
      if (typeof proof.executable !== "boolean") throw new Error("Missing executable boolean.");
      if (proof.accountHash === undefined) throw new Error("Missing accountHash.");

      const lamportsVal = parseU64(proof.lamports, "lamports");
      const rentEpochVal = parseU64(proof.rentEpoch, "rentEpoch");
      const spaceVal = parseU64(proof.space, "space");
      if (proof.exists) {
        if (lamportsVal === 0n) throw new Error("exists=true requires lamports > 0.");
        if (!proof.owner || proof.accountSlot === null || proof.accountSlot === undefined || !proof.dataSha256) {
          throw new Error("exists=true requires owner, accountSlot, and dataSha256.");
        }
        if (spaceVal === 0n && encodeHex(decodeBytes(proof.dataSha256, 32)) !== EMPTY_SHA256_HEX) {
          throw new Error("space=0 requires dataSha256 == SHA-256(empty).");
        }
      } else {
        if (
          lamportsVal !== 0n ||
          proof.owner != null ||
          proof.executable !== false ||
          rentEpochVal !== 0n ||
          spaceVal !== 0n ||
          proof.dataSha256 != null ||
          proof.accountSlot != null
        ) {
          throw new Error("exists=false requires zeroed/null account fields.");
        }
      }

      computedAccountHash = await computeAccountCommitmentV2({
        pubkey: proof.pubkey,
        slot: proofSlot,
        exists: proof.exists,
        accountSlot: proof.accountSlot,
        lamports: lamportsVal,
        owner: proof.owner,
        executable: proof.executable,
        rentEpoch: rentEpochVal,
        space: spaceVal,
        dataSha256: proof.dataSha256,
        sure: proof.sure,
        stale: proof.stale,
      });

      const claimedAccountHash = decodeBytes(proof.accountHash, 32);
      const ok = constantTimeEqual(computedAccountHash, claimedAccountHash);
      checks.push({
        name: "account_commitment_v2",
        ok,
        elapsedMs: roundMs(nowMs() - tAcct),
        detail: ok
          ? "Reconstructed BLOOD_ACCOUNT_STATE_V2 matches accountHash"
          : "Reconstructed BLOOD_ACCOUNT_STATE_V2 diverged from claimed accountHash (account field tampered)",
        computed: encodeBase58(computedAccountHash),
        expected: encodeBase58(claimedAccountHash),
      });
    } catch (err) {
      checks.push({
        name: "account_commitment_v2",
        ok: false,
        elapsedMs: roundMs(nowMs() - tAcct),
        detail: err instanceof Error ? err.message : "Failed to reconstruct BLOOD_ACCOUNT_STATE_V2",
      });
    }

    const tRec = nowMs();
    if (!proof.receipt || typeof proof.receipt !== "object") {
      signatureFailed = true;
      checks.push({
        name: "receipt_payload_v2",
        ok: false,
        elapsedMs: 0,
        detail: "Missing Tier-2 V2 receipt",
      });
      checks.push({
        name: "attestation_receipt",
        ok: false,
        elapsedMs: 0,
        detail: "Missing Tier-2 attestation signature",
      });
    } else {
      const unknownRec = findUnknownKeys(
        proof.receipt as unknown as Record<string, unknown>,
        ALLOWED_RECEIPT_V2_KEYS,
      );
      if (unknownRec.length > 0) {
        checks.push({
          name: "strict_field_binding",
          ok: false,
          elapsedMs: 0,
          detail: `UNKNOWN_UNSIGNED_FIELD: receipt has unknown key(s): ${unknownRec.join(", ")}`,
        });
      }
      try {
        if (proof.receipt.version !== 2) throw new Error(`Expected receipt.version === 2`);
        if (proof.receipt.algorithm !== "Ed25519") throw new Error(`Expected receipt.algorithm === "Ed25519"`);
        resolvedAttestBytes = decodeBytes(proof.receipt.attestationPubkey, 32);
        const receiptSig = resolveAliasedBytes(
          proof.receipt.signature,
          proof.receipt.signature64,
          64,
          "receipt.signature",
        );
        const claimedPayloadHash = decodeBytes(proof.receipt.payloadHash, 32);
        if (!computedAccountHash || proof.pubkey === undefined || proofSlot === null) {
          throw new Error("Cannot rebuild receipt without valid account commitment");
        }
        anchorSlotVal = parseU64(proof.anchorSlot, "anchorSlot");
        anchorBlockIdBytes = decodeBytes(proof.anchorBlockId as BytesInput, 32);
        const anchorBankHashBytes = decodeBytes(proof.anchorBankHash as BytesInput, 32);
        const tsMs = parseU64(proof.receipt.timestampMs, "receipt.timestampMs");

        const receiptBytes = encodeBloodProofReceiptV2({
          pubkey: proof.pubkey,
          slot: proofSlot,
          accountHash: computedAccountHash,
          sure: proof.sure as boolean,
          stale: proof.stale as boolean,
          anchorSlot: anchorSlotVal,
          anchorBlockId: anchorBlockIdBytes,
          anchorBankHash: anchorBankHashBytes,
          lastWriteSig: proof.lastWriteSig ?? null,
          timestampMs: tsMs,
        });
        const computedPayloadHash = await sha256(receiptBytes);
        const payloadOk = constantTimeEqual(computedPayloadHash, claimedPayloadHash);
        checks.push({
          name: "receipt_payload_v2",
          ok: payloadOk,
          elapsedMs: roundMs(nowMs() - tRec),
          detail: payloadOk
            ? "Reconstructed SHA-256(BLOOD_PROOF_RECEIPT_V2) matches receipt.payloadHash"
            : "Reconstructed SHA-256(BLOOD_PROOF_RECEIPT_V2) diverged from receipt.payloadHash",
          computed: encodeBase58(computedPayloadHash),
          expected: encodeBase58(claimedPayloadHash),
        });

        const tSig = nowMs();
        const key = await globalThis.crypto.subtle.importKey(
          "raw",
          toBufferSource(resolvedAttestBytes),
          { name: "Ed25519" },
          false,
          ["verify"],
        );
        const sigOk = await globalThis.crypto.subtle.verify(
          "Ed25519",
          key,
          toBufferSource(receiptSig),
          toBufferSource(computedPayloadHash),
        );
        if (!sigOk) signatureFailed = true;
        checks.push({
          name: "attestation_receipt",
          ok: sigOk,
          elapsedMs: roundMs(nowMs() - tSig),
          detail: sigOk
            ? "Non-repudiable Blood Ed25519 V2 receipt signature valid over rebuilt digest"
            : "Blood Ed25519 signature invalid over rebuilt BLOOD_PROOF_RECEIPT_V2 digest",
        });
      } catch (err) {
        signatureFailed = true;
        checks.push({
          name: "receipt_payload_v2",
          ok: false,
          elapsedMs: roundMs(nowMs() - tRec),
          detail: err instanceof Error ? err.message : "Invalid V2 receipt",
        });
        checks.push({
          name: "attestation_receipt",
          ok: false,
          elapsedMs: 0,
          detail: "Attestation signature rejected on invalid V2 receipt",
        });
      }
    }

    const tAuth = nowMs();
    if (!resolvedAttestBytes) {
      authorityRejected = true;
      checks.push({
        name: "trusted_attestation_authority",
        ok: false,
        elapsedMs: roundMs(nowMs() - tAuth),
        detail: "UNTRUSTED_SIGNER: Missing 32-byte attestationPubkey",
      });
    } else {
      const attestShort = `${encodeBase58(resolvedAttestBytes).slice(0, 8)}...`;
      const pinned = parsePinnedKeyList(options?.trustedAttestationPubkeys, 32);
      if (pinned.error) {
        authorityRejected = true;
        checks.push({
          name: "trusted_attestation_authority",
          ok: false,
          elapsedMs: roundMs(nowMs() - tAuth),
          detail: `UNTRUSTED_SIGNER: Invalid trustedAttestationPubkeys (${pinned.error})`,
        });
      } else if (pinned.provided) {
        const matched = pinned.keys.some((pk) => constantTimeEqual(pk, resolvedAttestBytes!));
        if (matched) {
          pinnedAuthorityMatches += 1;
          checks.push({
            name: "trusted_attestation_authority",
            ok: true,
            elapsedMs: roundMs(nowMs() - tAuth),
            detail: `Attestation key ${attestShort} matched pinned trustedAttestationPubkeys`,
          });
        } else {
          authorityRejected = true;
          checks.push({
            name: "trusted_attestation_authority",
            ok: false,
            elapsedMs: roundMs(nowMs() - tAuth),
            detail: `UNTRUSTED_SIGNER: Attestation key ${attestShort} is not in pinned trustedAttestationPubkeys`,
          });
        }
      } else if (allowUntrustedSelfSigned) {
        selfSignedOptIns += 1;
        checks.push({
          name: "trusted_attestation_authority",
          ok: true,
          elapsedMs: roundMs(nowMs() - tAuth),
          detail: `UNTRUSTED_SELF_SIGNED: Attestation key ${attestShort} allowed via explicit opt-in`,
        });
      } else {
        authorityRejected = true;
        checks.push({
          name: "trusted_attestation_authority",
          ok: false,
          elapsedMs: roundMs(nowMs() - tAuth),
          detail: `UNTRUSTED_SIGNER: No trustedAttestationPubkeys pin provided for ${attestShort}`,
        });
      }
    }

    if (anchorSlotVal !== null && anchorBlockIdBytes !== null) {
      if (anchorSlotVal > 0n) {
        if (!proof.l1BlockAnchor) {
          checks.push({
            name: "l1_block_anchor",
            ok: false,
            elapsedMs: 0,
            detail: `MISSING_L1_BLOCK_ANCHOR: anchorSlot ${anchorSlotVal.toString()} requires l1BlockAnchor`,
          });
        } else {
          const anchorVerdict = await verifyProofBundle(
            proof.l1BlockAnchor as BloodProofBundle,
            options,
          );
          branchTrace = anchorVerdict.branchTrace;
          computedBlockIdBase58 = anchorVerdict.computedBlockIdBase58;
          expectedBlockIdBase58 = anchorVerdict.expectedBlockIdBase58;
          for (const c of anchorVerdict.checks) {
            checks.push({ ...c, name: `l1BlockAnchor.${c.name}` });
          }
          if (anchorVerdict.trustLevel === "untrusted_rejected") authorityRejected = true;
          else if (anchorVerdict.trustLevel === "untrusted_self_signed") selfSignedOptIns += 1;
          else if (anchorVerdict.trustLevel === "trusted_pinned") pinnedAuthorityMatches += 1;

          let bindOk = false;
          try {
            const subSlot = parseU64(proof.l1BlockAnchor.slot, "l1BlockAnchor.slot");
            const subBid = decodeBytes(proof.l1BlockAnchor.blockId as BytesInput, 32);
            bindOk = subSlot === anchorSlotVal && constantTimeEqual(subBid, anchorBlockIdBytes);
          } catch {
            bindOk = false;
          }
          checks.push({
            name: "l1_block_anchor_binding",
            ok: bindOk && anchorVerdict.valid,
            elapsedMs: 0,
            detail: bindOk && anchorVerdict.valid
              ? `l1BlockAnchor verified and bound to anchorSlot ${anchorSlotVal.toString()}`
              : "l1BlockAnchor failed verification or diverged from anchorSlot/anchorBlockId",
          });
        }
      } else {
        const bankZero =
          proof.anchorBankHash !== undefined && isAllZero(decodeBytes(proof.anchorBankHash, 32));
        if (!isAllZero(anchorBlockIdBytes) || !bankZero || proof.l1BlockAnchor != null) {
          checks.push({
            name: "l1_block_anchor_binding",
            ok: false,
            elapsedMs: 0,
            detail: "anchorSlot == 0 requires zeroed anchorBlockId/anchorBankHash and null l1BlockAnchor",
          });
        }
      }
    }
  }

  const allChecksOk = checks.length > 0 && checks.every((c) => c.ok);
  let trustLevel: BloodProofTrustLevel;
  if (authorityRejected || signatureFailed || !allChecksOk) {
    trustLevel = "untrusted_rejected";
  } else if (selfSignedOptIns > 0) {
    trustLevel = "untrusted_self_signed";
  } else if (pinnedAuthorityMatches > 0) {
    trustLevel = "trusted_pinned";
  } else if (allowUntrustedSelfSigned) {
    trustLevel = "untrusted_self_signed";
  } else {
    trustLevel = "untrusted_rejected";
  }

  return {
    valid: allChecksOk && trustLevel !== "untrusted_rejected",
    tier,
    trustLevel,
    checks,
    totalMs: roundMs(nowMs() - tStart),
    branchTrace,
    computedBlockIdBase58,
    expectedBlockIdBase58,
  };
}

function flipBase58Bit(b58: string, byteIdx: number, mask = 0x01): string {
  const bytes = decodeBase58(b58).slice();
  bytes[byteIdx % bytes.byteLength] ^= mask;
  return encodeBase58(bytes);
}

function flipHexBit(hex: string, byteIdx: number, mask = 0x01): string {
  const bytes = decodeHex(hex).slice();
  bytes[byteIdx % bytes.byteLength] ^= mask;
  return encodeHex(bytes);
}

/**
 * Applies a real user-visible field tamper mutation to a cloned `BloodProofBundle` without
 * modifying the original live proof.
 */
export function applyEvilRpcTamper(
  clean: BloodProofBundle,
  attack: TamperAttackKind,
): { tampered: BloodProofBundle; mutatedField: string | null; description: string | null } {
  if (attack === "none") {
    return { tampered: clean, mutatedField: null, description: null };
  }

  const clone = structuredClone(clean);

  if (attack === "change_lamports" && clone.kind === "account" && clone.lamports !== undefined) {
    const prev = parseU64(clone.lamports, "lamports");
    const spoofed = prev + 10_000_000_000_000n; // +10,000 SOL
    clone.lamports =
      spoofed <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(spoofed) : spoofed.toString();
    return {
      tampered: clone,
      mutatedField: "lamports (+10,000 SOL)",
      description: `Spoofed lamports from ${prev.toString()} to ${spoofed.toString()}`,
    };
  }

  if (attack === "change_owner" && clone.kind === "account") {
    const attackerOwner = new Uint8Array(32).fill(0x5a);
    const prevOwner = typeof clone.owner === "string" ? clone.owner : "null";
    const nextOwner =
      typeof clone.owner === "string"
        ? flipBase58Bit(clone.owner, 0, 0x01)
        : encodeBase58(attackerOwner);
    clone.owner = nextOwner;
    return {
      tampered: clone,
      mutatedField: "owner",
      description: `Spoofed owner from ${prevOwner.slice(0, 8)}... to ${nextOwner.slice(0, 8)}...`,
    };
  }

  if (attack === "change_slot") {
    const prevSlot = parseU64(clone.slot, "slot");
    const nextSlot = prevSlot + 1n;
    clone.slot =
      nextSlot <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(nextSlot) : nextSlot.toString();
    return {
      tampered: clone,
      mutatedField: "slot (+1)",
      description: `Spoofed slot from ${prevSlot.toString()} to ${nextSlot.toString()}`,
    };
  }

  if (attack === "change_tx_signature" && typeof clone.txSignature === "string") {
    clone.txSignature = flipBase58Bit(clone.txSignature, 0, 0x01);
    return {
      tampered: clone,
      mutatedField: "txSignature[0]",
      description: "Flipped 1 bit in claimed 64-byte transaction signature",
    };
  }

  if (attack === "change_blockhash") {
    const target = clone.kind === "account" && clone.l1BlockAnchor ? clone.l1BlockAnchor : clone;
    const bh = target.lastBlockhash ?? target.blockhash;
    if (typeof bh === "string") {
      const next = flipBase58Bit(bh, 12, 0x04);
      if (target.lastBlockhash !== undefined) target.lastBlockhash = next;
      else target.blockhash = next;
      return {
        tampered: clone,
        mutatedField: clone.kind === "account" ? "l1BlockAnchor.lastBlockhash" : "lastBlockhash",
        description: "Mutated blockhash byte[12] to trigger tick shred mismatch",
      };
    }
  }

  if (attack === "forge_leader_seal") {
    const target = clone.kind === "account" && clone.l1BlockAnchor ? clone.l1BlockAnchor : clone;
    const seal = target.fecSeal ?? target.fecSeal64;
    if (typeof seal === "string") {
      const next = flipBase58Bit(seal, 42, 0x02);
      if (target.fecSeal !== undefined) target.fecSeal = next;
      else target.fecSeal64 = next;
      return {
        tampered: clone,
        mutatedField: clone.kind === "account" ? "l1BlockAnchor.fecSeal" : "fecSeal",
        description: "Flipped 1 bit in 64-byte leader Ed25519 FEC seal",
      };
    }
  }

  if (attack === "corrupt_merkle_branch") {
    const target = clone.kind === "account" && clone.l1BlockAnchor ? clone.l1BlockAnchor : clone;
    const br = target.blockIdBranch ?? target.branch20B;
    if (Array.isArray(br) && br.length > 0) {
      const first = br[0];
      const nextBr = br.slice();
      if (typeof first === "string") {
        nextBr[0] = flipHexBit(first, 5, 0x10);
      } else if (typeof first === "object" && first !== null && !(first instanceof Uint8Array)) {
        const sibHex = first.siblingHex ?? encodeHex(decodeBytes(first.sibling as BytesInput, 20));
        const mutHex = flipHexBit(sibHex, 5, 0x10);
        nextBr[0] = {
          ...first,
          siblingHex: mutHex,
          sibling: encodeBase58(decodeHex(mutHex)),
        };
      }
      if (target.blockIdBranch !== undefined) target.blockIdBranch = nextBr;
      else target.branch20B = nextBr;
      return {
        tampered: clone,
        mutatedField: "blockIdBranch[0]",
        description: "Flipped 1 bit in 20-byte SOLANA_MERKLE_SHREDS_NODE sibling",
      };
    }
  }

  return { tampered: clone, mutatedField: null, description: null };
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

export function parseEpochAuthorityPayload(
  epochRaw: unknown,
  statusRaw: unknown,
  errorReason: string | null = null,
): EpochAnchorInfo {
  const epochObj = asObj(epochRaw);
  const statusObj = asObj(statusRaw);

  const slot =
    asPosInt(epochObj?.latestProofSlot ?? epochObj?.slot) ??
    asPosInt(statusObj?.slot ?? statusObj?.headSlot);
  const latestProofSlot = asPosInt(epochObj?.latestProofSlot ?? epochObj?.latest_proof_slot);
  const parsedEpoch =
    asPosInt(epochObj?.epoch ?? statusObj?.epoch) ?? (slot ? Math.floor(slot / 432_000) : null);

  const scheduleHash = asStr(
    epochObj?.epochValidatorSetRoot ??
      epochObj?.leaderScheduleHash ??
      statusObj?.epochValidatorSetRoot,
  );
  const attestKey = asStr(
    epochObj?.attestationPubkey ??
      epochObj?.bloodAttestPubkey ??
      statusObj?.attestationPubkey ??
      statusObj?.bloodAttestPubkey,
  );
  const validatorCount =
    asPosInt(
      epochObj?.totalValidators ??
        epochObj?.validatorCount ??
        statusObj?.validators,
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
    errorReason: errorReason ?? "The proof of the epoch cannot be read right now.",
  };
}

/** The slot whose leader has sealed the shreds of a proof: that of its anchor, if it is about an account. */
export function sealedSlotOf(proof: BloodProofBundle): number | null {
  const slot = proof.kind === "account" ? proof.l1BlockAnchor?.slot : proof.slot;
  return asPosInt(typeof slot === "bigint" ? Number(slot) : slot);
}

/** The question to our node who leads a slot, and what it answers. */
export const slotLeaderQuestion = (slot: number): string =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getSlotLeaders", params: [slot, 1] });

export function parseSlotLeader(raw: unknown): string | null {
  const result = asObj(raw)?.result;
  const leader = Array.isArray(result) ? asStr(result[0]) : null;
  try {
    return leader && decodeBase58(leader).byteLength === 32 ? leader : null;
  } catch {
    return null;
  }
}

/** A transaction of a block that has a proof by now, out of the explorer's newest ones. */
export function pickRecentSignature(overview: unknown, latestProofSlot: number | null): string | null {
  const txs = asObj(overview)?.txs;
  if (!Array.isArray(txs) || !latestProofSlot) return null;
  for (const entry of txs) {
    const [sig, slot] = [asStr(asObj(entry)?.sig), asPosInt(asObj(entry)?.slot)];
    if (sig && slot && slot <= latestProofSlot) return sig;
  }
  return null;
}

/** What this page may call a proof that it has looked at. */
export type ProofOutcome = "verified" | "rejected" | "unpinned" | "failed";

/**
 * Only what somebody has tampered with is called rejected. An untouched proof that does not pass either lacks the leader
 * that it is held against, or it does not add up, and neither of the two is an attack.
 */
export function proofOutcome(
  result: BloodProofVerificationResult,
  tampered: boolean,
  leaderPinned: boolean,
): ProofOutcome {
  if (result.valid && result.trustLevel === "trusted_pinned") return "verified";
  if (tampered) return "rejected";
  const wrong = result.checks.filter(
    ({ ok, name }) =>
      !ok && !name.endsWith("trusted_leader_authority") && name !== "l1_block_anchor_binding",
  );
  return leaderPinned || wrong.length > 0 ? "failed" : "unpinned";
}

/**
 * Resolves strict fail-closed authority pinning options for a live `BloodProofBundle`.
 * Always pins `BLOOD_MAINNET_ATTESTATION_PUBKEY` and the validators of `/v1/proof/epoch`, or without them the one leader
 * that our node's schedule has for the slot, with `allowUntrustedSelfSigned: false`.
 */
export function buildPinningOptionsForProof(
  proof: BloodProofBundle,
  authority: EpochAnchorInfo | null,
  slotLeader: string | null = null,
): AuthorityPinningResolution {
  const leaderRaw =
    proof.kind === "account" && proof.l1BlockAnchor
      ? proof.l1BlockAnchor.leader ?? proof.l1BlockAnchor.leaderPubkey
      : proof.leader ?? proof.leaderPubkey;
  const leaderPubkeyBase58 =
    typeof leaderRaw === "string"
      ? leaderRaw
      : leaderRaw instanceof Uint8Array
        ? encodeBase58(leaderRaw)
        : null;

  const roster = authority?.validatorNodePubkeys ?? [];
  const trustedLeaders: BytesInput[] | undefined =
    roster.length > 0 ? roster : slotLeader ? [slotLeader] : undefined;
  const leaderPinSource =
    roster.length > 0
      ? `Pinned to /v1/proof/epoch validator roster (${roster.length} validators)`
      : slotLeader
        ? `Pinned to the leader schedule of slot ${sealedSlotOf(proof) ?? "?"}`
        : null;

  const attestPins: string[] = [BLOOD_MAINNET_ATTESTATION_PUBKEY];
  if (authority?.bloodAttestPubkey && !attestPins.includes(authority.bloodAttestPubkey)) {
    attestPins.push(authority.bloodAttestPubkey);
  }

  return {
    options: {
      trustedLeaders,
      trustedAttestationPubkeys: attestPins,
      allowUntrustedSelfSigned: false,
    },
    leaderPinSource,
    leaderPubkeyBase58,
    attestPinSource: "Pinned to BLOOD_MAINNET_ATTESTATION_PUBKEY",
    attestPubkeyBase58: BLOOD_MAINNET_ATTESTATION_PUBKEY,
  };
}

/**
 * Parses a live `/v1/proof/*` HTTP JSON response into a `BloodProofBundle`, returning null if the
 * response does not carry the expected kind.
 */
export function parseLiveProofBundle(
  raw: unknown,
  expectedTab: "block" | "tx" | "account",
): BloodProofBundle | null {
  const obj = asObj(raw);
  if (!obj) return null;
  const kind = asStr(obj.kind);
  if (expectedTab === "account" && kind !== "account") return null;
  if (expectedTab === "tx" && kind !== "tx" && kind !== "transaction") return null;
  if (expectedTab === "block" && kind !== "block" && kind !== "blockhash") return null;
  if (obj.slot === undefined || obj.slot === null) return null;
  if (kind !== "account" && obj.attestationPubkey !== undefined) {
    // Nothing in the seal of a block covers this key, so it belongs to what the proof says without proving it.
    const { attestationPubkey, ...proven } = obj;
    return { ...proven, unverified: { ...asObj(obj.unverified), attestationPubkey } } as unknown as BloodProofBundle;
  }
  return obj as unknown as BloodProofBundle;
}

export function buildSdkSnippet(): string {
  return `import {
  BLOOD_MAINNET_ATTESTATION_PUBKEY,
  verifyBloodProof,
} from "@bloodclient/verify";

// 1. Load active epoch leader roster from Blood RPC (fail-closed by default)
const epoch = await fetch("https://rpc.bloodclient.app/v1/proof/epoch")
  .then((r) => r.json());
const trustedLeaders = (epoch.validators ?? []).map((v: { nodePubkey: string }) => v.nodePubkey);

// 2. Verify a live Account Proof V2 with pinned official mainnet attestation key
const proof = await fetch(
  "https://rpc.bloodclient.app/v1/proof/account/EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
).then((r) => r.json());

const result = await verifyBloodProof(proof, {
  trustedLeaders,
  trustedAttestationPubkeys: [BLOOD_MAINNET_ATTESTATION_PUBKEY],
});
console.log(result.valid, result.trustLevel, result.tier, \`\${result.totalMs} ms\`);`;
}

// --- PURE_TESTABLE_END ---

/** The mint of our own coin. */
const DEFAULT_ACCOUNT_ADDR = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
/** This site's own list of the newest transactions. */
const RECENT_TXS_URL = "/api/explorer/overview";

const PROOF_TABS: readonly { key: ProofTabKind; label: string; endpoint: string }[] = [
  { key: "block", label: "Block Proof", endpoint: "/v1/proof/block/latest" },
  { key: "tx", label: "Tx Inclusion", endpoint: "/v1/proof/tx/<sig>" },
  { key: "account", label: "Account Receipt", endpoint: "/v1/proof/account/<addr>" },
  { key: "epoch", label: "Epoch Anchor", endpoint: "/v1/proof/epoch" },
];

/** The words for each outcome. Nothing is called evil that nobody has tampered with. */
const OUTCOMES: Record<ProofOutcome, { value: string; says: string; trust: string; tone: string }> = {
  verified: { value: "VERIFIED", says: "PINNED AUTHORITY VERIFIED", trust: "trusted_pinned", tone: "text-up" },
  rejected: { value: "REJECTED", says: "EVIL RPC REJECTED", trust: "untrusted_rejected", tone: "text-down" },
  unpinned: { value: "NOT PINNED", says: "LEADER NOT LOOKED UP, NOT VERIFIED", trust: "not_pinned", tone: "text-[#fbbf24]" },
  failed: { value: "NOT VERIFIED", says: "THIS PROOF DOES NOT ADD UP", trust: "not_verified", tone: "text-[#fbbf24]" },
};

interface FetchOutcome {
  ok: boolean;
  status: number | null;
  data: unknown | null;
  error: string | null;
}

async function fetchJsonWithStatus(url: string, question?: string): Promise<FetchOutcome> {
  try {
    const res = await fetch(atNode(url), {
      ...(question === undefined ? {} : { method: "POST", body: question }),
      cache: "no-store",
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) {
      return { ok: false, status: res.status, data: null, error: `HTTP ${res.status}` };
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

function formatSolFromLamports(lamports: U64Input | undefined): string {
  if (lamports === undefined) return "0";
  try {
    const v = parseU64(lamports, "lamports");
    const whole = v / 1_000_000_000n;
    const frac = (v % 1_000_000_000n).toString().padStart(9, "0").slice(0, 4);
    return `${whole.toLocaleString("en-US")}.${frac} SOL`;
  } catch {
    return String(lamports);
  }
}

export function VerifyRpcClient() {
  const [tab, setTab] = useState<ProofTabKind>("block");
  const [queryInput, setQueryInput] = useState<string>("");
  const [cleanProof, setCleanProof] = useState<BloodProofBundle | null>(null);
  const [endpointUsed, setEndpointUsed] = useState<string>("");
  const [epochInfo, setEpochInfo] = useState<EpochAnchorInfo | null>(null);
  const [slotLeader, setSlotLeader] = useState<string | null>(null);
  const [liveFetchError, setLiveFetchError] = useState<string | null>(null);
  const [attack, setAttack] = useState<TamperAttackKind>("none");
  const [looked, setLooked] = useState<{ verdict: BloodProofVerificationResult; outcome: ProofOutcome } | null>(null);
  const [mutatedMeta, setMutatedMeta] = useState<{
    field: string | null;
    description: string | null;
  }>({ field: null, description: null });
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
      setCleanProof(null);
      setSlotLeader(null);
      setLooked(null);

      const epochOutcome = await fetchJsonWithStatus(PROOF_EPOCH_URL);
      const statusOutcome = epochOutcome.ok ? null : await fetchJsonWithStatus(PROOF_STATUS_URL);

      const epochErr = !epochOutcome.ok
        ? `The proof of the epoch cannot be read right now${epochOutcome.error ? ` (${epochOutcome.error})` : ""}.`
        : null;
      const authority = parseEpochAuthorityPayload(
        epochOutcome.data,
        statusOutcome?.data,
        epochErr,
      );
      setEpochInfo(authority);

      if (targetTab === "epoch") {
        if (authority.source !== "mainnet-api") {
          setLiveFetchError(authority.errorReason);
        }
        setLoading(false);
        return;
      }

      let q = (customQuery ?? queryInput).trim();
      if (targetTab === "tx" && !q) {
        const recent = await fetchJsonWithStatus(RECENT_TXS_URL);
        q = pickRecentSignature(recent.data, authority.latestProofSlot) ?? "";
        if (!q) {
          setLiveFetchError("No recent transaction could be loaded. Enter the signature of one.");
          setLoading(false);
          return;
        }
      }
      let url =
        targetTab === "block"
          ? PROOF_BLOCK_LATEST_URL
          : targetTab === "tx"
            ? `${PROOF_API_BASE}/v1/proof/tx/${encodeURIComponent(q)}`
            : `${PROOF_API_BASE}/v1/proof/account/${encodeURIComponent(q || DEFAULT_ACCOUNT_ADDR)}`;

      let outcome = await fetchJsonWithStatus(url);
      let parsed = outcome.ok ? parseLiveProofBundle(outcome.data, targetTab) : null;

      if (!parsed && targetTab === "block" && authority.latestProofSlot) {
        const slotUrl = `${PROOF_API_BASE}/v1/proof/block/${authority.latestProofSlot}`;
        const slotOutcome = await fetchJsonWithStatus(slotUrl);
        const slotParsed = slotOutcome.ok ? parseLiveProofBundle(slotOutcome.data, "block") : null;
        if (slotParsed) {
          url = slotUrl;
          outcome = slotOutcome;
          parsed = slotParsed;
        }
      }

      setEndpointUsed(url);
      if (parsed) {
        const sealed = authority.validatorNodePubkeys.length > 0 ? null : sealedSlotOf(parsed);
        if (sealed) {
          const answer = await fetchJsonWithStatus(PROOF_API_BASE, slotLeaderQuestion(sealed));
          setSlotLeader(parseSlotLeader(answer.data));
        }
        setCleanProof(parsed);
        setLiveFetchError(null);
      } else {
        const shortPath = url.replace(PROOF_API_BASE, "");
        const reason =
          outcome.status === 404
            ? `There is no proof for this ${targetTab === "tx" ? "transaction" : targetTab} at ${shortPath}. Our node keeps those of the newest blocks.`
            : outcome.ok
              ? `${shortPath} returned an unrecognized proof response`
              : `${shortPath} returned ${outcome.error ?? "network error"}`;
        setLiveFetchError(reason);
      }
      setLoading(false);
    },
    [queryInput],
  );

  useEffect(() => {
    void loadProof(tab);
  }, [tab, loadProof]);

  const pinning = useMemo<AuthorityPinningResolution | null>(() => {
    if (!cleanProof) return null;
    return buildPinningOptionsForProof(cleanProof, epochInfo, slotLeader);
  }, [cleanProof, epochInfo, slotLeader]);

  const tamperState = useMemo(() => {
    if (!cleanProof) return null;
    return applyEvilRpcTamper(cleanProof, attack);
  }, [cleanProof, attack]);

  const activeProof = tamperState?.tampered ?? null;

  useEffect(() => {
    if (!tamperState || !pinning) return;
    let cancelled = false;
    setMutatedMeta({
      field: tamperState.mutatedField,
      description: tamperState.description,
    });
    const { tampered, mutatedField } = tamperState;
    void verifyProofBundle(tampered, pinning.options).then((res) => {
      if (!cancelled) setLooked({ verdict: res, outcome: proofOutcome(res, mutatedField !== null, pinning.leaderPinSource !== null) });
    });
    return () => {
      cancelled = true;
    };
  }, [tamperState, pinning]);

  const verdict = looked?.verdict ?? null;
  const outcome = looked?.outcome ?? null;
  const isLivePinnedVerified = outcome === "verified";
  const words = outcome ? OUTCOMES[outcome] : null;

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
    if (!cleanProof || !verdict || !words) return [];
    const passed = verdict.checks.filter((c) => c.ok).length;
    const total = verdict.checks.length;
    const tierLabel = verdict.tier;

    return [
      {
        label: "Browser Verdict",
        value: words.value,
        sub: `${passed} of ${total} checks passed`,
        tone: words.tone,
      },
      {
        label: "Client Verify Time",
        value: `${verdict.totalMs.toFixed(2)} ms`,
        sub: "SHA-256 + Ed25519",
        tone: verdict.totalMs < 15 ? "text-up" : "text-bone",
      },
      {
        label: "Trust Level & Tier",
        value:
          verdict.trustLevel === "trusted_pinned"
            ? tierLabel === "FRAUD_PROVABLE_ATTESTATION"
              ? "Tier 2 Pinned"
              : "Tier 1 Pinned"
            : outcome === "rejected"
              ? "Untrusted Rejected"
              : words.value,
        sub: words.trust,
        tone:
          verdict.trustLevel === "trusted_pinned"
            ? tierLabel === "FRAUD_PROVABLE_ATTESTATION"
              ? "text-[#fbbf24]"
              : "text-up"
            : words.tone,
      },
      {
        label: "Anchored Slot",
        value: count(Number(activeProof?.slot ?? cleanProof.slot)),
        sub: endpointUsed.replace(PROOF_API_BASE, "") || "Live Mainnet Proof",
      },
    ];
  }, [cleanProof, activeProof, verdict, outcome, words, endpointUsed]);

  const activeAnchorBlock =
    activeProof?.kind === "account" ? activeProof.l1BlockAnchor ?? null : activeProof;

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
              Every live proof is verified directly inside your browser using native WebCrypto
              Ed25519 pinned to official mainnet authorities, full{" "}
              <code className="font-mono text-[13.5px] text-bone">BLOOD_ACCOUNT_STATE_V2</code>{" "}
              reconstruction, and authenticated Solana Merkle data shreds. Mutate any user-visible
              field below to watch the exact reconstructed hash mismatch reject the forged RPC reply.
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

      {/* Proof Endpoint Selector + Custom Query */}
      <ExplorerSection
        title="Live Proof Target"
        right={
          endpointUsed && cleanProof ? (
            <span className="font-mono text-[12px] text-white/65">
              Source: {endpointUsed.replace(PROOF_API_BASE, "")}
            </span>
          ) : null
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
                    ? "Enter Base58 tx signature (default: a recent one)"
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

      {/* Clean factual error when live proof endpoint is unreachable (no synthetic fallback) */}
      {!loading && liveFetchError && (
        <section
          role="alert"
          className="rounded-[12px] border border-down/40 bg-down/[0.06] px-4 py-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldWarning size={18} weight="bold" className="shrink-0 text-down" />
              <h2 className="font-mono text-[13px] font-bold uppercase tracking-[0.04em] text-down">
                No Proof Fetched
              </h2>
            </div>
            <button
              type="button"
              onClick={() => void loadProof(tab)}
              className="inline-flex h-8 items-center rounded-[7px] border border-white/15 bg-white/[0.03] px-3 text-[12px] font-semibold text-white/85 hover:border-white/30 hover:text-white"
            >
              Retry Live Fetch
            </button>
          </div>
          <p className="mt-2 font-mono text-[12.5px] text-white/80">{liveFetchError}</p>
        </section>
      )}

      {/* Explicit Pinned Authority Bar (shown only when a live proof is loaded) */}
      {tab !== "epoch" && cleanProof && pinning && (
        <section className="rounded-[12px] border border-white/12 bg-panel px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldCheck
                size={18}
                weight="bold"
                className={`shrink-0 ${words?.tone ?? "text-white/55"}`}
              />
              <h2 className="font-mono text-[12.5px] font-bold uppercase tracking-[0.04em] text-bone">
                Pinned Authority Verification Active
              </h2>
            </div>
            <span
              className={`font-mono text-[12px] font-semibold ${words?.tone ?? "text-white/55"}`}
            >
              trustLevel: {words?.trust ?? "verifying"}
            </span>
          </div>
          <div className="mt-2.5 grid grid-cols-1 gap-3 border-t border-white/8 pt-2.5 md:grid-cols-2">
            {pinning.leaderPubkeyBase58 && (
              <div className="min-w-0">
                <p className="font-mono text-[12px] text-white/55">
                  Leader Authority · {pinning.leaderPinSource ?? "Not pinned, the leader of this slot could not be looked up"}
                </p>
                <div className="mt-1 flex items-center gap-1.5">
                  <span className="min-w-0 break-all font-mono text-[12.5px] text-bone">
                    {pinning.leaderPubkeyBase58}
                  </span>
                  <CopyHashButton value={pinning.leaderPubkeyBase58} />
                </div>
              </div>
            )}
            <div className="min-w-0">
              <p className="font-mono text-[12px] text-white/55">
                Official Attestation Authority · {pinning.attestPinSource}
              </p>
              <div className="mt-1 flex items-center gap-1.5">
                <span className="min-w-0 break-all font-mono text-[12.5px] text-bone">
                  {pinning.attestPubkeyBase58}
                </span>
                <CopyHashButton value={pinning.attestPubkeyBase58} />
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Top KPI Telemetry Strip (hidden when no live proof data exists) */}
      {kpiItems.length > 0 && <ExplorerMetricStrip items={kpiItems} />}

      {/* Epoch Anchor Mode View (only rendered when live /v1/proof/epoch succeeded) */}
      {tab === "epoch" && epochInfo && epochInfo.source === "mainnet-api" && (
        <ExplorerSection
          title="Epoch Leader Schedule & Attestation Anchor"
          right={<span className="font-mono text-[12px] text-white/60">GET /v1/proof/epoch</span>}
          bodyClassName="divide-y divide-white/8"
        >
          <div className="grid grid-cols-1 gap-px bg-white/8 sm:grid-cols-2 lg:grid-cols-4">
            <div className="bg-panel p-4">
              <p className="text-[12px] text-white/55">Epoch</p>
              <p className="mt-1 font-mono text-[18px] font-bold tabular-nums text-bone">
                {epochInfo.epoch !== null ? count(epochInfo.epoch) : "—"}
              </p>
            </div>
            <div className="bg-panel p-4">
              <p className="text-[12px] text-white/55">Active Validators</p>
              <p className="mt-1 font-mono text-[18px] font-bold tabular-nums text-bone">
                {epochInfo.validatorCount !== null ? count(epochInfo.validatorCount) : "—"}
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
                  <span className="font-mono text-[12.5px] text-white/45">—</span>
                )}
              </div>
            </div>
            <div className="bg-panel p-4">
              <p className="text-[12px] text-white/55">Official Blood Attestation Pubkey</p>
              <div className="mt-1 flex items-center gap-1.5">
                <span className="truncate font-mono text-[13px] text-bone">
                  {short(epochInfo.bloodAttestPubkey ?? BLOOD_MAINNET_ATTESTATION_PUBKEY, 8)}
                </span>
                <CopyHashButton
                  value={epochInfo.bloodAttestPubkey ?? BLOOD_MAINNET_ATTESTATION_PUBKEY}
                />
              </div>
            </div>
          </div>
        </ExplorerSection>
      )}

      {/* Real User-Visible Field Tamper Lab (only rendered when a live proof is loaded) */}
      {tab !== "epoch" && cleanProof && activeProof && (
        <ExplorerSection
          title="Real Field Tamper Lab"
          right={
            attack !== "none" ? (
              <span className="font-mono text-[12px] font-semibold text-down">
                ACTIVE TAMPER: {mutatedMeta.field ?? attack}
              </span>
            ) : (
              <span className="font-mono text-[12px] font-semibold text-up">
                UNMODIFIED LIVE PROOF
              </span>
            )
          }
          bodyClassName="p-4"
        >
          {/* Live inspected user-visible fields */}
          <div className="mb-4 grid grid-cols-1 gap-px overflow-hidden rounded-[10px] border border-white/10 bg-white/10 sm:grid-cols-2 lg:grid-cols-4">
            <div className="bg-ink p-3">
              <p className="text-[12px] text-white/55">Slot</p>
              <p
                className={`mt-1 font-mono text-[14px] font-semibold tabular-nums ${
                  attack === "change_slot" ? "text-down" : "text-bone"
                }`}
              >
                {count(Number(activeProof.slot))}
              </p>
            </div>
            {activeProof.kind === "account" ? (
              <>
                <div className="bg-ink p-3">
                  <p className="text-[12px] text-white/55">Lamports (SOL)</p>
                  <p
                    className={`mt-1 font-mono text-[14px] font-semibold tabular-nums ${
                      attack === "change_lamports" ? "text-down" : "text-bone"
                    }`}
                  >
                    {formatSolFromLamports(activeProof.lamports)}
                  </p>
                </div>
                <div className="bg-ink p-3">
                  <p className="text-[12px] text-white/55">Owner Program</p>
                  <p
                    className={`mt-1 truncate font-mono text-[12.5px] ${
                      attack === "change_owner" ? "font-semibold text-down" : "text-bone"
                    }`}
                  >
                    {typeof activeProof.owner === "string" ? short(activeProof.owner, 8) : "null"}
                  </p>
                </div>
                <div className="bg-ink p-3">
                  <p className="text-[12px] text-white/55">Account Hash (V2)</p>
                  <p className="mt-1 truncate font-mono text-[12.5px] text-bone">
                    {typeof activeProof.accountHash === "string"
                      ? short(activeProof.accountHash, 8)
                      : "—"}
                  </p>
                </div>
              </>
            ) : (
              <>
                <div className="bg-ink p-3">
                  <p className="text-[12px] text-white/55">Blockhash</p>
                  <p
                    className={`mt-1 truncate font-mono text-[12.5px] ${
                      attack === "change_blockhash" ? "font-semibold text-down" : "text-bone"
                    }`}
                  >
                    {typeof (activeProof.lastBlockhash ?? activeProof.blockhash) === "string"
                      ? short(String(activeProof.lastBlockhash ?? activeProof.blockhash), 8)
                      : "—"}
                  </p>
                </div>
                <div className="bg-ink p-3">
                  <p className="text-[12px] text-white/55">Block ID</p>
                  <p className="mt-1 truncate font-mono text-[12.5px] text-bone">
                    {typeof activeProof.blockId === "string"
                      ? short(activeProof.blockId, 8)
                      : "—"}
                  </p>
                </div>
                <div className="bg-ink p-3">
                  <p className="text-[12px] text-white/55">
                    {activeProof.kind === "tx" || activeProof.kind === "transaction"
                      ? "Tx Signature"
                      : "Leader Pubkey"}
                  </p>
                  <p
                    className={`mt-1 truncate font-mono text-[12.5px] ${
                      attack === "change_tx_signature" ? "font-semibold text-down" : "text-bone"
                    }`}
                  >
                    {activeProof.kind === "tx" || activeProof.kind === "transaction"
                      ? typeof activeProof.txSignature === "string"
                        ? short(activeProof.txSignature, 8)
                        : "—"
                      : typeof (activeProof.leader ?? activeProof.leaderPubkey) === "string"
                        ? short(String(activeProof.leader ?? activeProof.leaderPubkey), 8)
                        : "—"}
                  </p>
                </div>
              </>
            )}
          </div>

          {/* Real user-visible field tamper buttons */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            {cleanProof.kind === "account" && (
              <>
                <button
                  type="button"
                  onClick={() => setAttack("change_lamports")}
                  className={`flex flex-col items-start rounded-[10px] border p-3.5 text-left transition-colors ${
                    attack === "change_lamports"
                      ? "border-blood bg-blood/20 text-bone"
                      : "border-white/12 bg-white/[0.02] text-white/85 hover:border-blood/60 hover:bg-blood/10"
                  }`}
                >
                  <span className="font-mono text-[12px] font-semibold uppercase tracking-[0.06em] text-accent">
                    Tamper 01
                  </span>
                  <span className="mt-1 text-[14px] font-semibold text-bone">
                    Change lamports (+10,000 SOL)
                  </span>
                  <span className="mt-1 text-[12px] text-white/55">
                    Inflate account balance to trigger account_commitment_v2 mismatch
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setAttack("change_owner")}
                  className={`flex flex-col items-start rounded-[10px] border p-3.5 text-left transition-colors ${
                    attack === "change_owner"
                      ? "border-blood bg-blood/20 text-bone"
                      : "border-white/12 bg-white/[0.02] text-white/85 hover:border-blood/60 hover:bg-blood/10"
                  }`}
                >
                  <span className="font-mono text-[12px] font-semibold uppercase tracking-[0.06em] text-accent">
                    Tamper 02
                  </span>
                  <span className="mt-1 text-[14px] font-semibold text-bone">Change owner</span>
                  <span className="mt-1 text-[12px] text-white/55">
                    Swap owning program pubkey to trigger receipt_payload_v2 mismatch
                  </span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => setAttack("change_slot")}
              className={`flex flex-col items-start rounded-[10px] border p-3.5 text-left transition-colors ${
                attack === "change_slot"
                  ? "border-blood bg-blood/20 text-bone"
                  : "border-white/12 bg-white/[0.02] text-white/85 hover:border-blood/60 hover:bg-blood/10"
              }`}
            >
              <span className="font-mono text-[12px] font-semibold uppercase tracking-[0.06em] text-accent">
                Tamper Slot
              </span>
              <span className="mt-1 text-[14px] font-semibold text-bone">Change slot</span>
              <span className="mt-1 text-[12px] text-white/55">
                Increment slot to trigger shred_header_slot or receipt_payload_v2 mismatch
              </span>
            </button>

            {(cleanProof.kind === "tx" || cleanProof.kind === "transaction") && (
              <button
                type="button"
                onClick={() => setAttack("change_tx_signature")}
                className={`flex flex-col items-start rounded-[10px] border p-3.5 text-left transition-colors ${
                  attack === "change_tx_signature"
                    ? "border-blood bg-blood/20 text-bone"
                    : "border-white/12 bg-white/[0.02] text-white/85 hover:border-blood/60 hover:bg-blood/10"
                }`}
              >
                <span className="font-mono text-[12px] font-semibold uppercase tracking-[0.06em] text-accent">
                  Tamper Tx
                </span>
                <span className="mt-1 text-[14px] font-semibold text-bone">
                  Change tx signature
                </span>
                <span className="mt-1 text-[12px] text-white/55">
                  Mutate claimed signature to trigger tx_signature_in_shred mismatch
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setAttack("change_blockhash")}
              className={`flex flex-col items-start rounded-[10px] border p-3.5 text-left transition-colors ${
                attack === "change_blockhash"
                  ? "border-blood bg-blood/20 text-bone"
                  : "border-white/12 bg-white/[0.02] text-white/85 hover:border-blood/60 hover:bg-blood/10"
              }`}
            >
              <span className="font-mono text-[12px] font-semibold uppercase tracking-[0.06em] text-accent">
                Tamper Blockhash
              </span>
              <span className="mt-1 text-[14px] font-semibold text-bone">Change blockhash</span>
              <span className="mt-1 text-[12px] text-white/55">
                Mutate lastBlockhash to break authenticated tick shred commitment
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
                Tamper Seal
              </span>
              <span className="mt-1 text-[14px] font-semibold text-bone">
                Forge Leader Ed25519 Seal
              </span>
              <span className="mt-1 text-[12px] text-white/55">
                Flip 1 bit in 64-byte validator FEC signature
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
                Tamper Merkle
              </span>
              <span className="mt-1 text-[14px] font-semibold text-bone">
                Corrupt block_id Merkle Branch
              </span>
              <span className="mt-1 text-[12px] text-white/55">
                Flip 1 bit in 20-byte SOLANA_MERKLE_SHREDS_NODE sibling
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
                Boundary Spec
              </span>
              <span className="mt-1 text-[14px] font-semibold text-bone">
                Inspect SIMD-0215 AccountsLtHash Boundary
              </span>
              <span className="mt-1 text-[12px] text-white/55">
                Why L1 accounts use Tier-2 V2 receipts vs Light Poseidon proofs
              </span>
            </button>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-white/8 pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setAttack("none")}
                disabled={attack === "none"}
                className="inline-flex h-8 items-center rounded-[7px] border border-white/15 bg-white/[0.03] px-3 text-[12.5px] font-semibold text-white/80 transition-colors hover:border-white/30 hover:text-white disabled:opacity-40"
              >
                Restore Clean Proof
              </button>
              {mutatedMeta.description && (
                <span className="font-mono text-[12px] text-down">{mutatedMeta.description}</span>
              )}
            </div>
            {verdict && words && (
              <div className="flex items-center gap-2 font-mono text-[12.5px]">
                {isLivePinnedVerified ? (
                  <ShieldCheck size={16} weight="bold" className={words.tone} />
                ) : (
                  <ShieldWarning size={16} weight="bold" className={words.tone} />
                )}
                <span className={`font-semibold ${words.tone}`}>{words.says}</span>
                <span className="tabular-nums text-white/50">· {verdict.totalMs.toFixed(2)} ms</span>
              </div>
            )}
          </div>
        </ExplorerSection>
      )}

      {/* Reconstructed Hash Mismatch Pipeline & Merkle Branch Trace */}
      {tab !== "epoch" && activeProof && verdict && (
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
            {verdict.checks.map((chk, idx) => (
              <div key={`${chk.name}-${idx}`} className="px-4 py-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-baseline gap-2.5">
                    <span className="font-mono text-[12px] tabular-nums text-white/40">
                      {String(idx + 1).padStart(2, "0")}
                    </span>
                    <span className="font-mono text-[13.5px] font-semibold text-bone">
                      {chk.name}
                    </span>
                  </div>
                  <div className="flex items-center gap-3 font-mono text-[12px] tabular-nums">
                    <span className="text-white/50">{chk.elapsedMs.toFixed(2)} ms</span>
                    <span className={chk.ok ? "font-bold text-up" : "font-bold text-down"}>
                      {chk.ok ? "PASS" : outcome === "rejected" ? "REJECTED" : "FAILED"}
                    </span>
                  </div>
                </div>
                <p className="mt-1.5 pl-6 text-[12.5px] leading-relaxed text-white/65">
                  {chk.detail}
                </p>
                {!chk.ok && (chk.computed || chk.expected) && (
                  <div className="mt-2 ml-6 space-y-1 rounded-[8px] border border-down/30 bg-down/[0.06] px-3 py-2 font-mono text-[12px]">
                    {chk.computed && (
                      <p className="break-all text-down">reconstructed: {chk.computed}</p>
                    )}
                    {chk.expected && (
                      <p className="break-all text-white/75">claimed: {chk.expected}</p>
                    )}
                  </div>
                )}
              </div>
            ))}
          </ExplorerSection>

          {/* Right Column: Solana block_id 20B Merkle Path Walk */}
          {activeAnchorBlock && (
            <ExplorerSection
              title="Solana block_id 20B Merkle Walk"
              right={
                <span className="font-mono text-[12px] text-white/55">
                  FEC #{activeAnchorBlock.fecIndex ?? 0}
                </span>
              }
              className="lg:col-span-5"
              bodyClassName="divide-y divide-white/8"
            >
              {typeof (activeAnchorBlock.leader ?? activeAnchorBlock.leaderPubkey) === "string" && (
                <div className="px-4 py-3">
                  <p className="text-[12px] text-white/55">Leader Authority Pubkey (Ed25519)</p>
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <span className="min-w-0 break-all font-mono text-[12.5px] text-bone">
                      {String(activeAnchorBlock.leader ?? activeAnchorBlock.leaderPubkey)}
                    </span>
                    <CopyHashButton
                      value={String(activeAnchorBlock.leader ?? activeAnchorBlock.leaderPubkey)}
                    />
                  </div>
                </div>
              )}
              {typeof activeAnchorBlock.fecRoot === "string" && (
                <div className="px-4 py-3">
                  <p className="text-[12px] text-white/55">Signed FEC Root (32B leaf)</p>
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <span className="min-w-0 break-all font-mono text-[12.5px] text-bone">
                      {activeAnchorBlock.fecRoot}
                    </span>
                    <CopyHashButton value={activeAnchorBlock.fecRoot} />
                  </div>
                </div>
              )}

              {verdict.branchTrace.map((st) => (
                <div key={st.step} className="px-4 py-2.5">
                  <div className="flex items-center justify-between font-mono text-[12px]">
                    <span className="text-white/55">
                      Level {st.step} · node is {st.side} child
                    </span>
                    <span className="text-white/45">20B sibling</span>
                  </div>
                  <p className="mt-1 break-all font-mono text-[12px] text-white/75">
                    sib: {st.sibling20BHex}
                  </p>
                  <p className="break-all font-mono text-[12px] text-accent">
                    out: {st.parentHashHex.slice(0, 40)}…
                  </p>
                </div>
              ))}

              {verdict.expectedBlockIdBase58 && (
                <div className="bg-ink/60 px-4 py-3">
                  <div className="flex items-center justify-between">
                    <p className="text-[12px] text-white/55">Computed vs Expected block_id</p>
                    <span
                      className={`font-mono text-[12px] font-bold ${
                        verdict.computedBlockIdBase58 === verdict.expectedBlockIdBase58
                          ? "text-up"
                          : "text-down"
                      }`}
                    >
                      {verdict.computedBlockIdBase58 === verdict.expectedBlockIdBase58
                        ? "EXACT MATCH"
                        : "DIVERGED"}
                    </span>
                  </div>
                  <p className="mt-1 break-all font-mono text-[12px] text-bone">
                    got: {verdict.computedBlockIdBase58}
                  </p>
                  <p className="break-all font-mono text-[12px] text-white/55">
                    exp: {verdict.expectedBlockIdBase58}
                  </p>
                </div>
              )}
            </ExplorerSection>
          )}
        </div>
      )}

      {/* Cryptographic Boundary Table (Tier 1 vs Tier 2 + SIMD-0215 AccountsLtHash) */}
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
                    Pinned Leader Ed25519 FEC seal + authenticated raw shred + 20B block_id branch
                  </td>
                  <td className="px-4 py-3 font-mono tabular-nums text-white/75">~1.5 KB</td>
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
                    Pinned Blood Ed25519 V2 receipt (BLOOD_ACCOUNT_STATE_V2 + BLOOD_PROOF_RECEIPT_V2)
                  </td>
                  <td className="px-4 py-3 font-mono tabular-nums text-white/75">241 B + 64 B sig</td>
                  <td className="px-4 py-3 text-[#fbbf24]">
                    Non-repudiable fraud proof (pinned {short(BLOOD_MAINNET_ATTESTATION_PUBKEY, 6)})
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
            V2 receipt pinned to{" "}
            <code className="font-mono text-[12px] text-bone">
              {BLOOD_MAINNET_ATTESTATION_PUBKEY}
            </code>
            , while Light Protocol compressed accounts on{" "}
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
