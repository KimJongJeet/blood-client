import { PublicKey, VersionedTransaction } from "@solana/web3.js";
import type { CoinAbout } from "./about-read.ts";
import { base58, decodeBase58 } from "./base58.ts";
import {
  type ExplorerAddressData,
  type ExplorerBlockDetailData,
  type ExplorerOverviewData,
  type ExplorerTxDetailData,
  parseSvmAddress,
  parseSvmBlock,
  parseSvmOverview,
  parseSvmTx,
} from "./explorer-read.ts";
import { plain, short } from "./format.ts";
import {
  getJitoTipAccounts,
  isValidJitoBundleId,
  type JitoEncoding,
  type JitoRpcResult,
  type JitoSendBundleResult,
  type JitoSendTxResult,
} from "./jito.ts";
import type { Sent } from "./journey.ts";
import { maskProofShort, ORIGIN, terminalMeta } from "./trade-origin.ts";

// Pure Blood RPC helpers, JSON-RPC 2.0 validators, binary transaction/account decoders,
// priority fee oracle normalizer, hybrid LRU account-state cache, Metaplex/Helius DAS formatters,
// and dependency-injected dispatcher. Kept free of `server-only` so Node tests import it directly.

export const RPC_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const RPC_SIGNATURE_RE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
export const RPC_BLOCKHASH_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export const MAX_BATCH_SIZE = 10;
export const MAX_TX_BYTES = 1_232;
export const MAX_RPC_BODY_BYTES = 262_144;
export const HYBRID_CACHE_MAX = 2_000;
export const HYBRID_CACHE_TTL_MS = 10_000;
export const MAX_TRACKED_BUNDLES = 1_000;
export const MAX_BUNDLE_TXS = 5;
export const MAX_BUNDLE_STATUS_IDS = 5;

export const BLOOD_SOLANA_CORE_VERSION = "blood-client-0.0.23";
export const BLOOD_DIRECT_RPC_ENDPOINT =
  (typeof process !== "undefined" && process.env.NEXT_PUBLIC_RPC_URL?.trim()) ||
  "https://rpc.bloodclient.app";
export const BLOOD_WS_ENDPOINT =
  (typeof process !== "undefined" && process.env.NEXT_PUBLIC_WS_URL?.trim()) ||
  "wss://rpc.bloodclient.app/ws";
export const BLOOD_WS_SUBSCRIPTIONS: readonly string[] = [
  "slotSubscribe",
  "blockSubscribe",
  "signatureSubscribe",
  "accountSubscribe",
  "logsSubscribe",
  "programSubscribe",
];
export const BLOOD_SSE_ENDPOINT = "/api/stream";

export const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const SYSTEM_PROGRAM_ID = "11111111111111111111111111111111";
const ATA_PROGRAM_KEY = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SPL_TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280;
const SPL_TOKEN_ACCOUNT_SPACE = 165;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export const RPC_ERR = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  SERVER_ERROR: -32000,
  SEND_ERROR: -32002,
  NOT_CONFIGURED: -32004,
  RATE_LIMITED: -32005,
} as const;

export const BLOOD_RPC_METHODS = [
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
] as const;

export type BloodRpcMethod = (typeof BLOOD_RPC_METHODS)[number];

export type BloodSource =
  | "blood-node"
  | "blood-svm"
  | "blood-state"
  | "blood-quic"
  | "blood-jito"
  | "blood-hybrid-cache"
  | "rpc-fallback"
  | "mixed";

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export type ParsedRpcItem =
  | { ok: true; request: JsonRpcRequest }
  | { ok: false; response: JsonRpcErrorResponse };

export type ParsedRpcEnvelope =
  | { ok: true; batch: boolean; items: ParsedRpcItem[] }
  | { ok: false; response: JsonRpcErrorResponse };

export interface NodeLiveInfo {
  slot: number;
  blockHeight: number;
  passed: number;
  missed: number;
  nodes: number;
}

export interface NodeBlockhashInfo {
  slot: number;
  blockhash: string;
  left: number;
  lastValidBlockHeight: number;
}

export interface NodeBlockhashValidInfo {
  valid: boolean;
  slot: number | null;
  left: number | null;
}

export interface SvmFeeSlot {
  slot: number;
  at: number | null;
  txs: number;
  paid: number;
  min: number;
  p50: number;
  p75: number;
  p90: number;
  p99: number;
  max: number;
}

export interface SvmFeeTiersRaw {
  min: number;
  economy: number;
  standard: number;
  fast: number;
  turbo: number;
  ultra: number;
  max: number;
}

export interface NormalizedSvmFees {
  at: number | null;
  slot: number;
  account: string | null;
  window: number;
  samples: number;
  tiers: SvmFeeTiersRaw;
  recent: SvmFeeSlot[];
}

export interface FeeTierQuote {
  microLamportsPerCu: number;
  solPer200kCu: number;
}

export interface FeesOracleResponse {
  at: number | null;
  slot: number;
  account: string | null;
  window: number;
  samples: number;
  source: "blood-svm" | "rpc-fallback";
  tiers: {
    min: FeeTierQuote;
    economy: FeeTierQuote;
    standard: FeeTierQuote;
    fast: FeeTierQuote;
    turbo: FeeTierQuote;
    ultra: FeeTierQuote;
    max: FeeTierQuote;
  };
  recent: SvmFeeSlot[];
}

export interface PriorityFeeEstimateResult {
  priorityFeeEstimate: number;
  priorityFeeLevels: {
    min: number;
    low: number;
    medium: number;
    high: number;
    veryHigh: number;
    unsafeMax: number;
  };
  slot: number;
  samples: number;
  source: "blood-svm" | "rpc-fallback";
}

export interface RpcAccountValue {
  data: [string, "base64"];
  executable: boolean;
  lamports: number;
  owner: string;
  rentEpoch: number;
  space: number;
}

export interface SvmAccountRecord {
  lamports: number;
  owner: string;
  executable: boolean;
  space: number;
  dataBase64: string;
}

export interface SvmAccountResponse {
  slot: number;
  known: boolean;
  sure: boolean;
  stale: boolean;
  /** The state server only: the value, or that there is none, is exactly right at `slot`. */
  exact?: boolean;
  /** The state server only: out of a snapshot that is not loaded to its end, so a newer value may still come. */
  partial?: boolean;
  changedSlot: number | null;
  account: SvmAccountRecord | null;
}

export interface SvmBalanceResponse {
  slot: number;
  known: boolean;
  sure: boolean;
  stale: boolean;
  lamports: number;
  changedSlot: number | null;
  trackedTokens: number;
}

export interface SvmTokenHolding {
  mint: string;
  symbol: string;
  name: string;
  amountRaw: string;
  decimals: number;
  uiAmount: number;
  priceUsd: number | null;
  valueUsd: number | null;
  tokenProgram: string;
  pubkey: string | null;
}

export interface SvmTokensResponse {
  slot: number;
  owner: string;
  tokens: SvmTokenHolding[];
}

export interface SvmAssetResponse {
  slot: number;
  found: boolean;
  id: string;
  name: string;
  symbol: string;
  uri: string;
  decimals: number;
  supply: number | null;
  priceUsd: number | null;
  marketCapUsd: number | null;
  holders: number | null;
  creator: string | null;
  tokenProgram: string;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  curve: string | number | null;
  pool: string | null;
  bonded: boolean;
  whole: boolean;
  extensions: string[];
}

export interface SvmEpochResponse {
  slot: number;
  blockHeight: number;
  epoch: number;
  slotIndex: number;
  slotsInEpoch: number;
  transactionCount: number | null;
  anchored: boolean;
}

export interface SvmSimulateReturnData {
  programId: string;
  data: [string, "base64"];
}

export interface SvmSimulateResponse {
  slot: number;
  sure: boolean;
  err: unknown;
  logs: string[];
  unitsConsumed: number;
  loadedAccountsDataSize: number;
  returnData: SvmSimulateReturnData | null;
  innerInstructions: unknown[];
  missing: string[];
  stale: string[];
}

export interface SvmSimulateBundleTxResult {
  err: unknown;
  logs: string[];
  unitsConsumed: number;
  loadedAccountsDataSize: number;
  returnData: SvmSimulateReturnData | null;
  innerInstructions: unknown[];
}

export interface SvmSimulateBundleResponse {
  slot: number;
  sure: boolean;
  totalUnitsConsumed: number;
  failedIndex: number | null;
  results: SvmSimulateBundleTxResult[];
  missing: string[];
  stale: string[];
}

export interface SvmStatusBatchItem {
  found: true;
  slot: number;
  ok: boolean;
  err?: unknown;
}

export interface StateTokenEntry {
  pubkey: string;
  mint: string;
  owner: string;
  amount: string;
  program: string;
  slot: number;
  lamports: number;
  dataBase64: string;
  decimals: number | null;
}

export interface StateTokensResponse {
  slot: number;
  complete: boolean;
  tokens: StateTokenEntry[];
}

export interface StateStatusBatchItem {
  signature: string;
  found: true;
  slot: number;
  err: unknown;
  confirmationStatus: "processed" | "confirmed" | "finalized";
}

export interface StateSignatureEntry {
  signature: string;
  slot: number;
  err: unknown;
  memo: string | null;
  blockTime: number | null;
  confirmationStatus: "processed" | "confirmed" | "finalized";
}

export interface StateSignaturesResponse {
  slot: number;
  complete: boolean;
  indexedSince: number | null;
  signatures: StateSignatureEntry[];
}

export interface StateTxResponse {
  found: true;
  slot: number;
  blockTime: number | null;
  fee: number;
  err: unknown;
  rawBase64: string;
  signers: string[];
  programs: string[];
}

export interface StateBlockResponse {
  found: true;
  slot: number;
  blockhash: string;
  parentSlot: number;
  blockTime: number | null;
  txCount: number;
  signatures: string[];
}

export interface SeedAccountItem {
  address: string;
  account: RpcAccountValue | null;
}

export interface DecodedSplMint {
  mintAuthority: string | null;
  supply: bigint;
  decimals: number;
  isInitialized: boolean;
  freezeAuthority: string | null;
  tokenProgram: string;
}

export interface DecodedSignedTransaction {
  wireBytes: Uint8Array<ArrayBuffer>;
  base64: string;
  signature: string;
  encoding: "base64" | "base58";
  bloodOnly: boolean;
  jito?: boolean;
  bundleOnly?: boolean;
  skipPreflight?: boolean;
  preflightCommitment?: string;
  maxRetries?: number;
  minContextSlot?: number;
}

export interface DasAsset {
  interface: "FungibleToken";
  id: string;
  content: {
    $schema: string;
    json_uri: string;
    files: { uri: string; cdn_uri: string; mime: string }[];
    metadata: {
      name: string;
      symbol: string;
      description: string;
      token_standard: "Fungible";
    };
    links: {
      image?: string;
      external_url?: string;
    };
  };
  authorities: { address: string; scopes: string[] }[];
  compression: {
    eligible: boolean;
    compressed: boolean;
    data_hash: string;
    creator_hash: string;
    asset_hash: string;
    tree: string;
    seq: number;
    leaf_id: number;
  };
  grouping: unknown[];
  royalty: {
    royalty_model: "creators";
    target: null;
    percent: number;
    basis_points: number;
    primary_sale_happened: boolean;
    locked: boolean;
  };
  creators: { address: string; share: number; verified: boolean }[];
  ownership: {
    frozen: boolean;
    delegated: boolean;
    delegate: null;
    ownership_model: "token";
    owner: string;
  };
  supply: null;
  mutable: boolean;
  burnt: boolean;
  token_info: {
    symbol: string;
    balance?: number;
    supply?: number;
    decimals: number;
    token_program: string;
    associated_token_address?: string;
    mint_authority?: string;
    freeze_authority?: string;
    price_info?: {
      price_per_token: number;
      total_price?: number;
      currency: "USDC";
    };
  };
  blood_forensics?: {
    market_cap_usd: number | null;
    holders: number | null;
    creator: string | null;
    curve: string | number | null;
    pool: string | null;
    bonded: boolean;
    whole: boolean;
    mint_authority: string | null;
    freeze_authority: string | null;
    extensions: string[];
  };
}

export interface DispatchOutcome {
  response: JsonRpcResponse;
  source: BloodSource;
  rpcCalls: number;
}

export interface BatchDispatchOutcome {
  batch: boolean;
  body: JsonRpcResponse | JsonRpcResponse[];
  source: BloodSource;
  rpcCalls: number;
}

type Raw = Record<string, unknown>;

export const BLOOD_RPC_CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Expose-Headers": "X-Blood-Source, X-Blood-Rpc-Calls, X-Blood-Latency-Ms",
};

export function isPlainObject(value: unknown): value is Raw {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidAddress(value: unknown): value is string {
  return typeof value === "string" && RPC_ADDRESS_RE.test(value);
}

export function isValidSignature(value: unknown): value is string {
  return typeof value === "string" && RPC_SIGNATURE_RE.test(value);
}

export function isValidBlockhash(value: unknown): value is string {
  return typeof value === "string" && RPC_BLOCKHASH_RE.test(value);
}

function asNonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const n = Math.floor(value);
  return Number.isSafeInteger(n) ? n : null;
}

function asPosInt(value: unknown): number | null {
  const n = asNonNegInt(value);
  return n !== null && n > 0 ? n : null;
}

function asFiniteNonNeg(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function toUnixMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value > 1e12 ? Math.round(value) : Math.round(value * 1000);
}

export function sanitizeErrorMessage(message: unknown, fallback = "RPC request failed"): string {
  if (typeof message !== "string") return fallback;
  const cleaned = message
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted-url]")
    .replace(/(api[-_]?key|send[-_]?key|x-jito-auth|uuid|token)\s*[:=]\s*[^\s&"'<>]+/gi, "$1=[redacted]")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .trim()
    .slice(0, 240);
  return cleaned || fallback;
}

export function makeRpcResult(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return { jsonrpc: "2.0", id, result };
}

export function makeRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  const error: JsonRpcErrorObject =
    data !== undefined ? { code, message, data } : { code, message };
  return { jsonrpc: "2.0", id, error };
}

export function extractValidRpcId(raw: unknown): { ok: true; id: JsonRpcId } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, id: null };
  if (typeof raw === "string") return { ok: true, id: raw };
  if (typeof raw === "number" && Number.isFinite(raw)) return { ok: true, id: raw };
  return { ok: false };
}

export function validateRpcItem(raw: unknown): ParsedRpcItem {
  if (!isPlainObject(raw)) {
    return { ok: false, response: makeRpcError(null, RPC_ERR.INVALID_REQUEST, "Invalid Request") };
  }

  const parsedId = extractValidRpcId(raw.id);
  if (!parsedId.ok) {
    return {
      ok: false,
      response: makeRpcError(null, RPC_ERR.INVALID_REQUEST, "Invalid JSON-RPC id"),
    };
  }
  const id = parsedId.id;

  if (raw.jsonrpc !== "2.0") {
    return {
      ok: false,
      response: makeRpcError(id, RPC_ERR.INVALID_REQUEST, 'jsonrpc must be "2.0"'),
    };
  }

  if (typeof raw.method !== "string" || raw.method.length === 0 || raw.method.length > 64) {
    return {
      ok: false,
      response: makeRpcError(id, RPC_ERR.INVALID_REQUEST, "method must be a non-empty string"),
    };
  }

  if (raw.params !== undefined && !Array.isArray(raw.params) && !isPlainObject(raw.params)) {
    return {
      ok: false,
      response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "params must be an array or object"),
    };
  }

  return {
    ok: true,
    request: {
      jsonrpc: "2.0",
      id,
      method: raw.method,
      ...(raw.params !== undefined ? { params: raw.params } : {}),
    },
  };
}

export function parseRpcEnvelope(raw: unknown): ParsedRpcEnvelope {
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      return {
        ok: false,
        response: makeRpcError(null, RPC_ERR.INVALID_REQUEST, "Empty JSON-RPC batch"),
      };
    }
    if (raw.length > MAX_BATCH_SIZE) {
      return {
        ok: false,
        response: makeRpcError(
          null,
          RPC_ERR.INVALID_REQUEST,
          `Batch size exceeds limit of ${MAX_BATCH_SIZE} requests`,
        ),
      };
    }
    return {
      ok: true,
      batch: true,
      items: raw.map(validateRpcItem),
    };
  }

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      response: makeRpcError(null, RPC_ERR.INVALID_REQUEST, "Invalid Request"),
    };
  }

  return {
    ok: true,
    batch: false,
    items: [validateRpcItem(raw)],
  };
}

export function envelopeContainsMethod(envelope: ParsedRpcEnvelope, method: string): boolean {
  if (!envelope.ok) return false;
  return envelope.items.some((item) => item.ok && item.request.method === method);
}

export function mergeBloodSources(sources: readonly BloodSource[]): BloodSource {
  if (sources.length === 0) return "blood-node";
  const first = sources[0];
  for (let i = 1; i < sources.length; i++) {
    if (sources[i] !== first) return "mixed";
  }
  return first;
}

export function buildRpcCapabilitySummary() {
  return {
    name: "Blood RPC",
    protocol: "JSON-RPC 2.0",
    version: BLOOD_SOLANA_CORE_VERSION,
    endpoint: "/api/rpc",
    directEndpoint: BLOOD_DIRECT_RPC_ENDPOINT,
    feesEndpoint: "/api/fees",
    wsEndpoint: BLOOD_WS_ENDPOINT,
    wsSubscriptions: BLOOD_WS_SUBSCRIPTIONS,
    sseEndpoint: BLOOD_SSE_ENDPOINT,
    maxBatchSize: MAX_BATCH_SIZE,
    methods: [...BLOOD_RPC_METHODS],
  };
}

// ---------------------------------------------------------------------------
// Blood Node & Blood SVM Pure Decoders
// ---------------------------------------------------------------------------

export function parseNodeLiveInfo(raw: unknown): NodeLiveInfo | null {
  if (!isPlainObject(raw)) return null;
  const slot = asPosInt(raw.slot);
  if (slot === null) return null;
  const blockHeight = asPosInt(raw.blockHeight ?? raw.block_height) ?? slot;
  return {
    slot,
    blockHeight,
    passed: asNonNegInt(raw.passed) ?? 0,
    missed: asNonNegInt(raw.missed) ?? 0,
    nodes: asNonNegInt(raw.nodes) ?? 0,
  };
}

export function parseNodeBlockhash(raw: unknown): NodeBlockhashInfo | null {
  if (!isPlainObject(raw)) return null;
  if (!isValidBlockhash(raw.blockhash)) return null;
  const slot = asPosInt(raw.slot);
  if (slot === null) return null;
  const left = asNonNegInt(raw.left) ?? 150;
  const validUntil = asPosInt(raw.valid_until_slot ?? raw.validUntilSlot ?? raw.lastValidBlockHeight);
  return {
    slot,
    blockhash: raw.blockhash,
    left,
    lastValidBlockHeight: validUntil ?? slot + left,
  };
}

export function parseNodeBlockhashValid(raw: unknown): NodeBlockhashValidInfo | null {
  if (!isPlainObject(raw) || typeof raw.valid !== "boolean") return null;
  return {
    valid: raw.valid,
    slot: asPosInt(raw.slot),
    left: asNonNegInt(raw.left),
  };
}

export function microLamportsToSolFor200kCu(microLamportsPerCu: number): number {
  if (!Number.isFinite(microLamportsPerCu) || microLamportsPerCu <= 0) return 0;
  // microLamports/CU * 200,000 CU / 1e6 microLamports/lamport / 1e9 lamports/SOL
  // = microLamportsPerCu * 200 / 1e12
  return Math.round(microLamportsPerCu * 200) / 1e12;
}

export function makeFeeTierQuote(microLamportsPerCu: number): FeeTierQuote {
  const safe = Math.max(0, Math.floor(Number.isFinite(microLamportsPerCu) ? microLamportsPerCu : 0));
  return {
    microLamportsPerCu: safe,
    solPer200kCu: microLamportsToSolFor200kCu(safe),
  };
}

function percentileSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

export function parseSvmFees(raw: unknown): NormalizedSvmFees | null {
  if (!isPlainObject(raw)) return null;
  const recentRaw = Array.isArray(raw.recent) ? raw.recent : [];
  const recent: SvmFeeSlot[] = [];

  for (const item of recentRaw) {
    if (!isPlainObject(item)) continue;
    const slot = asPosInt(item.slot);
    if (slot === null) continue;
    const p50 = asNonNegInt(item.p50 ?? item.prioritizationFee) ?? 0;
    const min = asNonNegInt(item.min) ?? p50;
    const p75 = asNonNegInt(item.p75) ?? p50;
    const p90 = asNonNegInt(item.p90) ?? p75;
    const p99 = asNonNegInt(item.p99) ?? p90;
    const max = asNonNegInt(item.max) ?? p99;
    recent.push({
      slot,
      at: toUnixMs(item.at),
      txs: asNonNegInt(item.txs) ?? 0,
      paid: asNonNegInt(item.paid) ?? 0,
      min,
      p50,
      p75,
      p90,
      p99,
      max,
    });
  }

  const slot = asPosInt(raw.slot) ?? recent[recent.length - 1]?.slot ?? recent[0]?.slot ?? 0;
  const rawTiers = isPlainObject(raw.tiers) ? raw.tiers : null;
  if (!rawTiers && recent.length === 0 && slot === 0) return null;

  const p50s = recent.map((r) => r.p50).sort((a, b) => a - b);
  const fallbackStandard = percentileSorted(p50s, 0.5);

  const min = asNonNegInt(rawTiers?.min) ?? percentileSorted(p50s, 0);
  const economy = asNonNegInt(rawTiers?.economy) ?? percentileSorted(p50s, 0.25);
  const standard = asNonNegInt(rawTiers?.standard) ?? fallbackStandard;
  const fast = asNonNegInt(rawTiers?.fast) ?? percentileSorted(p50s, 0.75);
  const turbo = asNonNegInt(rawTiers?.turbo) ?? percentileSorted(p50s, 0.9);
  const ultra = asNonNegInt(rawTiers?.ultra) ?? percentileSorted(p50s, 0.99);
  const max = asNonNegInt(rawTiers?.max) ?? percentileSorted(p50s, 1);

  return {
    at: toUnixMs(raw.at),
    slot,
    account: isValidAddress(raw.account) ? raw.account : null,
    window: asNonNegInt(raw.window) ?? recent.length,
    samples: asNonNegInt(raw.samples) ?? recent.reduce((acc, r) => acc + r.paid, 0),
    tiers: { min, economy, standard, fast, turbo, ultra, max },
    recent,
  };
}

export function normalizeRpcPriorityFees(
  rows: unknown,
  fallbackSlot = 0,
  account: string | null = null,
): NormalizedSvmFees {
  const recent: SvmFeeSlot[] = [];
  if (Array.isArray(rows)) {
    for (const item of rows) {
      if (!isPlainObject(item)) continue;
      const slot = asPosInt(item.slot);
      const fee = asNonNegInt(item.prioritizationFee);
      if (slot === null || fee === null) continue;
      recent.push({
        slot,
        at: null,
        txs: 0,
        paid: fee > 0 ? 1 : 0,
        min: fee,
        p50: fee,
        p75: fee,
        p90: fee,
        p99: fee,
        max: fee,
      });
    }
  }
  recent.sort((a, b) => a.slot - b.slot);
  const fees = recent.map((r) => r.p50).sort((a, b) => a - b);
  const nonZero = fees.filter((f) => f > 0);
  const pool = nonZero.length > 0 ? nonZero : fees;
  const maxSlot = recent.length > 0 ? recent[recent.length - 1].slot : fallbackSlot;

  return {
    at: Date.now(),
    slot: maxSlot,
    account,
    window: recent.length,
    samples: nonZero.length,
    tiers: {
      min: percentileSorted(fees, 0),
      economy: percentileSorted(pool, 0.25),
      standard: percentileSorted(pool, 0.5),
      fast: percentileSorted(pool, 0.75),
      turbo: percentileSorted(pool, 0.9),
      ultra: percentileSorted(pool, 0.95),
      max: percentileSorted(pool, 1),
    },
    recent,
  };
}

export function toRecentPrioritizationFees(
  fees: NormalizedSvmFees,
): { slot: number; prioritizationFee: number }[] {
  return fees.recent.map((row) => ({
    slot: row.slot,
    prioritizationFee: row.p50,
  }));
}

export function toPriorityFeeEstimate(
  fees: NormalizedSvmFees,
  priorityLevel?: string,
  source: "blood-svm" | "rpc-fallback" = "blood-svm",
): PriorityFeeEstimateResult {
  const levels = {
    min: fees.tiers.min,
    low: fees.tiers.economy,
    medium: fees.tiers.standard,
    high: fees.tiers.fast,
    veryHigh: fees.tiers.turbo,
    unsafeMax: Math.max(fees.tiers.ultra, fees.tiers.max),
  };

  const normalizedLevel = typeof priorityLevel === "string" ? priorityLevel.trim().toLowerCase() : "medium";
  let estimate = levels.medium;
  switch (normalizedLevel) {
    case "min":
      estimate = levels.min;
      break;
    case "low":
    case "economy":
      estimate = levels.low;
      break;
    case "medium":
    case "standard":
    case "default":
    case "":
      estimate = levels.medium;
      break;
    case "high":
    case "fast":
      estimate = levels.high;
      break;
    case "veryhigh":
    case "very_high":
    case "turbo":
      estimate = levels.veryHigh;
      break;
    case "unsafemax":
    case "unsafe_max":
    case "ultra":
    case "max":
      estimate = levels.unsafeMax;
      break;
    default:
      estimate = levels.medium;
      break;
  }

  return {
    priorityFeeEstimate: estimate,
    priorityFeeLevels: levels,
    slot: fees.slot,
    samples: fees.samples,
    source,
  };
}

export function toFeesOracleResponse(
  fees: NormalizedSvmFees,
  source: "blood-svm" | "rpc-fallback",
): FeesOracleResponse {
  return {
    at: fees.at,
    slot: fees.slot,
    account: fees.account,
    window: fees.window,
    samples: fees.samples,
    source,
    tiers: {
      min: makeFeeTierQuote(fees.tiers.min),
      economy: makeFeeTierQuote(fees.tiers.economy),
      standard: makeFeeTierQuote(fees.tiers.standard),
      fast: makeFeeTierQuote(fees.tiers.fast),
      turbo: makeFeeTierQuote(fees.tiers.turbo),
      ultra: makeFeeTierQuote(fees.tiers.ultra),
      max: makeFeeTierQuote(fees.tiers.max),
    },
    recent: fees.recent,
  };
}

// ---------------------------------------------------------------------------
// Hybrid Account-State Decoders, Binary Seed Encoder & Bounded LRU Cache
// ---------------------------------------------------------------------------

export function parseSvmEpoch(raw: unknown): SvmEpochResponse | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.anchored !== "boolean") return null;
  const slot = asPosInt(raw.slot);
  const blockHeight = asNonNegInt(raw.blockHeight ?? raw.block_height);
  const epoch = asNonNegInt(raw.epoch);
  const slotIndex = asNonNegInt(raw.slotIndex ?? raw.slot_index);
  const slotsInEpoch = asPosInt(raw.slotsInEpoch ?? raw.slots_in_epoch) ?? 432_000;
  if (slot === null || blockHeight === null || epoch === null || slotIndex === null) return null;
  const transactionCount = asNonNegInt(raw.transactionCount ?? raw.transaction_count);
  return {
    slot,
    blockHeight,
    epoch,
    slotIndex,
    slotsInEpoch,
    transactionCount,
    anchored: raw.anchored,
  };
}

export function parseSvmSimulate(raw: unknown): SvmSimulateResponse | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.sure !== "boolean") return null;
  const slot = asNonNegInt(raw.slot) ?? 0;
  const logs = Array.isArray(raw.logs)
    ? raw.logs.filter((line): line is string => typeof line === "string")
    : [];
  const unitsConsumed = asNonNegInt(raw.unitsConsumed ?? raw.units_consumed) ?? 0;
  const loadedAccountsDataSize =
    asNonNegInt(raw.loadedAccountsDataSize ?? raw.loaded_accounts_data_size) ?? 0;

  let returnData: SvmSimulateReturnData | null = null;
  if (
    isPlainObject(raw.returnData) &&
    isValidAddress(raw.returnData.programId) &&
    Array.isArray(raw.returnData.data) &&
    typeof raw.returnData.data[0] === "string"
  ) {
    returnData = {
      programId: raw.returnData.programId,
      data: [raw.returnData.data[0], "base64"],
    };
  }

  const innerInstructions = Array.isArray(raw.innerInstructions) ? raw.innerInstructions : [];
  const missing = Array.isArray(raw.missing) ? raw.missing.filter(isValidAddress) : [];
  const stale = Array.isArray(raw.stale) ? raw.stale.filter(isValidAddress) : [];

  return {
    slot,
    sure: raw.sure,
    err: raw.err === undefined ? null : raw.err,
    logs,
    unitsConsumed,
    loadedAccountsDataSize,
    returnData,
    innerInstructions,
    missing,
    stale,
  };
}

/**
 * Encodes 1..255 raw Solana wire transactions into Blood SVM's compact binary
 * `/market/rpc/simulate-bundle` wire format:
 * `[count: u8]` followed by `count` records of `[tx_len: u32 LE][tx_bytes]`.
 */
export function encodeSimulateBundle(wireTxs: readonly Uint8Array[]): Uint8Array {
  const count = Math.min(wireTxs.length, 255);
  let totalBytes = 1;
  for (let i = 0; i < count; i++) {
    totalBytes += 4 + wireTxs[i].byteLength;
  }

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out[0] = count;

  let offset = 1;
  for (let i = 0; i < count; i++) {
    const tx = wireTxs[i];
    view.setUint32(offset, tx.byteLength, true);
    offset += 4;
    if (tx.byteLength > 0) {
      out.set(tx, offset);
      offset += tx.byteLength;
    }
  }

  return out;
}

export function parseSvmSimulateBundle(raw: unknown): SvmSimulateBundleResponse | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.sure !== "boolean") return null;
  if (raw.sure && !Array.isArray(raw.results)) return null;
  if (raw.results !== undefined && !Array.isArray(raw.results)) return null;

  const slot = asNonNegInt(raw.slot) ?? 0;
  const results: SvmSimulateBundleTxResult[] = [];
  if (Array.isArray(raw.results)) {
    for (const item of raw.results) {
      if (!isPlainObject(item)) return null;
      const logs = Array.isArray(item.logs)
        ? item.logs.filter((line): line is string => typeof line === "string")
        : [];
      const unitsConsumed = asNonNegInt(item.unitsConsumed ?? item.units_consumed) ?? 0;
      const loadedAccountsDataSize =
        asNonNegInt(item.loadedAccountsDataSize ?? item.loaded_accounts_data_size) ?? 0;

      let returnData: SvmSimulateReturnData | null = null;
      const rawReturn = item.returnData ?? item.return_data;
      if (isPlainObject(rawReturn)) {
        const progId = rawReturn.programId ?? rawReturn.program_id;
        if (
          isValidAddress(progId) &&
          Array.isArray(rawReturn.data) &&
          typeof rawReturn.data[0] === "string"
        ) {
          returnData = {
            programId: progId,
            data: [rawReturn.data[0], "base64"],
          };
        }
      }

      const rawInner = item.innerInstructions ?? item.inner_instructions;
      const innerInstructions = Array.isArray(rawInner) ? rawInner : [];

      results.push({
        err: item.err === undefined ? null : item.err,
        logs,
        unitsConsumed,
        loadedAccountsDataSize,
        returnData,
        innerInstructions,
      });
    }
  }

  const rawFailedIndex =
    raw.failedIndex !== undefined ? raw.failedIndex : raw.failed_index;
  let failedIndex: number | null = null;
  if (rawFailedIndex !== null && rawFailedIndex !== undefined) {
    const parsedIdx = asNonNegInt(rawFailedIndex);
    if (parsedIdx === null) return null;
    failedIndex = parsedIdx;
  } else if (rawFailedIndex === undefined) {
    const firstErrIdx = results.findIndex((r) => r.err !== null);
    failedIndex = firstErrIdx >= 0 ? firstErrIdx : null;
  }

  const computedTotalCu = results.reduce((sum, r) => sum + r.unitsConsumed, 0);
  const totalUnitsConsumed =
    asNonNegInt(raw.totalUnitsConsumed ?? raw.total_units_consumed) ?? computedTotalCu;

  const missing = Array.isArray(raw.missing) ? raw.missing.filter(isValidAddress) : [];
  const stale = Array.isArray(raw.stale) ? raw.stale.filter(isValidAddress) : [];

  return {
    slot,
    sure: raw.sure,
    totalUnitsConsumed,
    failedIndex,
    results,
    missing,
    stale,
  };
}

export function parseSvmStatusesBatch(
  raw: unknown,
  expectedLength: number,
): { slot: number; statuses: (SvmStatusBatchItem | null)[] } | null {
  if (!isPlainObject(raw) || !Array.isArray(raw.statuses) || raw.statuses.length !== expectedLength) {
    return null;
  }
  const slot = asNonNegInt(raw.slot) ?? 0;
  const statuses: (SvmStatusBatchItem | null)[] = raw.statuses.map((item) => {
    if (!isPlainObject(item) || item.found !== true) return null;
    const itemSlot = asNonNegInt(item.slot);
    if (itemSlot === null || typeof item.ok !== "boolean") return null;
    return {
      found: true,
      slot: itemSlot,
      ok: item.ok,
      ...(item.err !== undefined ? { err: item.err } : {}),
    };
  });
  return { slot, statuses };
}

function normalizeConfirmationStatus(value: unknown): "processed" | "confirmed" | "finalized" {
  if (value === "processed" || value === "finalized" || value === "confirmed") return value;
  return "confirmed";
}

function asNullableInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const n = Math.trunc(value);
  return Number.isSafeInteger(n) ? n : null;
}

export function parseStateStatusesBatch(
  raw: unknown,
  expectedLength: number,
): { slot: number; statuses: (StateStatusBatchItem | null)[] } | null {
  if (!isPlainObject(raw) || !Array.isArray(raw.statuses) || raw.statuses.length !== expectedLength) {
    return null;
  }
  const slot = asNonNegInt(raw.slot) ?? 0;
  const statuses: (StateStatusBatchItem | null)[] = raw.statuses.map((item) => {
    if (!isPlainObject(item) || item.found !== true) return null;
    const itemSlot = asNonNegInt(item.slot);
    if (itemSlot === null) return null;
    const signature = isValidSignature(item.signature) ? item.signature : "";
    return {
      signature,
      found: true,
      slot: itemSlot,
      err: item.err === undefined ? null : item.err,
      confirmationStatus: normalizeConfirmationStatus(
        item.confirmationStatus ?? item.confirmation_status,
      ),
    };
  });
  return { slot, statuses };
}

export function parseStateTokens(raw: unknown, expectedOwner?: string): StateTokensResponse | null {
  if (!isPlainObject(raw) || typeof raw.complete !== "boolean" || !Array.isArray(raw.tokens)) {
    return null;
  }
  const slot = asNonNegInt(raw.slot) ?? 0;
  const tokens: StateTokenEntry[] = [];
  for (const item of raw.tokens) {
    if (!isPlainObject(item)) continue;
    const pubkey = isValidAddress(item.pubkey) ? item.pubkey : null;
    const mint = isValidAddress(item.mint) ? item.mint : null;
    const owner = isValidAddress(item.owner) ? item.owner : expectedOwner ?? null;
    if (!pubkey || !mint || !owner) continue;
    const amount =
      typeof item.amount === "string" && /^\d+$/.test(item.amount)
        ? item.amount
        : typeof item.amount === "number" && Number.isFinite(item.amount) && item.amount >= 0
          ? Math.floor(item.amount).toString()
          : "0";
    const program = isValidAddress(item.program) ? item.program : TOKEN_PROGRAM_ID;
    const itemSlot = asNonNegInt(item.slot) ?? slot;
    const lamports = asNonNegInt(item.lamports) ?? SPL_TOKEN_ACCOUNT_RENT_LAMPORTS;
    const dataBase64 = typeof item.dataBase64 === "string" ? item.dataBase64 : "";
    const rawDecimals = asNonNegInt(item.decimals);
    const decimals = rawDecimals !== null && rawDecimals <= 18 ? rawDecimals : null;
    tokens.push({
      pubkey,
      mint,
      owner,
      amount,
      program,
      slot: itemSlot,
      lamports,
      dataBase64,
      decimals,
    });
  }
  return { slot, complete: raw.complete, tokens };
}

export function formatTokenUiAmountString(amountRaw: string, decimals: number): string {
  const safeDecimals = Math.max(0, Math.min(18, Math.floor(decimals)));
  if (!/^\d+$/.test(amountRaw)) return "0";
  const normalized = amountRaw.replace(/^0+(?=\d)/, "");
  if (safeDecimals === 0) return normalized;
  if (normalized === "0") return "0";
  const padded = normalized.padStart(safeDecimals + 1, "0");
  const whole = padded.slice(0, padded.length - safeDecimals);
  const frac = padded.slice(padded.length - safeDecimals).replace(/0+$/, "");
  return frac.length > 0 ? `${whole}.${frac}` : whole;
}

export function formatStateTokenAccountsByOwner(
  data: StateTokensResponse,
  filter: { mint?: string; programId?: string },
  encoding: "base64" | "jsonParsed" = "base64",
  dataSlice?: { offset: number; length: number } | null,
  mintDecimals?: ReadonlyMap<string, number>,
) {
  const filtered = data.tokens.filter((token) => {
    if (filter.mint && token.mint !== filter.mint) return false;
    if (filter.programId && token.program !== filter.programId) return false;
    return true;
  });

  const value = filtered.map((token) => {
    const rawBase64 = token.dataBase64 || encodeSplTokenAccountBase64(token.mint, token.owner, token.amount);
    const rawBuf = Buffer.from(rawBase64, "base64");
    const space = rawBuf.length || SPL_TOKEN_ACCOUNT_SPACE;
    const lamports = token.lamports > 0 ? token.lamports : SPL_TOKEN_ACCOUNT_RENT_LAMPORTS;

    if (encoding === "jsonParsed") {
      const decimals = token.decimals ?? mintDecimals?.get(token.mint) ?? 0;
      const uiAmountString = formatTokenUiAmountString(token.amount, decimals);
      const uiAmount = Number(uiAmountString);

      let state: "uninitialized" | "initialized" | "frozen" = "initialized";
      let isNative = false;
      let delegate: string | undefined;
      let delegatedAmount: { amount: string; decimals: number; uiAmount: number; uiAmountString: string } | undefined;
      let closeAuthority: string | undefined;

      if (rawBuf.length >= SPL_TOKEN_ACCOUNT_SPACE) {
        if (rawBuf[108] === 0) state = "uninitialized";
        else if (rawBuf[108] === 2) state = "frozen";
        if (rawBuf.readUInt32LE(109) === 1) isNative = true;
        if (rawBuf.readUInt32LE(72) === 1) {
          delegate = base58(rawBuf.subarray(76, 108));
          const delRaw = rawBuf.readBigUInt64LE(121).toString();
          const delUiStr = formatTokenUiAmountString(delRaw, decimals);
          delegatedAmount = {
            amount: delRaw,
            decimals,
            uiAmount: Number(delUiStr),
            uiAmountString: delUiStr,
          };
        }
        if (rawBuf.readUInt32LE(129) === 1) {
          closeAuthority = base58(rawBuf.subarray(133, 165));
        }
      }

      return {
        pubkey: token.pubkey,
        account: {
          data: {
            parsed: {
              info: {
                isNative,
                mint: token.mint,
                owner: token.owner,
                state,
                ...(delegate ? { delegate } : {}),
                ...(delegatedAmount ? { delegatedAmount } : {}),
                ...(closeAuthority ? { closeAuthority } : {}),
                tokenAmount: {
                  amount: token.amount,
                  decimals,
                  uiAmount: Number.isFinite(uiAmount) ? uiAmount : 0,
                  uiAmountString,
                },
              },
              type: "account",
            },
            program: token.program === TOKEN_2022_PROGRAM_ID ? "spl-token-2022" : "spl-token",
            space,
          },
          executable: false,
          lamports,
          owner: token.program,
          rentEpoch: 0,
          space,
        },
      };
    }

    const finalBase64 = dataSlice
      ? sliceAccountBase64(rawBase64, dataSlice.offset, dataSlice.length)
      : rawBase64;
    return {
      pubkey: token.pubkey,
      account: {
        data: [finalBase64, "base64"] as [string, "base64"],
        executable: false,
        lamports,
        owner: token.program,
        rentEpoch: 0,
        space,
      },
    };
  });

  return {
    context: { slot: data.slot },
    value,
  };
}

export function parseStateSignatures(raw: unknown): StateSignaturesResponse | null {
  if (!isPlainObject(raw) || !Array.isArray(raw.signatures)) return null;
  const slot = asNonNegInt(raw.slot) ?? 0;
  const complete = raw.complete === true;
  const indexedSince = asNonNegInt(raw.indexedSince ?? raw.indexed_since);
  const signatures: StateSignatureEntry[] = [];
  for (const item of raw.signatures) {
    if (!isPlainObject(item) || !isValidSignature(item.signature)) continue;
    const itemSlot = asNonNegInt(item.slot);
    if (itemSlot === null) continue;
    signatures.push({
      signature: item.signature,
      slot: itemSlot,
      err: item.err === undefined ? null : item.err,
      memo: typeof item.memo === "string" ? item.memo : null,
      blockTime: asNullableInt(item.blockTime ?? item.block_time),
      confirmationStatus: normalizeConfirmationStatus(
        item.confirmationStatus ?? item.confirmation_status,
      ),
    });
  }
  return { slot, complete, indexedSince, signatures };
}

export function parseStateTx(raw: unknown): StateTxResponse | null {
  if (!isPlainObject(raw) || raw.found !== true) return null;
  const slot = asNonNegInt(raw.slot);
  if (slot === null) return null;
  const blockTime = asNullableInt(raw.blockTime ?? raw.block_time);
  const fee = asNonNegInt(raw.fee) ?? 5_000;
  const err = raw.err === undefined ? null : raw.err;
  const rawBase64 = typeof raw.rawBase64 === "string" ? raw.rawBase64 : "";
  const signers = Array.isArray(raw.signers) ? raw.signers.filter(isValidAddress) : [];
  const programs = Array.isArray(raw.programs) ? raw.programs.filter(isValidAddress) : [];
  return { found: true, slot, blockTime, fee, err, rawBase64, signers, programs };
}

export function formatStateTxAsRpc(
  sig: string,
  tx: StateTxResponse,
  encoding: "json" | "base64" | "base58" = "json",
) {
  const meta = {
    err: tx.err,
    fee: tx.fee,
    preBalances: [] as number[],
    postBalances: [] as number[],
    preTokenBalances: [] as unknown[],
    postTokenBalances: [] as unknown[],
    logMessages: [] as string[],
  };

  if (encoding === "base64" && tx.rawBase64) {
    return {
      slot: tx.slot,
      blockTime: tx.blockTime,
      meta,
      transaction: [tx.rawBase64, "base64"] as [string, "base64"],
    };
  }

  if (encoding === "base58" && tx.rawBase64) {
    const b58 = base58(Buffer.from(tx.rawBase64, "base64"));
    return {
      slot: tx.slot,
      blockTime: tx.blockTime,
      meta,
      transaction: [b58, "base58"] as [string, "base58"],
    };
  }

  let accountKeys: string[] = Array.from(new Set([...tx.signers, ...tx.programs]));
  let recentBlockhash: string | undefined;
  let version: "legacy" | number | undefined;
  if (tx.rawBase64) {
    try {
      const parsed = VersionedTransaction.deserialize(Buffer.from(tx.rawBase64, "base64"));
      version = parsed.version;
      recentBlockhash = parsed.message.recentBlockhash;
      const staticKeys = parsed.message.staticAccountKeys.map((k) => k.toBase58());
      if (staticKeys.length > 0) accountKeys = staticKeys;
    } catch {
      // Keep signers + programs fallback when raw bytes are absent or unparseable.
    }
  }

  return {
    slot: tx.slot,
    blockTime: tx.blockTime,
    ...(version !== undefined ? { version } : {}),
    meta,
    transaction: {
      signatures: [sig],
      message: {
        accountKeys,
        ...(recentBlockhash ? { recentBlockhash } : {}),
      },
    },
  };
}

export function parseStateBlock(raw: unknown): StateBlockResponse | null {
  if (!isPlainObject(raw) || raw.found !== true) return null;
  const slot = asNonNegInt(raw.slot);
  if (slot === null) return null;
  const blockhash = typeof raw.blockhash === "string" ? raw.blockhash : "";
  const parentSlot = asNonNegInt(raw.parentSlot ?? raw.parent_slot) ?? Math.max(0, slot - 1);
  const blockTime = asNullableInt(raw.blockTime ?? raw.block_time);
  const signatures = Array.isArray(raw.signatures) ? raw.signatures.filter(isValidSignature) : [];
  const txCount = asNonNegInt(raw.txCount ?? raw.tx_count) ?? signatures.length;
  return { found: true, slot, blockhash, parentSlot, blockTime, txCount, signatures };
}

export function formatStateBlockAsRpc(
  block: StateBlockResponse,
  transactionDetails: "full" | "signatures" | "accounts" | "none" = "full",
) {
  const base = {
    blockHeight: block.slot,
    blockTime: block.blockTime,
    blockhash: block.blockhash,
    parentSlot: block.parentSlot,
    previousBlockhash: "",
  };
  if (transactionDetails === "none") return base;
  if (transactionDetails === "signatures") {
    return { ...base, signatures: block.signatures };
  }
  return {
    ...base,
    transactions: block.signatures.map((sig) => ({
      meta: { err: null, fee: 5_000 },
      transaction: {
        signatures: [sig],
        message: { accountKeys: [] as string[] },
      },
    })),
  };
}

export function parseSvmAccount(raw: unknown, fallbackSlot = 0): SvmAccountResponse | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.known !== "boolean" || typeof raw.sure !== "boolean") return null;
  const slot = asNonNegInt(raw.slot) ?? fallbackSlot;
  const stale = raw.stale === true;
  const right = {
    ...(typeof raw.exact === "boolean" ? { exact: raw.exact } : {}),
    ...(typeof raw.partial === "boolean" ? { partial: raw.partial } : {}),
  };
  const changedSlot = asPosInt(raw.changedSlot ?? raw.changed_slot);
  const truncated =
    raw.truncated === true ||
    (isPlainObject(raw.account) && raw.account.truncated === true);

  if (truncated) {
    return { slot, known: raw.known, sure: false, stale, changedSlot, account: null };
  }

  let account: SvmAccountRecord | null = null;
  if (isPlainObject(raw.account)) {
    const lamports = asNonNegInt(raw.account.lamports);
    const owner = isValidAddress(raw.account.owner) ? raw.account.owner : null;
    if (raw.account.dataBase64 === null) {
      return { slot, known: raw.known, sure: false, stale, changedSlot, account: null };
    }
    const dataBase64 = typeof raw.account.dataBase64 === "string" ? raw.account.dataBase64 : "";
    if (lamports !== null && owner) {
      const space =
        asNonNegInt(raw.account.space) ??
        (dataBase64 ? Buffer.from(dataBase64, "base64").length : 0);
      account = {
        lamports,
        owner,
        executable: raw.account.executable === true,
        space,
        dataBase64,
      };
    } else {
      // There is an account, but it cannot be read: that must not look like an address without one.
      return { slot, known: false, sure: false, stale, changedSlot, account: null };
    }
  }

  return { slot, known: raw.known, sure: raw.sure, stale, ...right, changedSlot, account };
}

/** How far behind the newest block an account may be read. The layers of the snapshot come about once a minute. */
export const ACCOUNT_MOST_BEHIND = 1_500;

/**
 * At which slot a value of the state server is exactly right, and whether that is the newest block (`tip`): so it is if no
 * block has touched the account since the last layer of the snapshot, and otherwise it is right at that layer and no later.
 * Null if nobody can say, then the value is no answer.
 */
export function standingOf(acc: SvmAccountResponse | null | undefined): { slot: number; tip: boolean } | null {
  if (!acc || !acc.known || acc.partial === true) return null;
  if (acc.sure && !acc.stale) return { slot: acc.slot, tip: true };
  return acc.exact === true && acc.slot > 0 ? { slot: acc.slot, tip: false } : null;
}

function decodePubkey32(address: string): Uint8Array | null {
  if (!isValidAddress(address)) return null;
  try {
    const bytes = decodeBase58(address);
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}

function isOnCurveAddress(address: string): boolean {
  const bytes = decodePubkey32(address);
  if (!bytes) return false;
  try {
    return PublicKey.isOnCurve(bytes);
  } catch {
    return false;
  }
}

/**
 * Encodes up to 100 fetched accounts into Blood SVM's compact binary `/market/rpc/seed` wire format:
 * `slot: u64 LE` (8B) + `count: u16 LE` (2B) + `count` records:
 *   `key(32B)` + `present(1B: 0|1)` + (if present === 1: `owner(32B)` + `lamports(u64 LE)` + `executable(1B)` + `data_len(u32 LE)` + `data(data_len B)`).
 */
export function encodeSeedBatch(
  slot: number,
  items: readonly SeedAccountItem[],
): Uint8Array {
  type PreparedRecord =
    | { key: Uint8Array; present: false }
    | {
        key: Uint8Array;
        present: true;
        owner: Uint8Array;
        lamports: bigint;
        executable: boolean;
        data: Uint8Array;
      };

  const prepared: PreparedRecord[] = [];
  let totalBytes = 10;

  for (const item of items) {
    if (prepared.length >= 100) break;
    const key = decodePubkey32(item.address);
    if (!key) continue;

    if (item.account === null) {
      prepared.push({ key, present: false });
      totalBytes += 33;
      continue;
    }

    const owner = decodePubkey32(item.account.owner);
    const lamports = asNonNegInt(item.account.lamports);
    if (!owner || lamports === null) continue;
    const rawBase64 = Array.isArray(item.account.data) ? item.account.data[0] : "";
    const data = rawBase64 ? Buffer.from(rawBase64, "base64") : new Uint8Array(0);
    if (data.byteLength > 0xffff_ffff) continue;

    prepared.push({
      key,
      present: true,
      owner,
      lamports: BigInt(lamports),
      executable: item.account.executable === true,
      data,
    });
    totalBytes += 78 + data.byteLength;
  }

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const safeSlot = BigInt(Math.max(0, Math.floor(Number.isFinite(slot) ? slot : 0)));
  view.setBigUint64(0, safeSlot, true);
  view.setUint16(8, prepared.length, true);

  let offset = 10;
  for (const rec of prepared) {
    out.set(rec.key, offset);
    offset += 32;
    if (!rec.present) {
      out[offset++] = 0;
      continue;
    }
    out[offset++] = 1;
    out.set(rec.owner, offset);
    offset += 32;
    view.setBigUint64(offset, rec.lamports, true);
    offset += 8;
    out[offset++] = rec.executable ? 1 : 0;
    view.setUint32(offset, rec.data.byteLength, true);
    offset += 4;
    if (rec.data.byteLength > 0) {
      out.set(rec.data, offset);
      offset += rec.data.byteLength;
    }
  }

  return out;
}

export function parseSvmBalance(raw: unknown): SvmBalanceResponse | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.known !== "boolean" || typeof raw.sure !== "boolean") return null;
  const lamports = asNonNegInt(raw.lamports) ?? 0;
  return {
    slot: asNonNegInt(raw.slot) ?? 0,
    known: raw.known,
    sure: raw.sure,
    stale: raw.stale === true,
    lamports,
    changedSlot: asPosInt(raw.changedSlot ?? raw.changed_slot),
    trackedTokens: asNonNegInt(raw.trackedTokens ?? raw.tracked_tokens) ?? 0,
  };
}

export function sliceAccountBase64(
  dataBase64: string,
  offset: number,
  length: number,
): string {
  const raw = Buffer.from(dataBase64, "base64");
  const start = Math.max(0, Math.min(raw.length, Math.floor(offset)));
  const end = Math.max(start, Math.min(raw.length, start + Math.max(0, Math.floor(length))));
  return raw.subarray(start, end).toString("base64");
}

export function toRpcAccountValue(
  acc: SvmAccountRecord | RpcAccountValue,
  dataSlice?: { offset: number; length: number } | null,
): RpcAccountValue {
  const base64 = "dataBase64" in acc ? acc.dataBase64 : acc.data[0];
  const finalData = dataSlice
    ? sliceAccountBase64(base64, dataSlice.offset, dataSlice.length)
    : base64;
  return {
    data: [finalData, "base64"],
    executable: acc.executable,
    lamports: acc.lamports,
    owner: acc.owner,
    rentEpoch: 0,
    space: acc.space,
  };
}

interface HybridCacheEntry {
  slot: number;
  lamports: number;
  hasFullAccount: boolean;
  account: RpcAccountValue | null;
  updatedAt: number;
}

/** Bounded LRU cache for hybrid local account state (`HYBRID_CACHE_MAX` entries, `HYBRID_CACHE_TTL_MS` TTL). */
export class HybridStateCache {
  private readonly entries = new Map<string, HybridCacheEntry>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(maxEntries = HYBRID_CACHE_MAX, ttlMs = HYBRID_CACHE_TTL_MS) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
    this.ttlMs = Math.max(1, Math.floor(ttlMs));
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  prune(now = Date.now()): number {
    let removed = 0;
    for (const [key, entry] of this.entries) {
      if (now - entry.updatedAt > this.ttlMs) {
        this.entries.delete(key);
        removed++;
      }
    }
    return removed;
  }

  getBalance(address: string, now = Date.now()): { slot: number; lamports: number } | null {
    const entry = this.entries.get(address);
    if (!entry) return null;
    if (now - entry.updatedAt > this.ttlMs) {
      this.entries.delete(address);
      return null;
    }
    // Refresh LRU order.
    this.entries.delete(address);
    this.entries.set(address, entry);
    return { slot: entry.slot, lamports: entry.lamports };
  }

  getAccount(
    address: string,
    now = Date.now(),
  ): { slot: number; value: RpcAccountValue | null } | null {
    const entry = this.entries.get(address);
    if (!entry) return null;
    if (now - entry.updatedAt > this.ttlMs) {
      this.entries.delete(address);
      return null;
    }
    if (!entry.hasFullAccount) return null;
    // Refresh LRU order.
    this.entries.delete(address);
    this.entries.set(address, entry);
    return { slot: entry.slot, value: entry.account };
  }

  setBalance(address: string, slot: number, lamports: number, now = Date.now()): void {
    const existing = this.entries.get(address);
    if (existing && now - existing.updatedAt <= this.ttlMs && existing.hasFullAccount) {
      // Preserve full account if lamports match, otherwise demote to balance-only until refreshed.
      const keepFull = existing.lamports === lamports;
      this.entries.delete(address);
      this.entries.set(address, {
        slot: Math.max(existing.slot, slot),
        lamports,
        hasFullAccount: keepFull,
        account: keepFull ? existing.account : null,
        updatedAt: now,
      });
      return;
    }
    this.write(address, {
      slot,
      lamports,
      hasFullAccount: false,
      account: null,
      updatedAt: now,
    }, now);
  }

  setAccount(
    address: string,
    slot: number,
    account: RpcAccountValue | null,
    now = Date.now(),
  ): void {
    this.write(address, {
      slot,
      lamports: account?.lamports ?? 0,
      hasFullAccount: true,
      account,
      updatedAt: now,
    }, now);
  }

  private write(address: string, entry: HybridCacheEntry, now: number): void {
    this.entries.delete(address);
    if (this.entries.size >= this.maxEntries) {
      this.prune(now);
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(address, entry);
  }
}

// ---------------------------------------------------------------------------
// General Solana Transaction Decoders (Legacy & Versioned v0)
// ---------------------------------------------------------------------------

function tryDecodeRawBase64Tx(trimmed: string): Uint8Array<ArrayBuffer> | null {
  if (trimmed.length === 0 || trimmed.length > 1_700 || !BASE64_RE.test(trimmed)) return null;
  const buf = Buffer.from(trimmed, "base64");
  if (buf.length < 1 || buf.length > MAX_TX_BYTES) return null;
  const reencoded = buf.toString("base64").replace(/=+$/, "");
  if (reencoded !== trimmed.replace(/=+$/, "")) return null;
  const wireBytes = new Uint8Array(new ArrayBuffer(buf.length));
  wireBytes.set(buf);
  return wireBytes;
}

function tryDecodeRawBase58Tx(trimmed: string): Uint8Array<ArrayBuffer> | null {
  if (trimmed.length === 0 || trimmed.length > 1_750) return null;
  let decoded: Uint8Array;
  try {
    decoded = decodeBase58(trimmed);
  } catch {
    return null;
  }
  if (decoded.length < 1 || decoded.length > MAX_TX_BYTES) return null;
  const wireBytes = new Uint8Array(new ArrayBuffer(decoded.length));
  wireBytes.set(decoded);
  return wireBytes;
}

/**
 * Decodes either a signed or unsigned legacy/v0 Solana transaction into raw wire bytes.
 * Used by `simulateTransaction` so unsigned `sigVerify: false` draft transactions decode cleanly.
 */
export function decodeTransactionBytes(
  encoded: unknown,
  configRaw?: unknown,
):
  | { ok: true; wireBytes: Uint8Array<ArrayBuffer>; encoding: "base64" | "base58" }
  | { ok: false; message: string } {
  if (typeof encoded !== "string" || encoded.trim().length === 0) {
    return { ok: false, message: "Transaction must be a non-empty encoded string" };
  }
  const trimmed = encoded.trim();
  const config = isPlainObject(configRaw) ? configRaw : {};
  const explicitEncoding = config.encoding;

  if (explicitEncoding !== undefined && explicitEncoding !== "base64" && explicitEncoding !== "base58") {
    return { ok: false, message: 'Unsupported encoding: use "base64" or "base58"' };
  }

  const order: readonly ("base64" | "base58")[] =
    explicitEncoding === "base58"
      ? ["base58"]
      : explicitEncoding === "base64"
        ? ["base64"]
        : ["base64", "base58"];

  for (const enc of order) {
    const wireBytes = enc === "base64" ? tryDecodeRawBase64Tx(trimmed) : tryDecodeRawBase58Tx(trimmed);
    if (!wireBytes) continue;
    try {
      VersionedTransaction.deserialize(wireBytes);
      return { ok: true, wireBytes, encoding: enc };
    } catch {
      // Try next candidate encoding when encoding was omitted.
    }
  }

  return { ok: false, message: "Unable to deserialize Solana transaction (legacy or v0)" };
}

function extractTxSignature(wireBytes: Uint8Array): string | null {
  try {
    const parsed = VersionedTransaction.deserialize(wireBytes);
    const firstSig = parsed.signatures?.[0];
    if (firstSig && firstSig.length === 64 && firstSig.some((byte) => byte !== 0)) {
      const sig = base58(firstSig);
      return RPC_SIGNATURE_RE.test(sig) ? sig : null;
    }
  } catch {
    // Unsigned or malformed wire bytes yield null.
  }
  return null;
}

export function decodeSignedTransaction(
  encoded: unknown,
  configRaw?: unknown,
): { ok: true; tx: DecodedSignedTransaction } | { ok: false; message: string } {
  if (typeof encoded !== "string" || encoded.length === 0) {
    return { ok: false, message: "Transaction must be a non-empty encoded string" };
  }

  const config = isPlainObject(configRaw) ? configRaw : {};
  const encodingRaw =
    typeof configRaw === "string" ? configRaw : (config.encoding ?? "base64");
  if (encodingRaw !== "base64" && encodingRaw !== "base58") {
    return { ok: false, message: 'Unsupported encoding: use "base64" or "base58"' };
  }

  let decodedBytes: Uint8Array;
  if (encodingRaw === "base64") {
    const trimmed = encoded.trim();
    if (trimmed.length === 0 || trimmed.length > 1_700 || !BASE64_RE.test(trimmed)) {
      return { ok: false, message: "Invalid base64 transaction payload" };
    }
    const buf = Buffer.from(trimmed, "base64");
    if (buf.length < 1 || buf.length > MAX_TX_BYTES) {
      return { ok: false, message: `Transaction size must be between 1 and ${MAX_TX_BYTES} bytes` };
    }
    // Verify canonical base64 decoding did not silently drop invalid trailing characters.
    const reencoded = buf.toString("base64").replace(/=+$/, "");
    if (reencoded !== trimmed.replace(/=+$/, "")) {
      return { ok: false, message: "Malformed base64 transaction payload" };
    }
    decodedBytes = buf;
  } else {
    const trimmed = encoded.trim();
    if (trimmed.length === 0 || trimmed.length > 1_750) {
      return { ok: false, message: "Invalid base58 transaction payload" };
    }
    try {
      decodedBytes = decodeBase58(trimmed);
    } catch {
      return { ok: false, message: "Invalid base58 transaction payload" };
    }
    if (decodedBytes.length < 1 || decodedBytes.length > MAX_TX_BYTES) {
      return { ok: false, message: `Transaction size must be between 1 and ${MAX_TX_BYTES} bytes` };
    }
  }

  const wireBytes = new Uint8Array(new ArrayBuffer(decodedBytes.length));
  wireBytes.set(decodedBytes);

  let parsed: VersionedTransaction;
  try {
    parsed = VersionedTransaction.deserialize(wireBytes);
  } catch {
    return { ok: false, message: "Unable to deserialize Solana transaction (legacy or v0)" };
  }

  if (!parsed.signatures || parsed.signatures.length === 0) {
    return { ok: false, message: "Transaction contains no signatures" };
  }

  const firstSig = parsed.signatures[0];
  if (firstSig.length !== 64 || !firstSig.some((byte) => byte !== 0)) {
    return { ok: false, message: "Transaction must have a non-zero first signature" };
  }

  const signature = base58(firstSig);
  if (!RPC_SIGNATURE_RE.test(signature)) {
    return { ok: false, message: "Invalid transaction signature" };
  }

  return {
    ok: true,
    tx: {
      wireBytes,
      base64: Buffer.from(wireBytes).toString("base64"),
      signature,
      encoding: encodingRaw,
      bloodOnly: config.bloodOnly === true,
      ...(config.jito === true ? { jito: true } : {}),
      ...(config.bundleOnly === true ? { bundleOnly: true } : {}),
      ...(typeof config.skipPreflight === "boolean" ? { skipPreflight: config.skipPreflight } : {}),
      ...(typeof config.preflightCommitment === "string"
        ? { preflightCommitment: config.preflightCommitment }
        : {}),
      ...(asNonNegInt(config.maxRetries) !== null ? { maxRetries: asNonNegInt(config.maxRetries)! } : {}),
      ...(asNonNegInt(config.minContextSlot) !== null
        ? { minContextSlot: asNonNegInt(config.minContextSlot)! }
        : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Token Account & SPL Mint Binary Codecs + DAS Formatters
// ---------------------------------------------------------------------------

export function deriveAssociatedTokenAddress(
  owner: string,
  mint: string,
  tokenProgram = TOKEN_PROGRAM_ID,
): string {
  const ownerKey = new PublicKey(owner);
  const mintKey = new PublicKey(mint);
  const programKey = new PublicKey(tokenProgram);
  const [ata] = PublicKey.findProgramAddressSync(
    [ownerKey.toBuffer(), programKey.toBuffer(), mintKey.toBuffer()],
    ATA_PROGRAM_KEY,
  );
  return ata.toBase58();
}

/** Encodes a standard 165-byte SPL Token Account binary layout as base64. */
export function encodeSplTokenAccountBase64(
  mint: string,
  owner: string,
  amountRaw: string,
): string {
  const buf = Buffer.alloc(SPL_TOKEN_ACCOUNT_SPACE, 0);
  new PublicKey(mint).toBuffer().copy(buf, 0);
  new PublicKey(owner).toBuffer().copy(buf, 32);
  let amount = 0n;
  try {
    amount = BigInt(amountRaw);
    if (amount < 0n) amount = 0n;
    if (amount > 0xffff_ffff_ffff_ffffn) amount = 0xffff_ffff_ffff_ffffn;
  } catch {
    amount = 0n;
  }
  buf.writeBigUInt64LE(amount, 64);
  // AccountState::Initialized = 1 at offset 108.
  buf[108] = 1;
  return buf.toString("base64");
}

/** Decodes a standard 82+ byte SPL Token or Token-2022 Mint account buffer. */
export function decodeSplMintAccount(bytes: Uint8Array, tokenProgram: string): DecodedSplMint | null {
  if (bytes.length < 82) return null;
  if (tokenProgram !== TOKEN_PROGRAM_ID && tokenProgram !== TOKEN_2022_PROGRAM_ID) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const mintAuthOpt = view.getUint32(0, true);
  if (mintAuthOpt !== 0 && mintAuthOpt !== 1) return null;
  const mintAuthority = mintAuthOpt === 1 ? base58(bytes.subarray(4, 36)) : null;
  const supply = view.getBigUint64(36, true);
  const decimals = bytes[44];
  const isInitialized = bytes[45] === 1;
  if (!isInitialized) return null;
  const freezeAuthOpt = view.getUint32(46, true);
  if (freezeAuthOpt !== 0 && freezeAuthOpt !== 1) return null;
  const freezeAuthority = freezeAuthOpt === 1 ? base58(bytes.subarray(50, 82)) : null;

  return {
    mintAuthority,
    supply,
    decimals,
    isInitialized,
    freezeAuthority,
    tokenProgram,
  };
}

export function parseSvmTokens(raw: unknown, expectedOwner?: string): SvmTokensResponse | null {
  if (!isPlainObject(raw)) return null;
  const owner = isValidAddress(raw.owner) ? raw.owner : expectedOwner;
  if (!owner) return null;
  const slot = asNonNegInt(raw.slot) ?? 0;
  const list = Array.isArray(raw.tokens) ? raw.tokens : [];
  const tokens: SvmTokenHolding[] = [];

  for (const item of list) {
    if (!isPlainObject(item) || !isValidAddress(item.mint)) continue;
    const mint = item.mint;
    const decimals = Math.min(18, asNonNegInt(item.decimals) ?? 6);
    let amountRaw = "0";
    if (typeof item.amountRaw === "string" && /^\d+$/.test(item.amountRaw)) {
      amountRaw = item.amountRaw;
    } else if (typeof item.amountRaw === "number" && Number.isFinite(item.amountRaw) && item.amountRaw >= 0) {
      amountRaw = Math.floor(item.amountRaw).toString();
    } else if (typeof item.amount === "string" && /^\d+$/.test(item.amount)) {
      amountRaw = item.amount;
    }
    const uiAmount =
      asFiniteNonNeg(item.uiAmount ?? item.ui_amount) ??
      Number(amountRaw) / 10 ** decimals;
    const tokenProgram =
      item.tokenProgram === TOKEN_2022_PROGRAM_ID || item.token_program === TOKEN_2022_PROGRAM_ID
        ? TOKEN_2022_PROGRAM_ID
        : TOKEN_PROGRAM_ID;
    const symbol = typeof item.symbol === "string" ? plain(item.symbol, 20) : "";
    const name = typeof item.name === "string" ? plain(item.name, 60) : "";

    tokens.push({
      mint,
      symbol: symbol || short(mint, 4),
      name: name || symbol || short(mint, 4),
      amountRaw,
      decimals,
      uiAmount: Number.isFinite(uiAmount) ? uiAmount : 0,
      priceUsd: asFiniteNonNeg(item.priceUsd ?? item.price_usd),
      valueUsd: asFiniteNonNeg(item.valueUsd ?? item.value_usd),
      tokenProgram,
      pubkey: isValidAddress(item.pubkey) ? item.pubkey : null,
    });
  }

  return { slot, owner, tokens };
}

export function formatTokenAccountsByOwner(
  data: SvmTokensResponse,
  filter: { mint?: string; programId?: string },
  encoding: "base64" | "jsonParsed" = "base64",
) {
  const filtered = data.tokens.filter((token) => {
    if (filter.mint && token.mint !== filter.mint) return false;
    if (filter.programId && token.tokenProgram !== filter.programId) return false;
    return true;
  });

  const value = filtered.map((token) => {
    const pubkey =
      token.pubkey ?? deriveAssociatedTokenAddress(data.owner, token.mint, token.tokenProgram);
    if (encoding === "jsonParsed") {
      return {
        pubkey,
        account: {
          data: {
            parsed: {
              info: {
                isNative: false,
                mint: token.mint,
                owner: data.owner,
                state: "initialized",
                tokenAmount: {
                  amount: token.amountRaw,
                  decimals: token.decimals,
                  uiAmount: token.uiAmount,
                  uiAmountString: String(token.uiAmount),
                },
              },
              type: "account",
            },
            program: token.tokenProgram === TOKEN_2022_PROGRAM_ID ? "spl-token-2022" : "spl-token",
            space: SPL_TOKEN_ACCOUNT_SPACE,
          },
          executable: false,
          lamports: SPL_TOKEN_ACCOUNT_RENT_LAMPORTS,
          owner: token.tokenProgram,
          rentEpoch: 0,
          space: SPL_TOKEN_ACCOUNT_SPACE,
        },
      };
    }

    return {
      pubkey,
      account: {
        data: [encodeSplTokenAccountBase64(token.mint, data.owner, token.amountRaw), "base64"] as [
          string,
          "base64",
        ],
        executable: false,
        lamports: SPL_TOKEN_ACCOUNT_RENT_LAMPORTS,
        owner: token.tokenProgram,
        rentEpoch: 0,
        space: SPL_TOKEN_ACCOUNT_SPACE,
      },
    };
  });

  return {
    context: { slot: data.slot },
    value,
  };
}

export function parseSvmAsset(raw: unknown, expectedMint?: string): SvmAssetResponse | null {
  if (!isPlainObject(raw)) return null;
  const id = isValidAddress(raw.id) ? raw.id : expectedMint;
  if (!id) return null;
  const found = raw.found === true;
  const tokenProgram =
    raw.tokenProgram === TOKEN_2022_PROGRAM_ID || raw.token_program === TOKEN_2022_PROGRAM_ID
      ? TOKEN_2022_PROGRAM_ID
      : TOKEN_PROGRAM_ID;
  const extensions = Array.isArray(raw.extensions)
    ? raw.extensions.filter((e): e is string => typeof e === "string").map((e) => plain(e, 48)).filter(Boolean)
    : [];
  const decimals = Math.min(18, asNonNegInt(raw.decimals) ?? 6);

  let supply: number | null = asFiniteNonNeg(raw.supply);
  if (supply === null && typeof raw.supply === "string") {
    const trimmed = raw.supply.trim();
    if (/^\d+$/.test(trimmed)) {
      const scaled = Number(trimmed) / 10 ** decimals;
      supply = Number.isFinite(scaled) && scaled >= 0 ? scaled : null;
    } else if (/^\d+\.\d+$/.test(trimmed)) {
      supply = asFiniteNonNeg(Number(trimmed));
    }
  }

  const curve: string | number | null = isValidAddress(raw.curve)
    ? raw.curve
    : asFiniteNonNeg(raw.curve);

  return {
    slot: asNonNegInt(raw.slot) ?? 0,
    found,
    id,
    name: typeof raw.name === "string" ? plain(raw.name, 60) : "",
    symbol: typeof raw.symbol === "string" ? plain(raw.symbol, 20) : "",
    uri: typeof raw.uri === "string" ? raw.uri.trim().slice(0, 500) : "",
    decimals,
    supply,
    priceUsd: asFiniteNonNeg(raw.priceUsd ?? raw.price_usd),
    marketCapUsd: asFiniteNonNeg(raw.marketCapUsd ?? raw.market_cap_usd),
    holders: asNonNegInt(raw.holders),
    creator: isValidAddress(raw.creator) ? raw.creator : null,
    tokenProgram,
    mintAuthority: isValidAddress(raw.mintAuthority ?? raw.mint_authority)
      ? ((raw.mintAuthority ?? raw.mint_authority) as string)
      : null,
    freezeAuthority: isValidAddress(raw.freezeAuthority ?? raw.freeze_authority)
      ? ((raw.freezeAuthority ?? raw.freeze_authority) as string)
      : null,
    curve,
    pool: isValidAddress(raw.pool) ? raw.pool : null,
    bonded: raw.bonded === true || (typeof raw.bonded === "number" && raw.bonded > 0),
    whole: raw.whole === true || raw.whole === 1,
    extensions,
  };
}

function inferImageMime(url: string): string {
  const lower = url.toLowerCase().split(/[?#]/, 1)[0];
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return "image/png";
}

export function formatDasAsset(asset: SvmAssetResponse, about?: CoinAbout | null): DasAsset {
  const name = about?.name || asset.name || asset.symbol || short(asset.id, 4);
  const symbol = about?.symbol || asset.symbol || name.slice(0, 20) || short(asset.id, 4);
  const image = about?.image ?? null;
  const externalUrl = about?.links.site ?? null;
  const authorities: { address: string; scopes: string[] }[] = [];
  if (asset.mintAuthority) {
    authorities.push({ address: asset.mintAuthority, scopes: ["full"] });
  } else if (asset.creator) {
    authorities.push({ address: asset.creator, scopes: ["metadata"] });
  }

  return {
    interface: "FungibleToken",
    id: asset.id,
    content: {
      $schema: "https://schema.metaplex.com/nft1.0.json",
      json_uri: asset.uri,
      files: image ? [{ uri: image, cdn_uri: image, mime: inferImageMime(image) }] : [],
      metadata: {
        name,
        symbol,
        description: about?.description ?? "",
        token_standard: "Fungible",
      },
      links: {
        ...(image ? { image } : {}),
        ...(externalUrl ? { external_url: externalUrl } : {}),
      },
    },
    authorities,
    compression: {
      eligible: false,
      compressed: false,
      data_hash: "",
      creator_hash: "",
      asset_hash: "",
      tree: "",
      seq: 0,
      leaf_id: 0,
    },
    grouping: [],
    royalty: {
      royalty_model: "creators",
      target: null,
      percent: 0,
      basis_points: 0,
      primary_sale_happened: false,
      locked: false,
    },
    creators: asset.creator ? [{ address: asset.creator, share: 100, verified: true }] : [],
    ownership: {
      frozen: false,
      delegated: false,
      delegate: null,
      ownership_model: "token",
      owner: "",
    },
    supply: null,
    mutable: asset.mintAuthority !== null,
    burnt: false,
    token_info: {
      symbol,
      ...(asset.supply !== null ? { supply: asset.supply } : {}),
      decimals: asset.decimals,
      token_program: asset.tokenProgram,
      ...(asset.mintAuthority ? { mint_authority: asset.mintAuthority } : {}),
      ...(asset.freezeAuthority ? { freeze_authority: asset.freezeAuthority } : {}),
      ...(asset.priceUsd !== null
        ? { price_info: { price_per_token: asset.priceUsd, currency: "USDC" as const } }
        : {}),
    },
    blood_forensics: {
      market_cap_usd: asset.marketCapUsd,
      holders: asset.holders,
      creator: asset.creator,
      curve: asset.curve,
      pool: asset.pool,
      bonded: asset.bonded,
      whole: asset.whole,
      mint_authority: asset.mintAuthority,
      freeze_authority: asset.freezeAuthority,
      extensions: asset.extensions,
    },
  };
}

export function formatDasAssetsByOwner(
  data: SvmTokensResponse,
  page = 1,
  limit = 100,
): { total: number; limit: number; page: number; items: DasAsset[] } {
  const safePage = Math.max(1, Math.min(1_000, Math.floor(page)));
  const safeLimit = Math.max(1, Math.min(1_000, Math.floor(limit)));
  const start = (safePage - 1) * safeLimit;
  const slice = data.tokens.slice(start, start + safeLimit);

  const items: DasAsset[] = slice.map((token) => {
    const ata =
      token.pubkey ?? deriveAssociatedTokenAddress(data.owner, token.mint, token.tokenProgram);
    const numericBalance = Number(token.amountRaw);
    return {
      interface: "FungibleToken",
      id: token.mint,
      content: {
        $schema: "https://schema.metaplex.com/nft1.0.json",
        json_uri: "",
        files: [],
        metadata: {
          name: token.name,
          symbol: token.symbol,
          description: "",
          token_standard: "Fungible",
        },
        links: {},
      },
      authorities: [],
      compression: {
        eligible: false,
        compressed: false,
        data_hash: "",
        creator_hash: "",
        asset_hash: "",
        tree: "",
        seq: 0,
        leaf_id: 0,
      },
      grouping: [],
      royalty: {
        royalty_model: "creators",
        target: null,
        percent: 0,
        basis_points: 0,
        primary_sale_happened: false,
        locked: false,
      },
      creators: [],
      ownership: {
        frozen: false,
        delegated: false,
        delegate: null,
        ownership_model: "token",
        owner: data.owner,
      },
      supply: null,
      mutable: false,
      burnt: false,
      token_info: {
        symbol: token.symbol,
        balance: Number.isSafeInteger(numericBalance) ? numericBalance : token.uiAmount,
        decimals: token.decimals,
        token_program: token.tokenProgram,
        associated_token_address: ata,
        ...(token.priceUsd !== null
          ? {
              price_info: {
                price_per_token: token.priceUsd,
                ...(token.valueUsd !== null ? { total_price: token.valueUsd } : {}),
                currency: "USDC" as const,
              },
            }
          : {}),
      },
    };
  });

  return {
    total: data.tokens.length,
    limit: safeLimit,
    page: safePage,
    items,
  };
}

// ---------------------------------------------------------------------------
// Explorer & Forensics Formatters for Standard + Blood-Native RPC Methods
// ---------------------------------------------------------------------------

export function formatSvmBlockAsRpc(
  detail: ExplorerBlockDetailData,
  transactionDetails: "full" | "signatures" | "accounts" | "none" = "full",
) {
  const { block, txs } = detail;
  const base = {
    blockHeight: block.slot,
    blockTime: block.at !== null ? Math.floor(block.at / 1000) : null,
    blockhash: block.hash ?? "",
    parentSlot: block.parent ?? Math.max(0, block.slot - 1),
    previousBlockhash: "",
    blood: {
      execUs: block.execUs,
      txCount: block.txCount,
      ran: block.ran,
      passed: block.passed,
      births: block.births,
      swaps: block.swaps,
      fundings: block.fundings,
      maskedCount: block.maskedCount,
      leader: block.leader,
      leaderName: block.leaderName,
      shreds: block.shreds,
      signatures: block.signatures,
      lateMs: block.lateMs,
    },
  };

  if (transactionDetails === "none") return base;
  if (transactionDetails === "signatures") {
    return { ...base, signatures: txs.map((t) => t.sig) };
  }
  return {
    ...base,
    transactions: txs.map((t) => ({
      meta: {
        err: t.ok ? null : { Custom: 0 },
        fee: t.fee ?? 5_000,
        ...(t.units !== null ? { computeUnitsConsumed: t.units } : {}),
      },
      transaction: {
        signatures: [t.sig],
        message: {
          accountKeys: [t.signer, t.mint].filter((k): k is string => Boolean(k)),
        },
      },
      blood: {
        kind: t.kind,
        signer: t.signer,
        mint: t.mint,
        symbol: t.symbol,
        sol: t.sol,
        usd: t.usd,
        origin: t.origin,
        masked: t.masked,
        maskKind: t.maskKind,
      },
    })),
  };
}

export function formatSvmTxAsRpc(tx: ExplorerTxDetailData) {
  return {
    slot: tx.slot,
    blockTime: tx.at !== null ? Math.floor(tx.at / 1000) : null,
    meta: {
      err: tx.ok ? null : (tx.err ?? { Custom: 0 }),
      fee: tx.fee ?? 5_000,
      ...(tx.units !== null ? { computeUnitsConsumed: tx.units } : {}),
      preBalances: [],
      postBalances: [],
      preTokenBalances: [],
      postTokenBalances: [],
      logMessages: tx.logs,
    },
    transaction: {
      signatures: [tx.sig],
      message: {
        accountKeys: [tx.signer, tx.mint, tx.program].filter((k): k is string => Boolean(k)),
      },
    },
    blood: {
      kind: tx.kind,
      signer: tx.signer,
      mint: tx.mint,
      symbol: tx.symbol,
      name: tx.name,
      sol: tx.sol,
      usd: tx.usd,
      tokens: tx.tokens,
      priceUsd: tx.priceUsd,
      origin: tx.origin,
      masked: tx.masked,
      maskKind: tx.maskKind,
      program: tx.program,
      programName: tx.programName,
      funder: tx.funder,
      funderLabel: tx.funderLabel,
    },
  };
}

export function formatFundingAncestry(data: ExplorerAddressData) {
  return {
    address: data.address,
    label: data.label,
    labelKind: data.labelKind,
    hops: data.fundingChain.length,
    fundingChain: data.fundingChain,
    fundedChildren: data.fundedChildren,
    rootFunder:
      data.fundingChain.length > 0 ? data.fundingChain[data.fundingChain.length - 1] : null,
    source: "blood-svm" as const,
  };
}

export function formatTerminalSpoofs(data: ExplorerAddressData) {
  const terminals = data.terminals.map((t) => {
    const meta = terminalMeta(t.code);
    return {
      code: t.code,
      id: meta?.id ?? "unknown",
      name: meta?.name ?? "Unknown",
      tier: meta?.tier ?? "bot",
      count: t.count,
      maskedCount: t.maskedCount,
    };
  });

  const spoofs = data.maskEvents.map((e) => {
    const realMeta = terminalMeta(e.real === ORIGIN.NONE ? ORIGIN.CUSTOM_BOT : e.real);
    const decoyMeta = terminalMeta(e.decoy);
    return {
      realCode: e.real,
      realName: realMeta?.name ?? "Custom Bot",
      decoyCode: e.decoy,
      decoyName: decoyMeta?.name ?? "Unknown",
      maskKind: e.maskKind,
      count: e.count,
      proof: maskProofShort(e.maskKind, decoyMeta?.shortName ?? "Unknown"),
    };
  });

  return {
    address: data.address,
    primaryTerminal: terminals[0] ?? null,
    terminals,
    spoofs,
    totalMaskedTrades: spoofs.reduce((sum, s) => sum + s.count, 0),
    caughtSpoofing: spoofs.length > 0,
    source: "blood-svm" as const,
  };
}

// ---------------------------------------------------------------------------
// Dependency-Injected JSON-RPC 2.0 Dispatcher (0-RPC-First)
// ---------------------------------------------------------------------------

export interface BloodRpcDeps {
  readNodeLive(): Promise<unknown>;
  fetchNodeBlockhash(): Promise<unknown>;
  fetchNodeBlockhashValid(hash: string): Promise<unknown>;
  giveToNode(wireBytes: Uint8Array<ArrayBuffer>): Promise<boolean>;
  seenByNode(signature: string): Promise<Sent | null>;
  readMarketJson(path: string, seconds: number): Promise<unknown>;
  postMarketJson?: (path: string, body: string | Uint8Array, timeoutMs?: number) => Promise<unknown>;
  readStateJson?: (path: string, seconds?: number, timeoutMs?: number) => Promise<unknown>;
  postStateJson?: (path: string, body: string | Uint8Array, timeoutMs?: number) => Promise<unknown>;
  readAbout(mint: string, options?: { skipChainRpc?: boolean }): Promise<CoinAbout | null>;
  rpcCall<T>(method: string, ...params: unknown[]): Promise<T>;
  cache: HybridStateCache;
  now?: () => number;
  jitoSendBundle?: (
    encodedTxs: readonly string[],
    encoding: JitoEncoding,
  ) => Promise<JitoSendBundleResult>;
  jitoSendTransaction?: (
    encodedTx: string,
    encoding: JitoEncoding,
    bundleOnly?: boolean,
  ) => Promise<JitoSendTxResult>;
  jitoGetBundleStatuses?: (bundleIds: readonly string[]) => Promise<JitoRpcResult>;
  jitoGetInflightBundleStatuses?: (bundleIds: readonly string[]) => Promise<JitoRpcResult>;
}

function parseDataSlice(config: Raw): { offset: number; length: number } | null {
  if (!isPlainObject(config.dataSlice)) return null;
  const offset = asNonNegInt(config.dataSlice.offset);
  const length = asNonNegInt(config.dataSlice.length);
  if (offset === null || length === null) return null;
  return { offset, length };
}

function normalizeUpstreamAccountValue(raw: unknown): RpcAccountValue | null {
  if (!isPlainObject(raw)) return null;
  const lamports = asNonNegInt(raw.lamports);
  const owner = isValidAddress(raw.owner) ? raw.owner : null;
  if (lamports === null || !owner) return null;
  let dataBase64 = "";
  if (Array.isArray(raw.data) && typeof raw.data[0] === "string") {
    dataBase64 = raw.data[0];
  } else if (typeof raw.data === "string") {
    dataBase64 = raw.data;
  }
  const space =
    asNonNegInt(raw.space) ?? (dataBase64 ? Buffer.from(dataBase64, "base64").length : 0);
  return {
    data: [dataBase64, "base64"],
    executable: raw.executable === true,
    lamports,
    owner,
    rentEpoch: asNonNegInt(raw.rentEpoch) ?? 0,
    space,
  };
}

function extractAddressParam(params: unknown, objectKeys: readonly string[]): string | null {
  if (Array.isArray(params)) {
    const first = params[0];
    if (isValidAddress(first)) return first;
    if (isPlainObject(first)) {
      for (const key of objectKeys) {
        if (isValidAddress(first[key])) return first[key] as string;
      }
    }
    return null;
  }
  if (isPlainObject(params)) {
    for (const key of objectKeys) {
      if (isValidAddress(params[key])) return params[key] as string;
    }
  }
  return null;
}

function extractRpcErrorDetails(err: unknown): { message: string; data?: unknown } {
  const message = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
  const data =
    typeof err === "object" && err !== null && "data" in err
      ? (err as { data?: unknown }).data
      : undefined;
  return { message, data };
}

export function createBloodRpcDispatcher(deps: BloodRpcDeps) {
  const now = () => (deps.now ? deps.now() : Date.now());
  const bundleSignatures = new Map<string, { signatures: string[]; submittedAt: number }>();

  function trackBundleSignatures(bundleId: string, signatures: string[]): void {
    const key = bundleId.toLowerCase();
    bundleSignatures.delete(key);
    while (bundleSignatures.size >= MAX_TRACKED_BUNDLES) {
      const oldestKey = bundleSignatures.keys().next().value;
      if (oldestKey === undefined) break;
      bundleSignatures.delete(oldestKey);
    }
    bundleSignatures.set(key, { signatures: [...signatures], submittedAt: now() });
  }

  function getTrackedBundle(
    bundleId: string,
  ): { signatures: string[]; submittedAt: number } | undefined {
    const key = bundleId.toLowerCase();
    const entry = bundleSignatures.get(key);
    if (!entry) return undefined;
    bundleSignatures.delete(key);
    bundleSignatures.set(key, entry);
    return entry;
  }

  async function currentLiveSlot(): Promise<number> {
    const live = parseNodeLiveInfo(await deps.readNodeLive().catch(() => null));
    return live?.slot ?? 0;
  }

  function seedColdAccounts(slot: number, items: readonly SeedAccountItem[]): void {
    if (items.length === 0) return;
    if (!deps.postMarketJson && !deps.postStateJson) return;
    const payload = encodeSeedBatch(slot, items);
    if (payload.byteLength <= 10) return;
    if (deps.postMarketJson) {
      void deps.postMarketJson("/market/rpc/seed", payload, 2_000).catch(() => {});
    }
    if (deps.postStateJson) {
      void deps.postStateJson("/state/seed", payload, 2_000).catch(() => {});
    }
  }

  async function fetchStateAccountsBatch(
    addresses: readonly string[],
    timeoutMs = 2_000,
  ): Promise<{ slot: number; accounts: (SvmAccountResponse | null)[] } | null> {
    if (addresses.length === 0) return { slot: 0, accounts: [] };
    if (typeof deps.postStateJson === "function") {
      const raw = await deps
        .postStateJson("/state/accounts", addresses.join("\n"), timeoutMs)
        .catch(() => null);
      if (!isPlainObject(raw) || !Array.isArray(raw.accounts) || raw.accounts.length !== addresses.length) {
        return null;
      }
      const batchSlot = asNonNegInt(raw.slot) ?? 0;
      const accounts = (raw.accounts as unknown[]).map((item) => parseSvmAccount(item, batchSlot));
      return { slot: batchSlot, accounts };
    }
    if (typeof deps.readStateJson === "function" && addresses.length <= 8) {
      const accounts = await Promise.all(
        addresses.map(async (addr) =>
          parseSvmAccount(await deps.readStateJson!(`/state/account/${addr}`, 0, timeoutMs).catch(() => null)),
        ),
      );
      let maxSlot = 0;
      for (const acc of accounts) {
        if (acc && acc.slot > maxSlot) maxSlot = acc.slot;
      }
      return { slot: maxSlot, accounts };
    }
    return null;
  }

  async function handleSimulateBundle(
    id: JsonRpcId,
    params: unknown,
  ): Promise<DispatchOutcome> {
    let rawTxs: unknown;
    let config: Raw = {};

    if (Array.isArray(params)) {
      const first = params[0];
      if (params[1] !== undefined && !isPlainObject(params[1])) {
        return {
          response: makeRpcError(
            id,
            RPC_ERR.INVALID_PARAMS,
            "Optional config parameter must be an object",
          ),
          source: "blood-svm",
          rpcCalls: 0,
        };
      }
      const secondCfg = isPlainObject(params[1]) ? params[1] : undefined;

      if (isPlainObject(first) && "encodedTransactions" in first) {
        rawTxs = first.encodedTransactions;
        config = secondCfg ? { ...first, ...secondCfg } : { ...first };
      } else if (Array.isArray(first)) {
        rawTxs = first;
        config = secondCfg ?? {};
      } else {
        return {
          response: makeRpcError(
            id,
            RPC_ERR.INVALID_PARAMS,
            "Expected [{ encodedTransactions: string[] }, config?] or [string[], config?]",
          ),
          source: "blood-svm",
          rpcCalls: 0,
        };
      }
    } else if (isPlainObject(params) && "encodedTransactions" in params) {
      rawTxs = params.encodedTransactions;
      config = params;
    } else {
      return {
        response: makeRpcError(
          id,
          RPC_ERR.INVALID_PARAMS,
          "Expected [{ encodedTransactions: string[] }, config?] or [string[], config?]",
        ),
        source: "blood-svm",
        rpcCalls: 0,
      };
    }

    if (!Array.isArray(rawTxs) || rawTxs.length === 0 || rawTxs.length > MAX_BUNDLE_TXS) {
      return {
        response: makeRpcError(
          id,
          RPC_ERR.INVALID_PARAMS,
          `Bundle must contain between 1 and ${MAX_BUNDLE_TXS} transactions`,
        ),
        source: "blood-svm",
        rpcCalls: 0,
      };
    }

    const explicitEncoding = config.encoding;
    if (
      explicitEncoding !== undefined &&
      explicitEncoding !== "base64" &&
      explicitEncoding !== "base58"
    ) {
      return {
        response: makeRpcError(
          id,
          RPC_ERR.INVALID_PARAMS,
          'Unsupported encoding: use "base64" or "base58"',
        ),
        source: "blood-svm",
        rpcCalls: 0,
      };
    }

    const wireTxs: Uint8Array<ArrayBuffer>[] = [];
    const txSignatures: (string | null)[] = [];
    for (let i = 0; i < rawTxs.length; i++) {
      const raw = rawTxs[i];
      if (typeof raw !== "string" || raw.trim().length === 0) {
        return {
          response: makeRpcError(
            id,
            RPC_ERR.INVALID_PARAMS,
            `Bundle transaction[${i}] must be a non-empty encoded string`,
          ),
          source: "blood-svm",
          rpcCalls: 0,
        };
      }
      const decoded = decodeTransactionBytes(raw, config);
      if (!decoded.ok) {
        return {
          response: makeRpcError(
            id,
            RPC_ERR.INVALID_PARAMS,
            `Bundle transaction[${i}]: ${decoded.message}`,
          ),
          source: "blood-svm",
          rpcCalls: 0,
        };
      }
      wireTxs.push(decoded.wireBytes);
      txSignatures.push(extractTxSignature(decoded.wireBytes));
    }

    if (typeof deps.postMarketJson !== "function") {
      return {
        response: makeRpcError(
          id,
          RPC_ERR.NOT_CONFIGURED,
          "Blood SVM bundle simulator not configured",
        ),
        source: "blood-svm",
        rpcCalls: 0,
      };
    }

    const wantInner = config.innerInstructions === true;
    const simPath = wantInner
      ? "/market/rpc/simulate-bundle?inner=1"
      : "/market/rpc/simulate-bundle";
    const bundlePayload = encodeSimulateBundle(wireTxs);

    let sim = parseSvmSimulateBundle(
      await deps.postMarketJson(simPath, bundlePayload, 5_000).catch(() => null),
    );
    let rpcCalls = 0;
    let hydratedFromState = false;
    let hydratedFromRpc = false;

    // 0-RPC 1.25B NVMe cold-account hydration loop (1 retry) with minimal upstream fill
    // only for keys still missing or stale on NVMe.
    if (sim && !sim.sure) {
      const neededKeys = Array.from(new Set([...sim.missing, ...sim.stale]));
      if (neededKeys.length > 0 && neededKeys.length <= 100) {
        const svmSeedItems: SeedAccountItem[] = [];
        const upstreamSeedItems: SeedAccountItem[] = [];
        let remainingKeys: string[] = neededKeys;
        let seedSlot = sim.slot;

        if (
          typeof deps.postStateJson === "function" ||
          typeof deps.readStateJson === "function"
        ) {
          const stateBatch = await fetchStateAccountsBatch(neededKeys, 2_500);
          if (stateBatch && stateBatch.accounts.length === neededKeys.length) {
            if (stateBatch.slot > seedSlot) seedSlot = stateBatch.slot;
            remainingKeys = [];
            for (let i = 0; i < neededKeys.length; i++) {
              const acc = stateBatch.accounts[i];
              if (acc && acc.known && acc.sure && !acc.stale) {
                if (acc.slot > seedSlot) seedSlot = acc.slot;
                const fullValue = acc.account ? toRpcAccountValue(acc.account) : null;
                svmSeedItems.push({ address: neededKeys[i], account: fullValue });
                deps.cache.setAccount(neededKeys[i], acc.slot || seedSlot, fullValue, now());
                hydratedFromState = true;
              } else {
                remainingKeys.push(neededKeys[i]);
              }
            }
          }
        }

        if (remainingKeys.length > 0) {
          rpcCalls += 1;
          try {
            const rpcRes = await deps.rpcCall<{
              context?: { slot?: number };
              value?: unknown[];
            }>("getMultipleAccounts", remainingKeys, {
              encoding: "base64",
              commitment: "confirmed",
            });
            hydratedFromRpc = true;
            const rpcSlot = asNonNegInt(rpcRes?.context?.slot) ?? 0;
            if (rpcSlot > seedSlot) seedSlot = rpcSlot;
            const rpcVals = Array.isArray(rpcRes?.value) ? rpcRes.value : [];
            for (let i = 0; i < remainingKeys.length; i++) {
              const address = remainingKeys[i];
              const rawVal = rpcVals[i] ?? null;
              const normalized = rawVal === null ? null : normalizeUpstreamAccountValue(rawVal);
              if (rawVal === null || normalized !== null) {
                svmSeedItems.push({ address, account: normalized });
                upstreamSeedItems.push({ address, account: normalized });
                deps.cache.setAccount(address, rpcSlot || seedSlot, normalized, now());
              }
            }
          } catch {
            // Upstream fill unavailable; proceed with whatever accounts were resolved.
          }
        }

        if (svmSeedItems.length > 0) {
          const finalSeedSlot = seedSlot > 0 ? seedSlot : await currentLiveSlot();
          if (upstreamSeedItems.length > 0 && typeof deps.postStateJson === "function") {
            const stateSeedPayload = encodeSeedBatch(finalSeedSlot, upstreamSeedItems);
            if (stateSeedPayload.byteLength > 10) {
              void deps.postStateJson("/state/seed", stateSeedPayload, 2_000).catch(() => {});
            }
          }

          const svmSeedPayload = encodeSeedBatch(finalSeedSlot, svmSeedItems);
          if (svmSeedPayload.byteLength > 10) {
            const seedRes = await deps
              .postMarketJson("/market/rpc/seed", svmSeedPayload, 2_000)
              .catch(() => null);
            if (
              seedRes !== null &&
              (!isPlainObject(seedRes) || seedRes.ok !== false) &&
              svmSeedItems.length === neededKeys.length
            ) {
              const retried = parseSvmSimulateBundle(
                await deps.postMarketJson(simPath, bundlePayload, 5_000).catch(() => null),
              );
              if (retried) sim = retried;
            }
          }
        }
      }
    }

    const source: BloodSource =
      rpcCalls > 0 || hydratedFromRpc
        ? "mixed"
        : hydratedFromState
          ? "blood-state"
          : "blood-svm";

    if (!sim) {
      return {
        response: makeRpcError(
          id,
          RPC_ERR.SERVER_ERROR,
          "Blood SVM bundle simulator unavailable",
        ),
        source,
        rpcCalls,
      };
    }

    if (!sim.sure) {
      return {
        response: makeRpcError(
          id,
          RPC_ERR.SERVER_ERROR,
          "Bundle simulation could not resolve all required account state",
        ),
        source,
        rpcCalls,
      };
    }

    return {
      response: makeRpcResult(id, {
        context: { apiVersion: "blood-svm", slot: sim.slot },
        value: {
          summary:
            sim.failedIndex === null
              ? "succeeded"
              : {
                  failed: {
                    error: {
                      TransactionFailure: [
                        sim.failedIndex,
                        sim.results[sim.failedIndex]?.err ?? "failed",
                      ],
                    },
                    txSignature: txSignatures[sim.failedIndex] ?? null,
                  },
                },
          transactionResults: sim.results.map((r) => ({
            err: r.err,
            logs: r.logs,
            unitsConsumed: r.unitsConsumed,
            returnData: r.returnData ?? null,
            innerInstructions: wantInner ? (r.innerInstructions ?? []) : null,
          })),
          totalUnitsConsumed: sim.totalUnitsConsumed,
        },
      }),
      source,
      rpcCalls,
    };
  }

  function stripConfigKey(args: readonly unknown[], cfgIdx: number, keyToStrip: string): unknown[] {
    const cfg = isPlainObject(args[cfgIdx]) ? args[cfgIdx] : undefined;
    if (!cfg || !(keyToStrip in cfg)) return [...args];
    const cleaned: Raw = {};
    for (const [k, v] of Object.entries(cfg)) {
      if (k !== keyToStrip) cleaned[k] = v;
    }
    const head = args.slice(0, cfgIdx);
    const tail = args.slice(cfgIdx + 1);
    return Object.keys(cleaned).length > 0 || tail.length > 0
      ? [...head, cleaned, ...tail]
      : [...head];
  }

  async function dispatchSingle(req: JsonRpcRequest): Promise<DispatchOutcome> {
    const { id, method, params } = req;
    const arr = Array.isArray(params) ? params : [];
    const obj = isPlainObject(params) ? params : null;

    switch (method) {
      // 1. getHealth (0 RPC)
      case "getHealth":
        return { response: makeRpcResult(id, "ok"), source: "blood-node", rpcCalls: 0 };

      // 2. getVersion (0 RPC)
      case "getVersion":
        return {
          response: makeRpcResult(id, {
            "solana-core": BLOOD_SOLANA_CORE_VERSION,
            "feature-set": 0,
            "blood-svm": true,
          }),
          source: "blood-node",
          rpcCalls: 0,
        };

      // 3. getSlot (0 RPC via Blood Node /live; RPC fallback only if unreachable)
      case "getSlot": {
        const live = parseNodeLiveInfo(await deps.readNodeLive().catch(() => null));
        if (live) {
          return { response: makeRpcResult(id, live.slot), source: "blood-node", rpcCalls: 0 };
        }
        try {
          const slot = await deps.rpcCall<number>("getSlot", ...arr);
          return { response: makeRpcResult(id, slot), source: "rpc-fallback", rpcCalls: 1 };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 4. getBlockHeight (0 RPC via anchored Blood SVM /market/rpc/epoch, fallback to Blood Node /live or RPC)
      case "getBlockHeight": {
        const cfg = isPlainObject(arr[0]) ? arr[0] : undefined;
        const bloodOnly = cfg?.bloodOnly === true;
        const wantsFinalized = cfg?.commitment === "finalized";
        const forwardArgs = stripConfigKey(arr, 0, "bloodOnly");

        if (!wantsFinalized || bloodOnly) {
          const svmEpoch = parseSvmEpoch(
            await deps.readMarketJson("/market/rpc/epoch", 1).catch(() => null),
          );
          if (svmEpoch && svmEpoch.anchored) {
            return {
              response: makeRpcResult(id, svmEpoch.blockHeight),
              source: "blood-svm",
              rpcCalls: 0,
            };
          }
          if (svmEpoch === null || bloodOnly) {
            const live = parseNodeLiveInfo(await deps.readNodeLive().catch(() => null));
            if (live) {
              return {
                response: makeRpcResult(id, live.blockHeight),
                source: "blood-node",
                rpcCalls: 0,
              };
            }
            if (bloodOnly) {
              return {
                response: makeRpcError(id, RPC_ERR.SERVER_ERROR, "Blood Node block height unavailable"),
                source: "blood-node",
                rpcCalls: 0,
              };
            }
          }
        }
        try {
          const height = await deps.rpcCall<number>("getBlockHeight", ...forwardArgs);
          return { response: makeRpcResult(id, height), source: "rpc-fallback", rpcCalls: 1 };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 4b. getEpochInfo (0 RPC via anchored Blood SVM /market/rpc/epoch for default/confirmed; finalized stays exact via RPC unless bloodOnly)
      case "getEpochInfo": {
        if (arr[0] !== undefined && !isPlainObject(arr[0])) {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.INVALID_PARAMS,
              "Optional config parameter must be an object",
            ),
            source: "blood-node",
            rpcCalls: 0,
          };
        }
        const cfg = isPlainObject(arr[0]) ? arr[0] : undefined;
        const bloodOnly = cfg?.bloodOnly === true;
        const wantsFinalized = cfg?.commitment === "finalized";

        if (!wantsFinalized || bloodOnly) {
          const svmEpoch = parseSvmEpoch(
            await deps.readMarketJson("/market/rpc/epoch", 1).catch(() => null),
          );
          if (svmEpoch && svmEpoch.anchored) {
            return {
              response: makeRpcResult(id, {
                absoluteSlot: svmEpoch.slot,
                blockHeight: svmEpoch.blockHeight,
                epoch: svmEpoch.epoch,
                slotIndex: svmEpoch.slotIndex,
                slotsInEpoch: svmEpoch.slotsInEpoch,
                transactionCount: svmEpoch.transactionCount,
              }),
              source: "blood-svm",
              rpcCalls: 0,
            };
          }
          if (bloodOnly) {
            const live = parseNodeLiveInfo(await deps.readNodeLive().catch(() => null));
            if (live) {
              const slotsInEpoch = 432_000;
              return {
                response: makeRpcResult(id, {
                  absoluteSlot: live.slot,
                  blockHeight: live.blockHeight,
                  epoch: Math.floor(live.slot / slotsInEpoch),
                  slotIndex: live.slot % slotsInEpoch,
                  slotsInEpoch,
                  transactionCount: null,
                }),
                source: "blood-node",
                rpcCalls: 0,
              };
            }
            return {
              response: makeRpcError(id, RPC_ERR.SERVER_ERROR, "Blood Node live slot unavailable"),
              source: "blood-node",
              rpcCalls: 0,
            };
          }
        }

        const forwardArgs = stripConfigKey(arr, 0, "bloodOnly");
        try {
          const epochInfo = await deps.rpcCall<unknown>("getEpochInfo", ...forwardArgs);
          return { response: makeRpcResult(id, epochInfo), source: "rpc-fallback", rpcCalls: 1 };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 5. getLatestBlockhash (0 RPC via Blood Node /blockhash + anchored Blood SVM /market/rpc/epoch blockHeight)
      case "getLatestBlockhash": {
        const [bhRaw, epochRaw] = await Promise.all([
          deps.fetchNodeBlockhash().catch(() => null),
          deps.readMarketJson("/market/rpc/epoch", 1).catch(() => null),
        ]);
        const bh = parseNodeBlockhash(bhRaw);
        if (bh) {
          const svmEpoch = parseSvmEpoch(epochRaw);
          const lastValidBlockHeight =
            svmEpoch && svmEpoch.anchored
              ? svmEpoch.blockHeight + bh.left
              : bh.lastValidBlockHeight;
          return {
            response: makeRpcResult(id, {
              context: { slot: bh.slot },
              value: {
                blockhash: bh.blockhash,
                lastValidBlockHeight,
              },
            }),
            source: "blood-node",
            rpcCalls: 0,
          };
        }
        try {
          const res = await deps.rpcCall<unknown>("getLatestBlockhash", ...arr);
          return { response: makeRpcResult(id, res), source: "rpc-fallback", rpcCalls: 1 };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 6. isBlockhashValid (0 RPC via Blood Node /blockhash/<HASH>)
      case "isBlockhashValid": {
        const hash = arr[0];
        if (!isValidBlockhash(hash)) {
          return {
            response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid blockhash parameter"),
            source: "blood-node",
            rpcCalls: 0,
          };
        }
        const check = parseNodeBlockhashValid(
          await deps.fetchNodeBlockhashValid(hash).catch(() => null),
        );
        if (check) {
          const slot = check.slot ?? (await currentLiveSlot());
          return {
            response: makeRpcResult(id, { context: { slot }, value: check.valid }),
            source: "blood-node",
            rpcCalls: 0,
          };
        }
        try {
          const res = await deps.rpcCall<unknown>("isBlockhashValid", ...arr);
          return { response: makeRpcResult(id, res), source: "rpc-fallback", rpcCalls: 1 };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 7. getRecentPrioritizationFees (0 RPC via Blood SVM /market/rpc/fees)
      case "getRecentPrioritizationFees": {
        let account: string | null = null;
        if (arr[0] !== undefined) {
          if (!Array.isArray(arr[0]) || arr[0].length > 128) {
            return {
              response: makeRpcError(
                id,
                RPC_ERR.INVALID_PARAMS,
                "params[0] must be an array of up to 128 Solana addresses",
              ),
              source: "blood-svm",
              rpcCalls: 0,
            };
          }
          for (const key of arr[0]) {
            if (!isValidAddress(key)) {
              return {
                response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid address in account list"),
                source: "blood-svm",
                rpcCalls: 0,
              };
            }
          }
          if (arr[0].length > 0) account = arr[0][0] as string;
        }

        const path = account ? `/market/rpc/fees/${account}` : "/market/rpc/fees";
        const fees = parseSvmFees(await deps.readMarketJson(path, 1).catch(() => null));
        if (fees) {
          return {
            response: makeRpcResult(id, toRecentPrioritizationFees(fees)),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        try {
          const res = await deps.rpcCall<unknown>("getRecentPrioritizationFees", ...arr);
          return { response: makeRpcResult(id, res), source: "rpc-fallback", rpcCalls: 1 };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 8. getPriorityFeeEstimate (Helius-compatible, 0 RPC via Blood SVM /market/rpc/fees)
      case "getPriorityFeeEstimate": {
        const cfg: Raw = isPlainObject(arr[0]) ? arr[0] : obj ?? {};
        const nestedOptions = isPlainObject(cfg.options) ? cfg.options : {};
        const priorityLevel =
          typeof cfg.priorityLevel === "string"
            ? cfg.priorityLevel
            : typeof nestedOptions.priorityLevel === "string"
              ? nestedOptions.priorityLevel
              : undefined;

        let account: string | null = null;
        if (Array.isArray(cfg.accountKeys)) {
          for (const key of cfg.accountKeys) {
            if (!isValidAddress(key)) {
              return {
                response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid address in accountKeys"),
                source: "blood-svm",
                rpcCalls: 0,
              };
            }
          }
          if (cfg.accountKeys.length > 0) account = cfg.accountKeys[0] as string;
        } else if (cfg.account !== undefined) {
          if (!isValidAddress(cfg.account)) {
            return {
              response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid account address"),
              source: "blood-svm",
              rpcCalls: 0,
            };
          }
          account = cfg.account;
        }

        const path = account ? `/market/rpc/fees/${account}` : "/market/rpc/fees";
        const fees = parseSvmFees(await deps.readMarketJson(path, 1).catch(() => null));
        if (fees) {
          return {
            response: makeRpcResult(id, toPriorityFeeEstimate(fees, priorityLevel, "blood-svm")),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }

        try {
          const rpcRows = await deps.rpcCall<unknown>(
            "getRecentPrioritizationFees",
            ...(account ? [[account]] : []),
          );
          const slot = await currentLiveSlot();
          const fallbackFees = normalizeRpcPriorityFees(rpcRows, slot, account);
          return {
            response: makeRpcResult(
              id,
              toPriorityFeeEstimate(fallbackFees, priorityLevel, "rpc-fallback"),
            ),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 9. sendTransaction — GENERAL SOLANA WRITE PATH via Blood Node QUIC + TLS 1.3 courier & optional Jito Block Engine
      case "sendTransaction": {
        const decoded = decodeSignedTransaction(arr[0], arr[1]);
        if (!decoded.ok) {
          return {
            response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, decoded.message),
            source: "blood-quic",
            rpcCalls: 0,
          };
        }
        const tx = decoded.tx;
        const rawEncoded = tx.encoding === "base64" ? tx.base64 : (arr[0] as string).trim();

        // MEV-protected bundle-only path: route exclusively to Jito Block Engine, NEVER leak to QUIC or public RPC.
        if (tx.bundleOnly === true) {
          if (typeof deps.jitoSendTransaction !== "function") {
            return {
              response: makeRpcError(
                id,
                RPC_ERR.NOT_CONFIGURED,
                "Jito bundle relay not configured",
              ),
              source: "blood-jito",
              rpcCalls: 0,
            };
          }
          try {
            const jitoRes = await deps.jitoSendTransaction(rawEncoded, tx.encoding, true);
            if (jitoRes.ok) {
              if (jitoRes.bundleId && isValidJitoBundleId(jitoRes.bundleId)) {
                trackBundleSignatures(jitoRes.bundleId, [tx.signature]);
              }
              return {
                response: makeRpcResult(
                  id,
                  isValidSignature(jitoRes.signature) ? jitoRes.signature : tx.signature,
                ),
                source: "blood-jito",
                rpcCalls: 0,
              };
            }
            return {
              response: makeRpcError(
                id,
                typeof jitoRes.code === "number" && Number.isFinite(jitoRes.code)
                  ? jitoRes.code
                  : RPC_ERR.SEND_ERROR,
                sanitizeErrorMessage(jitoRes.message, "Jito bundle-only transaction rejected"),
              ),
              source: "blood-jito",
              rpcCalls: 0,
            };
          } catch (err) {
            const info = extractRpcErrorDetails(err);
            return {
              response: makeRpcError(id, RPC_ERR.SEND_ERROR, info.message),
              source: "blood-jito",
              rpcCalls: 0,
            };
          }
        }

        // Dual-rail fan-out: race Blood QUIC courier AND Jito Block Engine in parallel at 0 RPC.
        if (tx.jito === true && typeof deps.jitoSendTransaction === "function") {
          const quicPromise = deps.giveToNode(tx.wireBytes).catch(() => false);
          const jitoPromise = deps
            .jitoSendTransaction(rawEncoded, tx.encoding, false)
            .catch(() => ({ ok: false as const, code: RPC_ERR.SEND_ERROR, message: "Jito send failed" }));

          const winner = await new Promise<
            | { ok: true; source: "blood-jito" | "blood-quic"; signature: string }
            | { ok: false }
          >((resolve) => {
            let settled = false;
            let remaining = 2;

            const finishFail = () => {
              remaining--;
              if (!settled && remaining === 0) {
                settled = true;
                resolve({ ok: false });
              }
            };

            void jitoPromise.then(
              (res) => {
                if (!settled && res.ok) {
                  settled = true;
                  resolve({
                    ok: true,
                    source: "blood-jito",
                    signature: isValidSignature(res.signature) ? res.signature : tx.signature,
                  });
                  return;
                }
                finishFail();
              },
              () => finishFail(),
            );

            void quicPromise.then(
              (accepted) => {
                if (!settled && accepted) {
                  settled = true;
                  resolve({
                    ok: true,
                    source: "blood-quic",
                    signature: tx.signature,
                  });
                  return;
                }
                finishFail();
              },
              () => finishFail(),
            );
          });

          if (winner.ok) {
            return {
              response: makeRpcResult(id, winner.signature),
              source: winner.source,
              rpcCalls: 0,
            };
          }
        } else {
          const accepted = await deps.giveToNode(tx.wireBytes).catch(() => false);
          if (accepted) {
            return {
              response: makeRpcResult(id, tx.signature),
              source: "blood-quic",
              rpcCalls: 0,
            };
          }
        }

        if (tx.bloodOnly) {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.SEND_ERROR,
              "Blood Node QUIC courier did not accept the transaction",
            ),
            source: "blood-quic",
            rpcCalls: 0,
          };
        }

        try {
          // Only standard Solana RPC options are forwarded; bloodOnly, jito, and bundleOnly are stripped.
          const rpcCfg: Raw = {
            encoding: "base64",
            skipPreflight: tx.skipPreflight ?? false,
            preflightCommitment: tx.preflightCommitment ?? "confirmed",
            ...(tx.maxRetries !== undefined ? { maxRetries: tx.maxRetries } : {}),
            ...(tx.minContextSlot !== undefined ? { minContextSlot: tx.minContextSlot } : {}),
          };
          const rpcSig = await deps.rpcCall<string>("sendTransaction", tx.base64, rpcCfg);
          return {
            response: makeRpcResult(id, isValidSignature(rpcSig) ? rpcSig : tx.signature),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SEND_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 9b. simulateTransaction (Blood SVM POST /market/rpc/simulate FIRST -> NVMe hydrate & 1 retry -> 0 RPC when sure, clean fallback to RPC)
      case "simulateTransaction": {
        if (typeof arr[0] !== "string" || arr[0].trim().length === 0) {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.INVALID_PARAMS,
              "Transaction must be a non-empty encoded string",
            ),
            source: "blood-node",
            rpcCalls: 0,
          };
        }
        if (arr[1] !== undefined && !isPlainObject(arr[1])) {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.INVALID_PARAMS,
              "Optional config parameter must be an object",
            ),
            source: "blood-node",
            rpcCalls: 0,
          };
        }

        const config = isPlainObject(arr[1]) ? arr[1] : {};
        const wantInner = config.innerInstructions === true;
        const canUseLocalSvm =
          typeof deps.postMarketJson === "function" &&
          config.sigVerify !== true &&
          config.replaceRecentBlockhash !== false &&
          !isPlainObject(config.accounts);

        if (canUseLocalSvm) {
          const decoded = decodeTransactionBytes(arr[0], config);
          if (decoded.ok) {
            const path = wantInner ? "/market/rpc/simulate?inner=1" : "/market/rpc/simulate";
            let svmSim = parseSvmSimulate(
              await deps.postMarketJson!(path, decoded.wireBytes, 3_500).catch(() => null),
            );

            // Level 3 NVMe cold-wallet hydration: if Blood SVM missed accounts, fetch them from Blood State NVMe
            // (0 external RPC), seed them into Blood SVM via binary batch, and retry simulation ONCE.
            if (
              svmSim &&
              !svmSim.sure &&
              (typeof deps.postStateJson === "function" || typeof deps.readStateJson === "function")
            ) {
              const neededKeys = Array.from(new Set([...svmSim.missing, ...svmSim.stale]));
              if (neededKeys.length > 0 && neededKeys.length <= 100) {
                const stateBatch = await fetchStateAccountsBatch(neededKeys);
                if (stateBatch && stateBatch.accounts.length === neededKeys.length) {
                  const seedItems: SeedAccountItem[] = [];
                  let allSure = true;
                  for (let i = 0; i < neededKeys.length; i++) {
                    const acc = stateBatch.accounts[i];
                    if (!acc || !acc.known || !acc.sure || acc.stale) {
                      allSure = false;
                      break;
                    }
                    seedItems.push({
                      address: neededKeys[i],
                      account: acc.account ? toRpcAccountValue(acc.account) : null,
                    });
                  }
                  if (allSure && seedItems.length === neededKeys.length) {
                    const seedSlot =
                      stateBatch.slot > 0
                        ? stateBatch.slot
                        : svmSim.slot > 0
                          ? svmSim.slot
                          : await currentLiveSlot();
                    const seedPayload = encodeSeedBatch(seedSlot, seedItems);
                    if (seedPayload.byteLength > 10) {
                      const seedRes = await deps
                        .postMarketJson!("/market/rpc/seed", seedPayload, 2_000)
                        .catch(() => null);
                      if (seedRes !== null && (!isPlainObject(seedRes) || seedRes.ok !== false)) {
                        const retried = parseSvmSimulate(
                          await deps.postMarketJson!(path, decoded.wireBytes, 3_500).catch(() => null),
                        );
                        if (retried) svmSim = retried;
                      }
                    }
                  }
                }
              }
            }

            if (svmSim && svmSim.sure) {
              return {
                response: makeRpcResult(id, {
                  context: { slot: svmSim.slot },
                  value: {
                    err: svmSim.err,
                    logs: svmSim.logs,
                    accounts: null,
                    unitsConsumed: svmSim.unitsConsumed,
                    returnData: svmSim.returnData,
                    loadedAccountsDataSize: svmSim.loadedAccountsDataSize,
                    ...(wantInner ? { innerInstructions: svmSim.innerInstructions } : {}),
                  },
                }),
                source: "blood-svm",
                rpcCalls: 0,
              };
            }
          }
        }

        try {
          const sim = await deps.rpcCall<unknown>("simulateTransaction", ...arr);
          return { response: makeRpcResult(id, sim), source: "rpc-fallback", rpcCalls: 1 };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 10. getSignatureStatuses (Blood SVM POST /market/rpc/statuses -> Blood Node /sent -> Blood State NVMe POST /state/statuses -> single RPC fill)
      case "getSignatureStatuses": {
        const sigs = arr[0];
        if (!Array.isArray(sigs) || sigs.length === 0 || sigs.length > 256) {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.INVALID_PARAMS,
              "params[0] must be an array of 1 to 256 transaction signatures",
            ),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        for (const sig of sigs) {
          if (!isValidSignature(sig)) {
            return {
              response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid transaction signature"),
              source: "blood-svm",
              rpcCalls: 0,
            };
          }
        }
        const config = isPlainObject(arr[1]) ? arr[1] : undefined;

        const results: unknown[] = new Array(sigs.length).fill(null);
        let unresolvedAfterHot: number[] = [];
        const sources: BloodSource[] = [];
        let maxSlot = 0;

        if (typeof deps.postMarketJson === "function") {
          const batchRaw = await deps
            .postMarketJson("/market/rpc/statuses", (sigs as string[]).join("\n"), 2_000)
            .catch(() => null);
          const parsedBatch = parseSvmStatusesBatch(batchRaw, sigs.length);
          if (parsedBatch && parsedBatch.slot > maxSlot) maxSlot = parsedBatch.slot;

          const unresolvedIndices: number[] = [];
          for (let idx = 0; idx < sigs.length; idx++) {
            const entry = parsedBatch?.statuses[idx] ?? null;
            if (entry) {
              if (entry.slot > maxSlot) maxSlot = entry.slot;
              const errVal = entry.ok ? null : (entry.err ?? { Custom: 0 });
              results[idx] = {
                slot: entry.slot,
                confirmations: null,
                err: errVal,
                status: entry.ok ? { Ok: null } : { Err: errVal },
                confirmationStatus: "confirmed",
              };
              sources.push("blood-svm");
            } else {
              unresolvedIndices.push(idx);
            }
          }

          if (unresolvedIndices.length > 0 && unresolvedIndices.length <= 8) {
            await Promise.all(
              unresolvedIndices.map(async (idx) => {
                const sent = await deps.seenByNode(sigs[idx] as string).catch(() => null);
                if (sent && sent.slot !== undefined) {
                  if (sent.slot > maxSlot) maxSlot = sent.slot;
                  results[idx] = {
                    slot: sent.slot,
                    confirmations: null,
                    err: null,
                    status: { Ok: null },
                    confirmationStatus: "confirmed",
                  };
                  sources.push("blood-node");
                  return;
                }
                unresolvedAfterHot.push(idx);
              }),
            );
          } else {
            unresolvedAfterHot = unresolvedIndices;
          }
        } else {
          await Promise.all(
            sigs.map(async (sig, idx) => {
              const [sent, svmRaw] = await Promise.all([
                deps.seenByNode(sig as string).catch(() => null),
                deps.readMarketJson(`/market/explorer/tx/${sig}`, 5).catch(() => null),
              ]);

              const svmTx = parseSvmTx(svmRaw);
              if (svmTx && svmTx.slot !== null) {
                if (svmTx.slot > maxSlot) maxSlot = svmTx.slot;
                const errVal = svmTx.ok ? null : (svmTx.err ?? { Custom: 0 });
                results[idx] = {
                  slot: svmTx.slot,
                  confirmations: null,
                  err: errVal,
                  status: svmTx.ok ? { Ok: null } : { Err: errVal },
                  confirmationStatus: "confirmed",
                };
                sources.push("blood-svm");
                return;
              }

              if (sent && sent.slot !== undefined) {
                if (sent.slot > maxSlot) maxSlot = sent.slot;
                results[idx] = {
                  slot: sent.slot,
                  confirmations: null,
                  err: null,
                  status: { Ok: null },
                  confirmationStatus: "confirmed",
                };
                sources.push("blood-node");
                return;
              }

              unresolvedAfterHot.push(idx);
            }),
          );
        }

        // Preserve deterministic ordering after parallel seenByNode checks.
        unresolvedAfterHot.sort((a, b) => a - b);

        // Tier 3: Blood State NVMe batch POST /state/statuses for any sigs not found in Blood SVM / Blood Node.
        const missingIndices: number[] = [];
        if (unresolvedAfterHot.length > 0 && typeof deps.postStateJson === "function") {
          const checkSigs = unresolvedAfterHot.map((idx) => sigs[idx] as string);
          const stateRaw = await deps
            .postStateJson("/state/statuses", checkSigs.join("\n"), 2_000)
            .catch(() => null);
          const parsedState = parseStateStatusesBatch(stateRaw, unresolvedAfterHot.length);
          if (parsedState && parsedState.slot > maxSlot) maxSlot = parsedState.slot;

          for (let i = 0; i < unresolvedAfterHot.length; i++) {
            const idx = unresolvedAfterHot[i];
            const entry = parsedState?.statuses[i] ?? null;
            if (entry) {
              if (entry.slot > maxSlot) maxSlot = entry.slot;
              results[idx] = {
                slot: entry.slot,
                confirmations: null,
                err: entry.err,
                status: entry.err === null ? { Ok: null } : { Err: entry.err },
                confirmationStatus: entry.confirmationStatus,
              };
              sources.push("blood-state");
            } else {
              missingIndices.push(idx);
            }
          }
        } else {
          for (const idx of unresolvedAfterHot) missingIndices.push(idx);
        }

        let rpcCalls = 0;
        if (missingIndices.length > 0) {
          const missingSigs = missingIndices.map((idx) => sigs[idx] as string);
          try {
            const rpcRes = await deps.rpcCall<{
              context?: { slot?: number };
              value?: unknown[];
            }>("getSignatureStatuses", missingSigs, ...(config ? [config] : []));
            rpcCalls = 1;
            sources.push("rpc-fallback");
            const rpcSlot = asPosInt(rpcRes?.context?.slot);
            if (rpcSlot !== null && rpcSlot > maxSlot) maxSlot = rpcSlot;
            const rpcValues = Array.isArray(rpcRes?.value) ? rpcRes.value : [];
            for (let i = 0; i < missingIndices.length; i++) {
              results[missingIndices[i]] = rpcValues[i] ?? null;
            }
          } catch (err) {
            if (sources.length === 0) {
              const info = extractRpcErrorDetails(err);
              return {
                response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
                source: "rpc-fallback",
                rpcCalls: 1,
              };
            }
          }
        }

        if (maxSlot === 0) maxSlot = await currentLiveSlot();
        return {
          response: makeRpcResult(id, { context: { slot: maxSlot }, value: results }),
          source: mergeBloodSources(sources),
          rpcCalls,
        };
      }

      // 10b. getSignaturesForAddress (Blood State NVMe GET /state/signatures/:address when complete or contiguous tip satisfies limit, else RPC)
      case "getSignaturesForAddress": {
        const address = arr[0];
        if (!isValidAddress(address)) {
          return {
            response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid Solana address"),
            source: "blood-node",
            rpcCalls: 0,
          };
        }
        if (arr[1] !== undefined) {
          if (!isPlainObject(arr[1])) {
            return {
              response: makeRpcError(
                id,
                RPC_ERR.INVALID_PARAMS,
                "Optional config parameter must be an object",
              ),
              source: "blood-node",
              rpcCalls: 0,
            };
          }
          const limit = arr[1].limit;
          if (
            limit !== undefined &&
            (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 1_000)
          ) {
            return {
              response: makeRpcError(
                id,
                RPC_ERR.INVALID_PARAMS,
                "limit must be a positive integer <= 1000",
              ),
              source: "blood-node",
              rpcCalls: 0,
            };
          }
        }

        const cfg = isPlainObject(arr[1]) ? arr[1] : {};
        const requestedLimit = typeof cfg.limit === "number" ? cfg.limit : 1_000;
        const hasBefore = cfg.before !== undefined && cfg.before !== null;
        const hasUntil = cfg.until !== undefined && cfg.until !== null;
        const beforeSig = typeof cfg.before === "string" && isValidSignature(cfg.before) ? cfg.before : undefined;
        const untilSig = typeof cfg.until === "string" && isValidSignature(cfg.until) ? cfg.until : undefined;
        const bloodOnly = cfg.bloodOnly === true;
        const wantsFinalized = cfg.commitment === "finalized";

        const canQueryState =
          typeof deps.readStateJson === "function" &&
          (!wantsFinalized || bloodOnly) &&
          (!hasBefore || beforeSig !== undefined) &&
          (!hasUntil || untilSig !== undefined);

        if (canQueryState) {
          const qs = new URLSearchParams({ limit: String(requestedLimit) });
          if (beforeSig) qs.set("before", beforeSig);
          if (untilSig) qs.set("until", untilSig);
          const stateSigs = parseStateSignatures(
            await deps
              .readStateJson!(`/state/signatures/${address}?${qs.toString()}`, 1, 2_000)
              .catch(() => null),
          );
          if (stateSigs) {
            const hasFullContiguousTip =
              !hasBefore && stateSigs.signatures.length >= requestedLimit;
            if (stateSigs.complete || hasFullContiguousTip || bloodOnly) {
              return {
                response: makeRpcResult(id, stateSigs.signatures.slice(0, requestedLimit)),
                source: "blood-state",
                rpcCalls: 0,
              };
            }
          }
        }

        const forwardArgs = stripConfigKey(arr, 1, "bloodOnly");
        try {
          const sigs = await deps.rpcCall<unknown>("getSignaturesForAddress", ...forwardArgs);
          return { response: makeRpcResult(id, sigs), source: "rpc-fallback", rpcCalls: 1 };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 11. getBalance (3-Tier Level 3: Blood SVM RAM -> Blood State NVMe -> LRU Cache -> RPC + dual write-through seed)
      case "getBalance": {
        const address = arr[0];
        if (!isValidAddress(address)) {
          return {
            response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid Solana address"),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }

        const svmBal = parseSvmBalance(
          await deps.readMarketJson(`/market/rpc/balance/${address}`, 1).catch(() => null),
        );
        if (svmBal && svmBal.known && svmBal.sure && !svmBal.stale) {
          deps.cache.setBalance(address, svmBal.slot, svmBal.lamports, now());
          return {
            response: makeRpcResult(id, {
              context: { slot: svmBal.slot },
              value: svmBal.lamports,
            }),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }

        const stateBatch = await fetchStateAccountsBatch([address]);
        const stateAcc = stateBatch?.accounts[0] ?? null;
        if (stateAcc && stateAcc.known && stateAcc.sure && !stateAcc.stale) {
          const fullValue = stateAcc.account ? toRpcAccountValue(stateAcc.account) : null;
          const lamports = fullValue?.lamports ?? 0;
          deps.cache.setAccount(address, stateAcc.slot, fullValue, now());
          return {
            response: makeRpcResult(id, {
              context: { slot: stateAcc.slot },
              value: lamports,
            }),
            source: "blood-state",
            rpcCalls: 0,
          };
        }

        const cached = deps.cache.getBalance(address, now());
        if (cached) {
          return {
            response: makeRpcResult(id, {
              context: { slot: cached.slot },
              value: cached.lamports,
            }),
            source: "blood-hybrid-cache",
            rpcCalls: 0,
          };
        }

        try {
          const rpcRes = await deps.rpcCall<{ context?: { slot?: number }; value?: number }>(
            "getBalance",
            ...arr,
          );
          const slot = asNonNegInt(rpcRes?.context?.slot) ?? (await currentLiveSlot());
          const lamports = asNonNegInt(rpcRes?.value) ?? 0;
          deps.cache.setBalance(address, slot, lamports, now());
          if (lamports === 0) {
            seedColdAccounts(slot, [{ address, account: null }]);
          } else if (!svmBal?.known && isOnCurveAddress(address)) {
            seedColdAccounts(slot, [
              {
                address,
                account: {
                  data: ["", "base64"],
                  executable: false,
                  lamports,
                  owner: SYSTEM_PROGRAM_ID,
                  rentEpoch: 0,
                  space: 0,
                },
              },
            ]);
          }
          return {
            response: makeRpcResult(id, { context: { slot }, value: lamports }),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 12a. getAccountInfo (3-Tier Level 3: Blood SVM RAM -> Blood State NVMe -> LRU Cache -> RPC + dual write-through seed)
      case "getAccountInfo": {
        const address = arr[0];
        if (!isValidAddress(address)) {
          return {
            response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid Solana address"),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        const config = isPlainObject(arr[1]) ? arr[1] : {};
        const encoding = config.encoding;
        const canUseBase64FastPath = encoding === undefined || encoding === "base64";
        const dataSlice = parseDataSlice(config);

        if (canUseBase64FastPath) {
          const svmAcc = parseSvmAccount(
            await deps.readMarketJson(`/market/rpc/account/${address}`, 1).catch(() => null),
          );
          if (svmAcc && svmAcc.known && svmAcc.sure && !svmAcc.stale) {
            const fullValue = svmAcc.account ? toRpcAccountValue(svmAcc.account) : null;
            deps.cache.setAccount(address, svmAcc.slot, fullValue, now());
            return {
              response: makeRpcResult(id, {
                context: { slot: svmAcc.slot },
                value: fullValue ? toRpcAccountValue(fullValue, dataSlice) : null,
              }),
              source: "blood-svm",
              rpcCalls: 0,
            };
          }

          const stateBatch = await fetchStateAccountsBatch([address]);
          const stateAcc = stateBatch?.accounts[0] ?? null;
          if (stateAcc && stateAcc.known && stateAcc.sure && !stateAcc.stale) {
            const fullValue = stateAcc.account ? toRpcAccountValue(stateAcc.account) : null;
            deps.cache.setAccount(address, stateAcc.slot, fullValue, now());
            return {
              response: makeRpcResult(id, {
                context: { slot: stateAcc.slot },
                value: fullValue ? toRpcAccountValue(fullValue, dataSlice) : null,
              }),
              source: "blood-state",
              rpcCalls: 0,
            };
          }

          const cached = deps.cache.getAccount(address, now());
          if (cached) {
            return {
              response: makeRpcResult(id, {
                context: { slot: cached.slot },
                value: cached.value ? toRpcAccountValue(cached.value, dataSlice) : null,
              }),
              source: "blood-hybrid-cache",
              rpcCalls: 0,
            };
          }
        }

        try {
          const rpcRes = await deps.rpcCall<{ context?: { slot?: number }; value?: unknown }>(
            "getAccountInfo",
            ...arr,
          );
          if (canUseBase64FastPath && !dataSlice) {
            const slot = asNonNegInt(rpcRes?.context?.slot) ?? (await currentLiveSlot());
            const normalized =
              rpcRes?.value === null ? null : normalizeUpstreamAccountValue(rpcRes?.value);
            if (rpcRes?.value === null || normalized !== null) {
              deps.cache.setAccount(address, slot, normalized, now());
              seedColdAccounts(slot, [{ address, account: normalized }]);
            }
          }
          return { response: makeRpcResult(id, rpcRes), source: "rpc-fallback", rpcCalls: 1 };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 12b. getMultipleAccounts (3-Tier Level 3: Blood SVM RAM -> Blood State NVMe batch POST /state/accounts -> LRU -> RPC + dual seed)
      case "getMultipleAccounts": {
        const keys = arr[0];
        if (!Array.isArray(keys) || keys.length > 100) {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.INVALID_PARAMS,
              "params[0] must be an array of up to 100 Solana addresses",
            ),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        for (const key of keys) {
          if (!isValidAddress(key)) {
            return {
              response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid Solana address in list"),
              source: "blood-svm",
              rpcCalls: 0,
            };
          }
        }

        if (keys.length === 0) {
          const slot = await currentLiveSlot();
          return {
            response: makeRpcResult(id, { context: { slot }, value: [] }),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }

        const config = isPlainObject(arr[1]) ? arr[1] : {};
        const noCache = config.noCache === true;
        const encoding = config.encoding;
        const canUseBase64FastPath = encoding === undefined || encoding === "base64";
        const dataSlice = parseDataSlice(config);

        const forwardConfig: Raw = {};
        for (const [k, v] of Object.entries(config)) {
          if (k !== "noCache") forwardConfig[k] = v;
        }
        const hasForwardConfig = Object.keys(forwardConfig).length > 0;

        if (!canUseBase64FastPath) {
          try {
            const forwardArgs = hasForwardConfig
              ? [keys, forwardConfig, ...arr.slice(2)]
              : [keys, ...arr.slice(2)];
            const rpcRes = await deps.rpcCall<unknown>("getMultipleAccounts", ...forwardArgs);
            return { response: makeRpcResult(id, rpcRes), source: "rpc-fallback", rpcCalls: 1 };
          } catch (err) {
            const info = extractRpcErrorDetails(err);
            return {
              response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
              source: "rpc-fallback",
              rpcCalls: 1,
            };
          }
        }

        const values: (RpcAccountValue | null)[] = new Array(keys.length).fill(null);
        const svmMissingIndices: number[] = [];
        const sources: BloodSource[] = [];
        let maxSlot = 0;

        if (typeof deps.postMarketJson === "function") {
          const batchRaw = await deps
            .postMarketJson("/market/rpc/accounts", (keys as string[]).join("\n"), 2_500)
            .catch(() => null);
          const validBatch =
            isPlainObject(batchRaw) &&
            Array.isArray(batchRaw.accounts) &&
            batchRaw.accounts.length === keys.length;
          const batchSlot = validBatch ? asNonNegInt(batchRaw.slot) ?? 0 : 0;
          const batchAccounts = validBatch ? (batchRaw.accounts as unknown[]) : null;
          if (batchSlot > maxSlot) maxSlot = batchSlot;

          for (let idx = 0; idx < keys.length; idx++) {
            const address = keys[idx] as string;
            const svmAcc = batchAccounts ? parseSvmAccount(batchAccounts[idx], batchSlot) : null;
            if (svmAcc && svmAcc.known && svmAcc.sure && !svmAcc.stale) {
              if (svmAcc.slot > maxSlot) maxSlot = svmAcc.slot;
              const fullValue = svmAcc.account ? toRpcAccountValue(svmAcc.account) : null;
              deps.cache.setAccount(address, svmAcc.slot, fullValue, now());
              values[idx] = fullValue ? toRpcAccountValue(fullValue, dataSlice) : null;
              sources.push("blood-svm");
              continue;
            }
            svmMissingIndices.push(idx);
          }
        } else {
          await Promise.all(
            keys.map(async (addr, idx) => {
              const address = addr as string;
              const svmAcc = parseSvmAccount(
                await deps.readMarketJson(`/market/rpc/account/${address}`, 1).catch(() => null),
              );
              if (svmAcc && svmAcc.known && svmAcc.sure && !svmAcc.stale) {
                if (svmAcc.slot > maxSlot) maxSlot = svmAcc.slot;
                const fullValue = svmAcc.account ? toRpcAccountValue(svmAcc.account) : null;
                deps.cache.setAccount(address, svmAcc.slot, fullValue, now());
                values[idx] = fullValue ? toRpcAccountValue(fullValue, dataSlice) : null;
                sources.push("blood-svm");
                return;
              }
              svmMissingIndices.push(idx);
            }),
          );
          svmMissingIndices.sort((a, b) => a - b);
        }

        // Tier 2: Batch-check Blood State NVMe (POST /state/accounts) for all keys missing/unsure/stale in Blood SVM.
        let afterStateMissingIndices: number[] = svmMissingIndices;
        if (
          svmMissingIndices.length > 0 &&
          (typeof deps.postStateJson === "function" || typeof deps.readStateJson === "function")
        ) {
          const stateKeys = svmMissingIndices.map((idx) => keys[idx] as string);
          const stateBatch = await fetchStateAccountsBatch(stateKeys);
          if (stateBatch && stateBatch.accounts.length === svmMissingIndices.length) {
            if (stateBatch.slot > maxSlot) maxSlot = stateBatch.slot;
            afterStateMissingIndices = [];
            for (let i = 0; i < svmMissingIndices.length; i++) {
              const idx = svmMissingIndices[i];
              const address = keys[idx] as string;
              const stateAcc = stateBatch.accounts[i];
              if (stateAcc && stateAcc.known && stateAcc.sure && !stateAcc.stale) {
                if (stateAcc.slot > maxSlot) maxSlot = stateAcc.slot;
                const fullValue = stateAcc.account ? toRpcAccountValue(stateAcc.account) : null;
                deps.cache.setAccount(address, stateAcc.slot, fullValue, now());
                values[idx] = fullValue ? toRpcAccountValue(fullValue, dataSlice) : null;
                sources.push("blood-state");
                continue;
              }
              afterStateMissingIndices.push(idx);
            }
          }
        }

        // Tier 3: Bounded Hybrid LRU cache for keys still missing after both Blood SVM & Blood State NVMe.
        const missingIndices: number[] = [];
        for (const idx of afterStateMissingIndices) {
          const address = keys[idx] as string;
          if (!noCache) {
            const cached = deps.cache.getAccount(address, now());
            if (cached) {
              if (cached.slot > maxSlot) maxSlot = cached.slot;
              values[idx] = cached.value ? toRpcAccountValue(cached.value, dataSlice) : null;
              sources.push("blood-hybrid-cache");
              continue;
            }
          }
          missingIndices.push(idx);
        }

        let rpcCalls = 0;
        if (missingIndices.length > 0) {
          const missingKeys = missingIndices.map((idx) => keys[idx] as string);
          try {
            const rpcCfg: Raw = { ...forwardConfig, encoding: "base64" };
            const rpcRes = await deps.rpcCall<{
              context?: { slot?: number };
              value?: unknown[];
            }>("getMultipleAccounts", missingKeys, rpcCfg);
            rpcCalls = 1;
            sources.push("rpc-fallback");
            const rpcSlot = asNonNegInt(rpcRes?.context?.slot) ?? 0;
            if (rpcSlot > maxSlot) maxSlot = rpcSlot;
            const rpcVals = Array.isArray(rpcRes?.value) ? rpcRes.value : [];
            const seededItems: SeedAccountItem[] = [];
            for (let i = 0; i < missingIndices.length; i++) {
              const idx = missingIndices[i];
              const address = keys[idx] as string;
              const rawVal = rpcVals[i] ?? null;
              const normalized = rawVal === null ? null : normalizeUpstreamAccountValue(rawVal);
              if (!dataSlice && (rawVal === null || normalized !== null)) {
                deps.cache.setAccount(address, rpcSlot, normalized, now());
                seededItems.push({ address, account: normalized });
              }
              values[idx] = normalized;
            }
            if (seededItems.length > 0) {
              const seedSlot =
                rpcSlot > 0 ? rpcSlot : maxSlot > 0 ? maxSlot : await currentLiveSlot();
              seedColdAccounts(seedSlot, seededItems);
            }
          } catch (err) {
            const info = extractRpcErrorDetails(err);
            return {
              response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
              source: "rpc-fallback",
              rpcCalls: 1,
            };
          }
        }

        if (maxSlot === 0) maxSlot = await currentLiveSlot();
        return {
          response: makeRpcResult(id, { context: { slot: maxSlot }, value: values }),
          source: mergeBloodSources(sources),
          rpcCalls,
        };
      }

      // 13. getTokenAccountsByOwner (Blood State NVMe GET /state/tokens/:owner when complete -> Blood SVM -> RPC fallback)
      case "getTokenAccountsByOwner": {
        const owner = arr[0];
        const filterRaw = arr[1];
        if (!isValidAddress(owner) || !isPlainObject(filterRaw)) {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.INVALID_PARAMS,
              "Expected [ownerAddress, { mint } | { programId }, config?]",
            ),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }

        const mintFilter = filterRaw.mint !== undefined ? filterRaw.mint : undefined;
        const programFilter = filterRaw.programId !== undefined ? filterRaw.programId : undefined;
        if ((mintFilter === undefined && programFilter === undefined) || (mintFilter !== undefined && programFilter !== undefined)) {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.INVALID_PARAMS,
              "Filter must specify exactly one of mint or programId",
            ),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        if (mintFilter !== undefined && !isValidAddress(mintFilter)) {
          return {
            response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid mint filter address"),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        if (programFilter !== undefined && !isValidAddress(programFilter)) {
          return {
            response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid programId filter address"),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }

        const config = isPlainObject(arr[2]) ? arr[2] : {};
        const bloodOnly = config.bloodOnly === true;
        const dataSlice = parseDataSlice(config);
        const encoding =
          config.encoding === "jsonParsed"
            ? "jsonParsed"
            : config.encoding === undefined || config.encoding === "base64"
              ? "base64"
              : null;

        // Level 3 NVMe full owner_tokens index: when snapshot is loaded & live-updated (`complete: true`),
        // serve ALL SPL & Token-2022 accounts directly at 0 RPC!
        if (encoding !== null && typeof deps.readStateJson === "function") {
          const qs = new URLSearchParams({ limit: "500" });
          if (mintFilter !== undefined) qs.set("mint", mintFilter as string);
          if (programFilter !== undefined) qs.set("program", programFilter as string);
          const stateTokens = parseStateTokens(
            await deps
              .readStateJson(`/state/tokens/${owner}?${qs.toString()}`, 1, 2_500)
              .catch(() => null),
            owner,
          );
          if (stateTokens && stateTokens.complete) {
            let mintDecimals: Map<string, number> | undefined;
            if (encoding === "jsonParsed") {
              const missingMintDecimals = Array.from(
                new Set(
                  stateTokens.tokens
                    .filter((t) => t.decimals === null)
                    .map((t) => t.mint),
                ),
              ).slice(0, 100);
              if (missingMintDecimals.length > 0) {
                const mintBatch = await fetchStateAccountsBatch(missingMintDecimals);
                if (mintBatch) {
                  mintDecimals = new Map<string, number>();
                  for (let i = 0; i < missingMintDecimals.length; i++) {
                    const acc = mintBatch.accounts[i];
                    if (acc?.known && acc.sure && !acc.stale && acc.account?.dataBase64) {
                      const decodedMint = decodeSplMintAccount(
                        Buffer.from(acc.account.dataBase64, "base64"),
                        acc.account.owner,
                      );
                      if (decodedMint) mintDecimals.set(missingMintDecimals[i], decodedMint.decimals);
                    }
                  }
                }
              }
            }

            return {
              response: makeRpcResult(
                id,
                formatStateTokenAccountsByOwner(
                  stateTokens,
                  {
                    mint: mintFilter as string | undefined,
                    programId: programFilter as string | undefined,
                  },
                  encoding,
                  dataSlice,
                  mintDecimals,
                ),
              ),
              source: "blood-state",
              rpcCalls: 0,
            };
          }
        }

        const svmTokens =
          encoding !== null
            ? parseSvmTokens(
                await deps.readMarketJson(`/market/rpc/tokens/${owner}`, 2).catch(() => null),
                owner,
              )
            : null;

        if (svmTokens && encoding !== null) {
          const formatted = formatTokenAccountsByOwner(
            svmTokens,
            {
              mint: mintFilter as string | undefined,
              programId: programFilter as string | undefined,
            },
            encoding,
          );
          const canShortCircuitSvm =
            bloodOnly || (mintFilter !== undefined && formatted.value.length > 0);
          if (canShortCircuitSvm) {
            return {
              response: makeRpcResult(id, formatted),
              source: "blood-svm",
              rpcCalls: 0,
            };
          }
        }

        const forwardArgs = stripConfigKey(arr, 2, "bloodOnly");
        try {
          const rpcRes = await deps.rpcCall<unknown>("getTokenAccountsByOwner", ...forwardArgs);
          return { response: makeRpcResult(id, rpcRes), source: "rpc-fallback", rpcCalls: 1 };
        } catch (err) {
          if (svmTokens && encoding !== null) {
            return {
              response: makeRpcResult(
                id,
                formatTokenAccountsByOwner(
                  svmTokens,
                  {
                    mint: mintFilter as string | undefined,
                    programId: programFilter as string | undefined,
                  },
                  encoding,
                ),
              ),
              source: "blood-svm",
              rpcCalls: 0,
            };
          }
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 14. getBlock (Blood SVM /market/explorer/block/<slot> -> Blood State NVMe /state/block/<slot> -> RPC)
      case "getBlock": {
        const slot = asNonNegInt(arr[0]);
        if (slot === null) {
          return {
            response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "slot must be a non-negative integer"),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        const config = isPlainObject(arr[1]) ? arr[1] : {};
        const encoding = config.encoding;
        const rawTxDetails = config.transactionDetails;
        const txDetails: "full" | "signatures" | "accounts" | "none" =
          rawTxDetails === "none" ||
          rawTxDetails === "signatures" ||
          rawTxDetails === "accounts" ||
          rawTxDetails === "full"
            ? rawTxDetails
            : "full";
        const wantsBinaryEncoding =
          encoding === "base64" || encoding === "base58" || encoding === "base64+zstd";

        if (!wantsBinaryEncoding || config.bloodOnly === true) {
          const [svmRaw, liveRaw] = await Promise.all([
            deps.readMarketJson(`/market/explorer/block/${slot}`, 5).catch(() => null),
            deps.readNodeLive().catch(() => null),
          ]);
          const parsed = parseSvmBlock(slot, svmRaw, liveRaw);
          if (parsed) {
            return {
              response: makeRpcResult(id, formatSvmBlockAsRpc(parsed, txDetails)),
              source: "blood-svm",
              rpcCalls: 0,
            };
          }

          if (typeof deps.readStateJson === "function") {
            const stateBlock = parseStateBlock(
              await deps.readStateJson(`/state/block/${slot}`, 10, 2_000).catch(() => null),
            );
            if (stateBlock) {
              return {
                response: makeRpcResult(id, formatStateBlockAsRpc(stateBlock, txDetails)),
                source: "blood-state",
                rpcCalls: 0,
              };
            }
          }
        }

        try {
          const rpcBlock = await deps.rpcCall<unknown>("getBlock", ...arr);
          return { response: makeRpcResult(id, rpcBlock), source: "rpc-fallback", rpcCalls: 1 };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 15. getTransaction (Blood SVM /market/explorer/tx/<sig> -> Blood State NVMe /state/tx/<sig> -> RPC; preserves jsonParsed passthrough)
      case "getTransaction": {
        const sig = arr[0];
        if (!isValidSignature(sig)) {
          return {
            response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid transaction signature"),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        const config = isPlainObject(arr[1]) ? arr[1] : {};
        const encoding = config.encoding;
        const wantsRawOrFullRpc =
          config.fullMeta === true ||
          encoding === "jsonParsed" ||
          encoding === "base64" ||
          encoding === "base58" ||
          encoding === "base64+zstd";

        if (!wantsRawOrFullRpc || config.bloodOnly === true) {
          const svmRaw = await deps.readMarketJson(`/market/explorer/tx/${sig}`, 10).catch(() => null);
          const parsed = parseSvmTx(svmRaw);
          if (parsed) {
            return {
              response: makeRpcResult(id, formatSvmTxAsRpc(parsed)),
              source: "blood-svm",
              rpcCalls: 0,
            };
          }
        }

        const stateCanServeEncoding =
          config.bloodOnly === true ||
          (config.fullMeta !== true &&
            encoding !== "jsonParsed" &&
            encoding !== "base64+zstd");

        if (stateCanServeEncoding && typeof deps.readStateJson === "function") {
          const stateTx = parseStateTx(
            await deps.readStateJson(`/state/tx/${sig}`, 10, 2_000).catch(() => null),
          );
          if (stateTx) {
            if (encoding === "base64" && stateTx.rawBase64) {
              return {
                response: makeRpcResult(id, formatStateTxAsRpc(sig, stateTx, "base64")),
                source: "blood-state",
                rpcCalls: 0,
              };
            }
            if (encoding === "base58" && stateTx.rawBase64) {
              return {
                response: makeRpcResult(id, formatStateTxAsRpc(sig, stateTx, "base58")),
                source: "blood-state",
                rpcCalls: 0,
              };
            }
            if (encoding !== "base64" && encoding !== "base58") {
              return {
                response: makeRpcResult(id, formatStateTxAsRpc(sig, stateTx, "json")),
                source: "blood-state",
                rpcCalls: 0,
              };
            }
          }
        }

        try {
          const rpcTx = await deps.rpcCall<unknown>("getTransaction", ...arr);
          return { response: makeRpcResult(id, rpcTx), source: "rpc-fallback", rpcCalls: 1 };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 16. getAsset (Metaplex / Helius DAS Standard — 0 RPC for tracked coins!)
      case "getAsset": {
        const mint = extractAddressParam(params, ["id", "mint", "address"]);
        if (!mint) {
          return {
            response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Expected { id: <mint> } or [<mint>]"),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }

        const svmAsset = parseSvmAsset(
          await deps.readMarketJson(`/market/rpc/asset/${mint}`, 5).catch(() => null),
          mint,
        );

        if (svmAsset && svmAsset.found) {
          // Only invoke readAbout with skipChainRpc: true so tracked coins stay strictly 0 RPC.
          const about = svmAsset.uri
            ? await deps.readAbout(mint, { skipChainRpc: true }).catch(() => null)
            : null;
          return {
            response: makeRpcResult(id, formatDasAsset(svmAsset, about)),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }

        // Untracked mint fallback: read on-chain mint account + metadata.
        try {
          const [accRes, about] = await Promise.all([
            deps.rpcCall<{ context?: { slot?: number }; value?: unknown }>(
              "getAccountInfo",
              mint,
              { encoding: "base64", commitment: "confirmed" },
            ),
            deps.readAbout(mint).catch(() => null),
          ]);
          const acc = normalizeUpstreamAccountValue(accRes?.value);
          if (!acc) {
            return {
              response: makeRpcError(id, RPC_ERR.SERVER_ERROR, "Asset not found"),
              source: "rpc-fallback",
              rpcCalls: 1,
            };
          }
          const decodedMint = decodeSplMintAccount(Buffer.from(acc.data[0], "base64"), acc.owner);
          if (!decodedMint) {
            return {
              response: makeRpcError(id, RPC_ERR.SERVER_ERROR, "Account is not a valid SPL mint"),
              source: "rpc-fallback",
              rpcCalls: 1,
            };
          }
          const fallbackAsset: SvmAssetResponse = {
            slot: asNonNegInt(accRes?.context?.slot) ?? 0,
            found: true,
            id: mint,
            name: about?.name || short(mint, 4),
            symbol: about?.symbol || short(mint, 4),
            uri: "",
            decimals: decodedMint.decimals,
            supply: Number(decodedMint.supply) / 10 ** decodedMint.decimals,
            priceUsd: null,
            marketCapUsd: null,
            holders: null,
            creator: null,
            tokenProgram: decodedMint.tokenProgram,
            mintAuthority: decodedMint.mintAuthority,
            freezeAuthority: decodedMint.freezeAuthority,
            curve: null,
            pool: null,
            bonded: false,
            whole: false,
            extensions: [],
          };
          return {
            response: makeRpcResult(id, formatDasAsset(fallbackAsset, about)),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 17. getAssetsByOwner (DAS Standard — 0 RPC via Blood SVM /market/rpc/tokens/<owner>)
      case "getAssetsByOwner": {
        const owner = extractAddressParam(params, ["ownerAddress", "owner", "address"]);
        if (!owner) {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.INVALID_PARAMS,
              "Expected { ownerAddress: <wallet>, page?, limit? } or [<wallet>]",
            ),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        const optObj: Raw = obj ?? (isPlainObject(arr[0]) ? arr[0] : isPlainObject(arr[1]) ? arr[1] : {});
        const page = asPosInt(optObj.page) ?? 1;
        const limit = asPosInt(optObj.limit) ?? 100;

        const svmTokens = parseSvmTokens(
          await deps.readMarketJson(`/market/rpc/tokens/${owner}`, 2).catch(() => null),
          owner,
        );
        if (svmTokens) {
          return {
            response: makeRpcResult(id, formatDasAssetsByOwner(svmTokens, page, limit)),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }

        // Fallback if Blood SVM is temporarily offline during restart.
        try {
          const rpcRes = await deps.rpcCall<{
            context?: { slot?: number };
            value?: {
              pubkey?: string;
              account?: {
                owner?: string;
                data?: {
                  parsed?: {
                    info?: {
                      mint?: string;
                      tokenAmount?: { amount?: string; decimals?: number; uiAmount?: number };
                    };
                  };
                };
              };
            }[];
          }>(
            "getTokenAccountsByOwner",
            owner,
            { programId: TOKEN_PROGRAM_ID },
            { encoding: "jsonParsed", commitment: "confirmed" },
          );
          const slot = asNonNegInt(rpcRes?.context?.slot) ?? 0;
          const rows = Array.isArray(rpcRes?.value) ? rpcRes.value : [];
          const holdings: SvmTokenHolding[] = [];
          for (const row of rows) {
            const info = row?.account?.data?.parsed?.info;
            if (!info || !isValidAddress(info.mint)) continue;
            const amountRaw = typeof info.tokenAmount?.amount === "string" ? info.tokenAmount.amount : "0";
            if (amountRaw === "0") continue;
            const decimals = asNonNegInt(info.tokenAmount?.decimals) ?? 6;
            const uiAmount = asFiniteNonNeg(info.tokenAmount?.uiAmount) ?? Number(amountRaw) / 10 ** decimals;
            holdings.push({
              mint: info.mint,
              symbol: short(info.mint, 4),
              name: short(info.mint, 4),
              amountRaw,
              decimals,
              uiAmount,
              priceUsd: null,
              valueUsd: null,
              tokenProgram:
                row.account?.owner === TOKEN_2022_PROGRAM_ID
                  ? TOKEN_2022_PROGRAM_ID
                  : TOKEN_PROGRAM_ID,
              pubkey: isValidAddress(row.pubkey) ? row.pubkey : null,
            });
          }
          return {
            response: makeRpcResult(
              id,
              formatDasAssetsByOwner({ slot, owner, tokens: holdings }, page, limit),
            ),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message, info.data),
            source: "rpc-fallback",
            rpcCalls: 1,
          };
        }
      }

      // 17a. getTipAccounts (0 RPC — 8 official Jito mainnet tip accounts)
      case "getTipAccounts": {
        if (params !== undefined && (!Array.isArray(params) || params.length > 0)) {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.INVALID_PARAMS,
              "getTipAccounts does not accept parameters",
            ),
            source: "blood-node",
            rpcCalls: 0,
          };
        }
        return {
          response: makeRpcResult(id, getJitoTipAccounts()),
          source: "blood-node",
          rpcCalls: 0,
        };
      }

      // 17b. sendBundle (Jito Block Engine atomic 1-5 tx bundle — local validation before relay, 0 RPC)
      case "sendBundle": {
        const rawTxs = arr[0];
        if (!Array.isArray(rawTxs) || rawTxs.length === 0 || rawTxs.length > MAX_BUNDLE_TXS) {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.INVALID_PARAMS,
              `params[0] must be an array of 1 to ${MAX_BUNDLE_TXS} signed transactions`,
            ),
            source: "blood-jito",
            rpcCalls: 0,
          };
        }
        if (arr[1] !== undefined && !isPlainObject(arr[1])) {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.INVALID_PARAMS,
              "Optional config parameter must be an object",
            ),
            source: "blood-jito",
            rpcCalls: 0,
          };
        }
        const cfg = isPlainObject(arr[1]) ? arr[1] : {};
        const encodingRaw = cfg.encoding ?? "base58";
        if (encodingRaw !== "base58" && encodingRaw !== "base64") {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.INVALID_PARAMS,
              'Unsupported encoding: use "base58" or "base64"',
            ),
            source: "blood-jito",
            rpcCalls: 0,
          };
        }
        const encoding: JitoEncoding = encodingRaw;

        const encodedTxs: string[] = [];
        const signatures: string[] = [];
        for (let i = 0; i < rawTxs.length; i++) {
          const raw = rawTxs[i];
          if (typeof raw !== "string" || raw.trim().length === 0) {
            return {
              response: makeRpcError(
                id,
                RPC_ERR.INVALID_PARAMS,
                `Bundle transaction[${i}] must be a non-empty encoded string`,
              ),
              source: "blood-jito",
              rpcCalls: 0,
            };
          }
          const decoded = decodeSignedTransaction(raw, encoding);
          if (!decoded.ok) {
            return {
              response: makeRpcError(
                id,
                RPC_ERR.INVALID_PARAMS,
                `Bundle transaction[${i}]: ${decoded.message}`,
              ),
              source: "blood-jito",
              rpcCalls: 0,
            };
          }
          encodedTxs.push(raw.trim());
          signatures.push(decoded.tx.signature);
        }

        if (typeof deps.jitoSendBundle !== "function") {
          return {
            response: makeRpcError(id, RPC_ERR.NOT_CONFIGURED, "Jito bundle relay not configured"),
            source: "blood-jito",
            rpcCalls: 0,
          };
        }

        try {
          const res = await deps.jitoSendBundle(encodedTxs, encoding);
          if (res.ok) {
            trackBundleSignatures(res.bundleId, signatures);
            return {
              response: makeRpcResult(id, res.bundleId),
              source: "blood-jito",
              rpcCalls: 0,
            };
          }
          return {
            response: makeRpcError(
              id,
              typeof res.code === "number" && Number.isFinite(res.code)
                ? res.code
                : RPC_ERR.SEND_ERROR,
              sanitizeErrorMessage(res.message, "Jito bundle submission failed"),
            ),
            source: "blood-jito",
            rpcCalls: 0,
          };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SEND_ERROR, info.message),
            source: "blood-jito",
            rpcCalls: 0,
          };
        }
      }

      // 17b-2. simulateBundle (0-RPC sequential 1-5 tx Blood SVM bundle simulation with 1.25B NVMe hydration)
      case "simulateBundle":
        return handleSimulateBundle(id, params);

      // 17c. getBundleStatuses (Jito Block Engine + Blood NVMe / SVM 0-RPC cross-verification)
      case "getBundleStatuses": {
        const bundleIds = arr[0];
        if (
          !Array.isArray(bundleIds) ||
          bundleIds.length === 0 ||
          bundleIds.length > MAX_BUNDLE_STATUS_IDS
        ) {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.INVALID_PARAMS,
              `params[0] must be an array of 1 to ${MAX_BUNDLE_STATUS_IDS} Jito bundle IDs`,
            ),
            source: "blood-jito",
            rpcCalls: 0,
          };
        }
        for (const bundleId of bundleIds) {
          if (!isValidJitoBundleId(bundleId)) {
            return {
              response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid Jito bundle ID"),
              source: "blood-jito",
              rpcCalls: 0,
            };
          }
        }
        if (typeof deps.jitoGetBundleStatuses !== "function") {
          return {
            response: makeRpcError(id, RPC_ERR.NOT_CONFIGURED, "Jito bundle relay not configured"),
            source: "blood-jito",
            rpcCalls: 0,
          };
        }

        try {
          const res = await deps.jitoGetBundleStatuses(bundleIds as string[]);
          if (!res.ok) {
            return {
              response: makeRpcError(
                id,
                typeof res.code === "number" && Number.isFinite(res.code)
                  ? res.code
                  : RPC_ERR.SERVER_ERROR,
                sanitizeErrorMessage(res.message, "Jito bundle status query failed"),
              ),
              source: "blood-jito",
              rpcCalls: 0,
            };
          }

          const rawResult = res.result;
          const resultObj = isPlainObject(rawResult) ? rawResult : null;
          const validExisting = Array.isArray(resultObj?.value)
            ? resultObj.value.filter((item) => isPlainObject(item))
            : [];
          let contextSlot =
            resultObj && isPlainObject(resultObj.context)
              ? (asNonNegInt(resultObj.context.slot) ?? 0)
              : 0;

          const foundIds = new Set<string>();
          for (const item of validExisting) {
            if (typeof item.bundle_id === "string") {
              foundIds.add(item.bundle_id.toLowerCase());
            }
          }

          const missingTracked: { bundleId: string; signatures: string[] }[] = [];
          const seenMissing = new Set<string>();
          for (const bundleId of bundleIds as string[]) {
            const norm = bundleId.toLowerCase();
            if (foundIds.has(norm) || seenMissing.has(norm)) continue;
            const tracked = getTrackedBundle(bundleId);
            if (tracked && tracked.signatures.length > 0) {
              seenMissing.add(norm);
              missingTracked.push({ bundleId, signatures: tracked.signatures });
            }
          }

          if (
            missingTracked.length > 0 &&
            (typeof deps.postStateJson === "function" || typeof deps.postMarketJson === "function")
          ) {
            const allSigs = Array.from(
              new Set(missingTracked.flatMap((entry) => entry.signatures)),
            );
            const sigStatuses = new Map<
              string,
              { slot: number; err: unknown; source: "blood-state" | "blood-svm" }
            >();

            if (typeof deps.postStateJson === "function" && allSigs.length > 0) {
              const stateRaw = await deps
                .postStateJson("/state/statuses", allSigs.join("\n"), 2_000)
                .catch(() => null);
              const parsedState = parseStateStatusesBatch(stateRaw, allSigs.length);
              if (parsedState) {
                if (parsedState.slot > contextSlot) contextSlot = parsedState.slot;
                for (let i = 0; i < allSigs.length; i++) {
                  const entry = parsedState.statuses[i];
                  if (entry) {
                    sigStatuses.set(allSigs[i], {
                      slot: entry.slot,
                      err: entry.err,
                      source: "blood-state",
                    });
                    if (entry.slot > contextSlot) contextSlot = entry.slot;
                  }
                }
              }
            }

            const unresolvedSigs = allSigs.filter((sig) => !sigStatuses.has(sig));
            if (typeof deps.postMarketJson === "function" && unresolvedSigs.length > 0) {
              const svmRaw = await deps
                .postMarketJson("/market/rpc/statuses", unresolvedSigs.join("\n"), 2_000)
                .catch(() => null);
              const parsedSvm = parseSvmStatusesBatch(svmRaw, unresolvedSigs.length);
              if (parsedSvm) {
                if (parsedSvm.slot > contextSlot) contextSlot = parsedSvm.slot;
                for (let i = 0; i < unresolvedSigs.length; i++) {
                  const entry = parsedSvm.statuses[i];
                  if (entry) {
                    sigStatuses.set(unresolvedSigs[i], {
                      slot: entry.slot,
                      err: entry.ok ? null : (entry.err ?? { Custom: 0 }),
                      source: "blood-svm",
                    });
                    if (entry.slot > contextSlot) contextSlot = entry.slot;
                  }
                }
              }
            }

            const sources: BloodSource[] = validExisting.length > 0 ? ["blood-jito"] : [];
            const mergedValue: unknown[] = [...validExisting];
            let synthesizedCount = 0;

            for (const item of missingTracked) {
              let allLanded = true;
              let bundleMaxSlot = 0;
              let firstErr: unknown = null;
              const bundleSources: ("blood-state" | "blood-svm")[] = [];

              for (const sig of item.signatures) {
                const st = sigStatuses.get(sig);
                if (!st) {
                  allLanded = false;
                  break;
                }
                if (st.slot > bundleMaxSlot) bundleMaxSlot = st.slot;
                if (firstErr === null && st.err !== null) firstErr = st.err;
                bundleSources.push(st.source);
              }

              if (allLanded) {
                if (bundleMaxSlot > contextSlot) contextSlot = bundleMaxSlot;
                mergedValue.push({
                  bundle_id: item.bundleId,
                  transactions: [...item.signatures],
                  slot: bundleMaxSlot,
                  confirmation_status: "confirmed",
                  err: firstErr === null ? { Ok: null } : { Err: firstErr },
                });
                synthesizedCount++;
                for (const s of bundleSources) sources.push(s);
              }
            }

            if (synthesizedCount > 0) {
              if (contextSlot === 0) contextSlot = await currentLiveSlot();
              return {
                response: makeRpcResult(id, {
                  context: { slot: contextSlot },
                  value: mergedValue,
                }),
                source: mergeBloodSources(sources),
                rpcCalls: 0,
              };
            }
          }

          return {
            response: makeRpcResult(id, rawResult),
            source: "blood-jito",
            rpcCalls: 0,
          };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message),
            source: "blood-jito",
            rpcCalls: 0,
          };
        }
      }

      // 17d. getInflightBundleStatuses (Jito Block Engine real-time inflight tracker — 0 RPC)
      case "getInflightBundleStatuses": {
        const bundleIds = arr[0];
        if (
          !Array.isArray(bundleIds) ||
          bundleIds.length === 0 ||
          bundleIds.length > MAX_BUNDLE_STATUS_IDS
        ) {
          return {
            response: makeRpcError(
              id,
              RPC_ERR.INVALID_PARAMS,
              `params[0] must be an array of 1 to ${MAX_BUNDLE_STATUS_IDS} Jito bundle IDs`,
            ),
            source: "blood-jito",
            rpcCalls: 0,
          };
        }
        for (const bundleId of bundleIds) {
          if (!isValidJitoBundleId(bundleId)) {
            return {
              response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid Jito bundle ID"),
              source: "blood-jito",
              rpcCalls: 0,
            };
          }
        }
        if (typeof deps.jitoGetInflightBundleStatuses !== "function") {
          return {
            response: makeRpcError(id, RPC_ERR.NOT_CONFIGURED, "Jito bundle relay not configured"),
            source: "blood-jito",
            rpcCalls: 0,
          };
        }

        try {
          const res = await deps.jitoGetInflightBundleStatuses(bundleIds as string[]);
          if (!res.ok) {
            return {
              response: makeRpcError(
                id,
                typeof res.code === "number" && Number.isFinite(res.code)
                  ? res.code
                  : RPC_ERR.SERVER_ERROR,
                sanitizeErrorMessage(res.message, "Jito inflight bundle status query failed"),
              ),
              source: "blood-jito",
              rpcCalls: 0,
            };
          }
          return {
            response: makeRpcResult(id, res.result),
            source: "blood-jito",
            rpcCalls: 0,
          };
        } catch (err) {
          const info = extractRpcErrorDetails(err);
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, info.message),
            source: "blood-jito",
            rpcCalls: 0,
          };
        }
      }

      // 18a. blood_getPriorityFees (0 RPC)
      case "blood_getPriorityFees": {
        const maybeAccount = extractAddressParam(params, ["account", "address"]);
        const hadParam =
          (Array.isArray(params) && params.length > 0 && params[0] !== undefined) ||
          (obj !== null && (obj.account !== undefined || obj.address !== undefined));
        if (hadParam && !maybeAccount) {
          return {
            response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Invalid account address"),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        const path = maybeAccount ? `/market/rpc/fees/${maybeAccount}` : "/market/rpc/fees";
        const fees = parseSvmFees(await deps.readMarketJson(path, 1).catch(() => null));
        if (!fees) {
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, "Blood SVM priority fee oracle unavailable"),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        return {
          response: makeRpcResult(id, toFeesOracleResponse(fees, "blood-svm")),
          source: "blood-svm",
          rpcCalls: 0,
        };
      }

      // 18b. blood_getExplorerOverview (0 RPC)
      case "blood_getExplorerOverview": {
        const [svmRaw, stateRaw, liveRaw] = await Promise.all([
          deps.readMarketJson("/market/explorer/overview", 2).catch(() => null),
          deps.readMarketJson("/market/state", 2).catch(() => null),
          deps.readNodeLive().catch(() => null),
        ]);
        if (!svmRaw && !stateRaw && !liveRaw) {
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, "Blood Explorer overview unavailable"),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        const overview: ExplorerOverviewData = parseSvmOverview(svmRaw, liveRaw, stateRaw);
        return {
          response: makeRpcResult(id, overview),
          source: svmRaw ? "blood-svm" : "blood-node",
          rpcCalls: 0,
        };
      }

      // 18c. blood_getFundingAncestry (0 RPC)
      case "blood_getFundingAncestry": {
        const wallet = extractAddressParam(params, ["address", "wallet"]);
        if (!wallet) {
          return {
            response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Expected [<wallet>] or { address: <wallet> }"),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        const svmRaw = await deps.readMarketJson(`/market/explorer/address/${wallet}`, 5).catch(() => null);
        const parsed = parseSvmAddress(wallet, svmRaw);
        if (!parsed) {
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, "Blood SVM funding ancestry unavailable"),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        return {
          response: makeRpcResult(id, formatFundingAncestry(parsed)),
          source: "blood-svm",
          rpcCalls: 0,
        };
      }

      // 18d. blood_getTerminalSpoofs (0 RPC)
      case "blood_getTerminalSpoofs": {
        const wallet = extractAddressParam(params, ["address", "wallet"]);
        if (!wallet) {
          return {
            response: makeRpcError(id, RPC_ERR.INVALID_PARAMS, "Expected [<wallet>] or { address: <wallet> }"),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        const svmRaw = await deps.readMarketJson(`/market/explorer/address/${wallet}`, 5).catch(() => null);
        const parsed = parseSvmAddress(wallet, svmRaw);
        if (!parsed) {
          return {
            response: makeRpcError(id, RPC_ERR.SERVER_ERROR, "Blood SVM terminal telemetry unavailable"),
            source: "blood-svm",
            rpcCalls: 0,
          };
        }
        return {
          response: makeRpcResult(id, formatTerminalSpoofs(parsed)),
          source: "blood-svm",
          rpcCalls: 0,
        };
      }

      default:
        return {
          response: makeRpcError(id, RPC_ERR.METHOD_NOT_FOUND, `Method not found: ${method}`),
          source: "blood-node",
          rpcCalls: 0,
        };
    }
  }

  async function dispatchEnvelope(envelope: ParsedRpcEnvelope): Promise<BatchDispatchOutcome> {
    if (!envelope.ok) {
      return {
        batch: false,
        body: envelope.response,
        source: "blood-node",
        rpcCalls: 0,
      };
    }

    const outcomes = await Promise.all(
      envelope.items.map(async (item): Promise<DispatchOutcome> => {
        if (!item.ok) {
          return { response: item.response, source: "blood-node", rpcCalls: 0 };
        }
        return dispatchSingle(item.request);
      }),
    );

    const sources = outcomes.map((o) => o.source);
    const rpcCalls = outcomes.reduce((sum, o) => sum + o.rpcCalls, 0);
    const responses = outcomes.map((o) => o.response);

    return {
      batch: envelope.batch,
      body: envelope.batch ? responses : responses[0],
      source: mergeBloodSources(sources),
      rpcCalls,
    };
  }

  return { dispatchSingle, dispatchEnvelope };
}
