import "server-only";
import {
  calcSolanaRentExemption,
  type DecodedMintSupply,
  decodeMintSupplyBytes,
  IMMUTABLE_WSOL_MINT_DATA_BASE64,
  IMMUTABLE_WSOL_MINT_OWNER,
  SOLANA_ACCOUNT_STORAGE_OVERHEAD,
  SOLANA_LAMPORTS_PER_BYTE_YEAR,
  SOLANA_RENT_EXEMPTION_THRESHOLD,
  WSOL_MINT_ADDRESS,
} from "./blood-chain-pure";
import { type BloodSource, mergeBloodSources } from "./blood-rpc";
import { callBloodRpc } from "./blood-rpc-server";
import { bytesOf, rpc, RpcError } from "./rpc";

// Server-only typed wrapper around Blood RPC's 3-tier engine (Blood Node QUIC -> Blood SVM RAM ->
// Level 3 Blood State NVMe -> Hybrid LRU Cache -> failover RPC) for internal Next.js API routes.

export {
  calcSolanaRentExemption,
  type DecodedMintSupply,
  decodeMintSupplyBytes,
  SOLANA_ACCOUNT_STORAGE_OVERHEAD,
  SOLANA_LAMPORTS_PER_BYTE_YEAR,
  SOLANA_RENT_EXEMPTION_THRESHOLD,
};

const MAX_ACCOUNTS_BATCH = 100;
const MAX_SIGNATURES_BATCH = 256;

export interface BloodAccountInfo {
  data: [string, "base64"];
  owner: string;
  lamports: number;
  executable: boolean;
}

export interface BloodAccountResult {
  value: BloodAccountInfo | null;
  source: BloodSource;
  rpcCalls: number;
}

export interface BloodAccountsBatchResult {
  value: (BloodAccountInfo | null)[];
  source: BloodSource;
  rpcCalls: number;
}

export interface BloodBalanceResult {
  value: number;
  source: BloodSource;
  rpcCalls: number;
}

export interface BloodParsedTokenAccount {
  pubkey: string;
  account: {
    owner: string;
    lamports?: number;
    executable?: boolean;
    space?: number;
    rentEpoch?: number;
    data: {
      parsed: {
        info: {
          mint: string;
          owner?: string;
          state?: string;
          isNative?: boolean;
          tokenAmount: {
            amount: string;
            decimals: number;
            uiAmount?: number | null;
            uiAmountString?: string;
          };
        };
        type?: string;
      };
      program?: string;
      space?: number;
    };
  };
}

export interface BloodTokenAccountsResult {
  value: BloodParsedTokenAccount[];
  source: BloodSource;
  rpcCalls: number;
}

export interface BloodSignatureStatus {
  slot: number;
  confirmations: number | null;
  err: unknown;
  confirmationStatus: "processed" | "confirmed" | "finalized" | null;
  status?: { Ok: null } | { Err: unknown };
}

export interface BloodSignatureStatusesResult {
  value: (BloodSignatureStatus | null)[];
  source: BloodSource;
  rpcCalls: number;
}

export interface BloodTokenSupplyResult {
  value: {
    amount: string;
    decimals: number;
  };
  source: BloodSource;
  rpcCalls: number;
}

export interface BloodBlockhashResult {
  blockhash: string;
  source: BloodSource;
  rpcCalls: number;
}

function normalizeBloodAccount(raw: unknown): BloodAccountInfo | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.owner !== "string" || rec.owner.length === 0) return null;

  let b64 = "";
  if (Array.isArray(rec.data) && typeof rec.data[0] === "string") {
    b64 = rec.data[0];
  } else if (typeof rec.data === "string") {
    b64 = rec.data;
  }

  const lamports =
    typeof rec.lamports === "number" && Number.isFinite(rec.lamports) && rec.lamports >= 0
      ? Math.floor(rec.lamports)
      : 0;

  return {
    data: [b64, "base64"],
    owner: rec.owner,
    lamports,
    executable: rec.executable === true,
  };
}

function normalizeSignatureStatus(raw: unknown): BloodSignatureStatus | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const slot =
    typeof rec.slot === "number" && Number.isFinite(rec.slot) && rec.slot >= 0
      ? Math.floor(rec.slot)
      : 0;
  const confirmations =
    typeof rec.confirmations === "number" && Number.isFinite(rec.confirmations)
      ? Math.floor(rec.confirmations)
      : null;
  const cs = rec.confirmationStatus;
  const confirmationStatus: "processed" | "confirmed" | "finalized" | null =
    cs === "processed" || cs === "confirmed" || cs === "finalized" ? cs : null;
  const err = rec.err !== undefined ? rec.err : null;
  const status =
    typeof rec.status === "object" && rec.status !== null && !Array.isArray(rec.status)
      ? (rec.status as { Ok: null } | { Err: unknown })
      : err === null
        ? { Ok: null }
        : { Err: err };

  return {
    slot,
    confirmations,
    err,
    confirmationStatus,
    status,
  };
}

/** Fetches a single Solana account through Blood RPC (Blood SVM -> Blood State NVMe -> Hybrid Cache -> failover RPC). */
export async function bloodGetAccountInfo(
  address: string,
  config?: Record<string, unknown>,
): Promise<BloodAccountResult> {
  const res = await callBloodRpc<{ context?: { slot?: number }; value?: unknown }>(
    "getAccountInfo",
    [address, { encoding: "base64", commitment: "confirmed", ...config }],
  );
  return {
    value: normalizeBloodAccount(res.value?.value ?? null),
    source: res.source,
    rpcCalls: res.rpcCalls,
  };
}

/**
 * Fetches multiple Solana accounts through Blood RPC, automatically chunking > 100 addresses
 * in parallel, merging sources, summing RPC calls, and preserving exact input order.
 */
export async function bloodGetMultipleAccounts(
  addresses: readonly string[],
  config?: Record<string, unknown>,
): Promise<BloodAccountsBatchResult> {
  if (addresses.length === 0) {
    return { value: [], source: "blood-svm", rpcCalls: 0 };
  }

  const chunks: string[][] = [];
  for (let i = 0; i < addresses.length; i += MAX_ACCOUNTS_BATCH) {
    chunks.push(addresses.slice(i, i + MAX_ACCOUNTS_BATCH));
  }

  const rpcConfig = { encoding: "base64", commitment: "confirmed", ...config };
  const batchResults = await Promise.all(
    chunks.map((chunk) =>
      callBloodRpc<{ context?: { slot?: number }; value?: unknown[] }>("getMultipleAccounts", [
        chunk,
        rpcConfig,
      ]),
    ),
  );

  const values: (BloodAccountInfo | null)[] = [];
  const sources: BloodSource[] = [];
  let totalRpcCalls = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const batchRes = batchResults[i];
    const rawValues = Array.isArray(batchRes.value?.value) ? batchRes.value.value : [];
    for (let j = 0; j < chunk.length; j++) {
      values.push(normalizeBloodAccount(rawValues[j] ?? null));
    }
    sources.push(batchRes.source);
    totalRpcCalls += batchRes.rpcCalls;
  }

  return {
    value: values,
    source: mergeBloodSources(sources),
    rpcCalls: totalRpcCalls,
  };
}

const IMMUTABLE_WSOL_ACCOUNT: BloodAccountInfo = {
  data: [IMMUTABLE_WSOL_MINT_DATA_BASE64, "base64"],
  owner: IMMUTABLE_WSOL_MINT_OWNER,
  lamports: 0,
  executable: false,
};

/**
 * Fetches quote/curve accounts through Blood RPC while resolving Solana's immutable native WSOL
 * mint bytes locally at 0 RPC (preventing spurious stale-account fallbacks on active slots).
 */
export async function bloodReadQuoteAccounts(
  addresses: readonly string[],
  config?: Record<string, unknown>,
): Promise<BloodAccountsBatchResult> {
  if (addresses.length === 0) {
    return { value: [], source: "blood-svm", rpcCalls: 0 };
  }

  const fetchKeys: string[] = [];
  const fetchIndices: number[] = [];
  const values: (BloodAccountInfo | null)[] = new Array(addresses.length).fill(null);

  for (let i = 0; i < addresses.length; i++) {
    if (addresses[i] === WSOL_MINT_ADDRESS) {
      values[i] = IMMUTABLE_WSOL_ACCOUNT;
    } else {
      fetchKeys.push(addresses[i]);
      fetchIndices.push(i);
    }
  }

  if (fetchKeys.length === 0) {
    return { value: values, source: "blood-svm", rpcCalls: 0 };
  }

  const batch = await bloodGetMultipleAccounts(fetchKeys, config);
  for (let i = 0; i < fetchIndices.length; i++) {
    values[fetchIndices[i]] = batch.value[i] ?? null;
  }

  return {
    value: values,
    source: batch.source,
    rpcCalls: batch.rpcCalls,
  };
}

/** Fetches a wallet's SOL balance (in lamports) through Blood RPC. */
export async function bloodGetBalance(address: string): Promise<BloodBalanceResult> {
  const res = await callBloodRpc<{ context?: { slot?: number }; value?: unknown }>("getBalance", [
    address,
    { commitment: "confirmed" },
  ]);
  const rawVal = res.value?.value;
  const value =
    typeof rawVal === "number" && Number.isFinite(rawVal) && rawVal >= 0 ? Math.floor(rawVal) : 0;
  return {
    value,
    source: res.source,
    rpcCalls: res.rpcCalls,
  };
}

/** Fetches SPL Token / Token-2022 accounts owned by `owner` through Blood RPC. */
export async function bloodGetTokenAccountsByOwner(
  owner: string,
  filter: { programId: string } | { mint: string },
  config?: Record<string, unknown>,
): Promise<BloodTokenAccountsResult> {
  const res = await callBloodRpc<{ context?: { slot?: number }; value?: unknown[] }>(
    "getTokenAccountsByOwner",
    [owner, filter, { encoding: "jsonParsed", commitment: "confirmed", ...config }],
  );
  const value = Array.isArray(res.value?.value)
    ? (res.value.value as BloodParsedTokenAccount[])
    : [];
  return {
    value,
    source: res.source,
    rpcCalls: res.rpcCalls,
  };
}

/**
 * Fetches confirmation statuses for one or more transaction signatures through Blood RPC,
 * automatically chunking > 256 signatures in parallel and preserving exact input order.
 */
export async function bloodGetSignatureStatuses(
  signatures: readonly string[],
): Promise<BloodSignatureStatusesResult> {
  if (signatures.length === 0) {
    return { value: [], source: "blood-svm", rpcCalls: 0 };
  }

  const chunks: string[][] = [];
  for (let i = 0; i < signatures.length; i += MAX_SIGNATURES_BATCH) {
    chunks.push(signatures.slice(i, i + MAX_SIGNATURES_BATCH));
  }

  const batchResults = await Promise.all(
    chunks.map((chunk) =>
      callBloodRpc<{ context?: { slot?: number }; value?: unknown[] }>("getSignatureStatuses", [
        chunk,
        { searchTransactionHistory: true },
      ]),
    ),
  );

  const values: (BloodSignatureStatus | null)[] = [];
  const sources: BloodSource[] = [];
  let totalRpcCalls = 0;

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    const batchRes = batchResults[i];
    const rawValues = Array.isArray(batchRes.value?.value) ? batchRes.value.value : [];
    for (let j = 0; j < chunk.length; j++) {
      values.push(normalizeSignatureStatus(rawValues[j] ?? null));
    }
    sources.push(batchRes.source);
    totalRpcCalls += batchRes.rpcCalls;
  }

  return {
    value: values,
    source: mergeBloodSources(sources),
    rpcCalls: totalRpcCalls,
  };
}

/**
 * Resolves a mint's total token supply and decimals at 0 RPC whenever Blood SVM RAM or Level 3 Blood State NVMe
 * holds the mint account, falling back to `getTokenSupply` RPC only if the account is missing or undecodable.
 */
export async function bloodGetTokenSupply(mint: string): Promise<BloodTokenSupplyResult> {
  const res = await bloodGetAccountInfo(mint);
  if (res.value) {
    const decoded = decodeMintSupplyBytes(res.value.owner, bytesOf(res.value));
    if (decoded) {
      return {
        value: decoded,
        source: res.source,
        rpcCalls: res.rpcCalls,
      };
    }
  }

  const fallback = await rpc<{ value?: { amount?: string; decimals?: number } }>(
    "getTokenSupply",
    mint,
    { commitment: "confirmed" },
  );
  const amount = fallback?.value?.amount;
  const decimals = fallback?.value?.decimals;
  if (typeof amount !== "string" || typeof decimals !== "number") {
    throw new RpcError("Invalid getTokenSupply response");
  }

  return {
    value: { amount, decimals },
    source: "rpc-fallback",
    rpcCalls: res.rpcCalls + 1,
  };
}

/** Computes minimum lamports required for Solana rent exemption locally at 0 RPC. */
export function bloodGetMinRentExemption(dataLen: number): number {
  return calcSolanaRentExemption(dataLen);
}

/** Fetches the latest Solana blockhash through Blood RPC (Blood Node /blockhash first at 0 RPC). */
export async function bloodGetLatestBlockhash(): Promise<BloodBlockhashResult> {
  const res = await callBloodRpc<{
    context?: { slot?: number };
    value?: { blockhash?: string; lastValidBlockHeight?: number };
  }>("getLatestBlockhash", [{ commitment: "confirmed" }]);

  const blockhash = res.value?.value?.blockhash;
  if (typeof blockhash !== "string" || blockhash.length === 0) {
    throw new RpcError("Invalid getLatestBlockhash response");
  }

  return {
    blockhash,
    source: res.source,
    rpcCalls: res.rpcCalls,
  };
}
