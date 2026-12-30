import {
  type BloodSource,
  isPlainObject,
  isValidAddress,
  parseSvmAsset,
  parseSvmBalance,
  type SvmAssetResponse,
  type SvmTokenHolding,
  type SvmTokensResponse,
  TOKEN_2022_PROGRAM_ID,
} from "./blood-rpc.ts";
import { plain, short } from "./format.ts";
import type { Look, Sent } from "./journey.ts";
import { type Held, type PoolView, SOL_MINT, type Token, worthOf } from "./token.ts";

// Pure hybrid local account-state, zero-RPC swap confirmation, and zero-RPC Token DAS helpers.
// Kept free of `server-only` so Node unit tests import it directly.

export type WalletHybridSource = BloodSource | "blood-hybrid";
export type TxHybridSource = BloodSource;

export interface RpcParsedTokenAccount {
  account: {
    owner?: string;
    data: {
      parsed: {
        info: {
          mint: string;
          tokenAmount: {
            amount: string;
            decimals: number;
          };
        };
      };
    };
  };
}

export interface RpcProgramTokenAccounts {
  programId: string;
  accounts: readonly RpcParsedTokenAccount[];
}

export interface SvmWarmBalance {
  lamports: number;
  slot: number;
  trackedTokens: number;
}

export interface SvmKnownBalance {
  lamports: number;
  slot: number;
  warm: boolean;
  trackedTokens: number;
}

export interface HybridBalanceResult {
  lamports: number;
  source: "blood-svm" | "rpc-fallback";
  rpcCalls: 0 | 1;
  staleFallback: boolean;
}

export interface MergedTokenHolding {
  mint: string;
  amount: bigint;
  decimals: number;
  newer: boolean;
  source: "rpc" | "blood-svm" | "merged";
  svmToken: SvmTokenHolding | null;
  /** Pre-built Token when Blood SVM already holds complete live metadata + price. */
  directToken: Token | null;
}

export interface MergedWalletTokens {
  holdings: Map<string, MergedTokenHolding>;
  /** Mints that still need `facts(...)` because Blood SVM did not provide complete metadata + live price. */
  mintsNeedingFacts: string[];
  /** True if Blood SVM supplied any overlaid positions or live metadata/prices. */
  svmContributed: boolean;
}

export interface WalletHeaderInput {
  balanceSource: "blood-svm" | "rpc-fallback";
  balanceRpcCalls: 0 | 1;
  rpcTokenProgramsSucceeded: number;
  svmTokensAvailable: boolean;
  svmContributed: boolean;
}

export interface SvmTxStatus {
  ok: boolean;
  slot: number;
  err: unknown;
}

export interface StateTxStatusInput {
  err: unknown;
  confirmationStatus: string | null;
  slot: number;
}

export interface ChainTxStatusResult {
  look: Omit<Look, "node">;
  source: TxHybridSource;
  rpcCalls: number;
}

export interface HybridTxResult {
  look: Look;
  source: TxHybridSource;
  rpcCalls: number;
}

export interface SvmDasToken {
  token: Token;
  uri: string | null;
  tokenProgram: string;
  asset: SvmAssetResponse;
}

export interface DasHydrationResult {
  dasByMint: Map<string, SvmDasToken>;
  missingMints: string[];
}

const UINT_RE = /^\d+$/;

function isValidLamports(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isPositivePrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isPlaceholderLabel(label: string, mint: string): boolean {
  return label.length === 0 || label === "?" || label === short(mint, 4);
}

/** Parses JSON text safely without throwing on malformed or empty input. */
export function parseJsonSafe(raw: string | null | undefined): unknown {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 1. Hybrid Local Account-State SOL Balance
// ---------------------------------------------------------------------------

/**
 * Extracts a warm, sure SOL balance from Blood SVM `/market/rpc/balance/<address>`.
 * Only succeeds when `known === true`, `sure === true`, `stale !== true`, and `lamports` is a valid integer >= 0.
 */
export function extractWarmSvmBalance(raw: unknown): SvmWarmBalance | null {
  if (!isPlainObject(raw)) return null;
  if (raw.known !== true || raw.sure !== true || raw.stale === true) return null;
  if (!isValidLamports(raw.lamports)) return null;
  const parsed = parseSvmBalance(raw);
  if (!parsed || !parsed.known || !parsed.sure || parsed.stale) return null;
  return {
    lamports: raw.lamports,
    slot: parsed.slot,
    trackedTokens: parsed.trackedTokens,
  };
}

/**
 * Extracts any known Blood SVM SOL balance (including stale entries) for graceful degradation
 * if upstream RPC `getBalance` is temporarily unavailable.
 */
export function extractKnownSvmBalance(raw: unknown): SvmKnownBalance | null {
  if (!isPlainObject(raw)) return null;
  if (raw.known !== true || !isValidLamports(raw.lamports)) return null;
  const parsed = parseSvmBalance(raw);
  if (!parsed || !parsed.known) return null;
  return {
    lamports: raw.lamports,
    slot: parsed.slot,
    warm: parsed.sure && !parsed.stale,
    trackedTokens: parsed.trackedTokens,
  };
}

/**
 * Resolves a wallet's SOL balance with 0 RPC whenever Blood SVM already holds a warm, sure balance.
 * Falls back to upstream RPC `getBalance` when cold/stale/unknown, and gracefully degrades to a
 * stale known Blood SVM balance if upstream RPC fails.
 */
export async function resolveHybridBalance(
  svmBalanceRaw: unknown,
  fetchRpcBalance: () => Promise<{ value: number }>,
): Promise<HybridBalanceResult | null> {
  const warm = extractWarmSvmBalance(svmBalanceRaw);
  if (warm) {
    return {
      lamports: warm.lamports,
      source: "blood-svm",
      rpcCalls: 0,
      staleFallback: false,
    };
  }

  try {
    const rpcRes = await fetchRpcBalance();
    if (isPlainObject(rpcRes) && isValidLamports(rpcRes.value)) {
      return {
        lamports: rpcRes.value,
        source: "rpc-fallback",
        rpcCalls: 1,
        staleFallback: false,
      };
    }
  } catch {
    // Fall through to check whether Blood SVM holds a stale known balance.
  }

  const known = extractKnownSvmBalance(svmBalanceRaw);
  if (known) {
    return {
      lamports: known.lamports,
      source: "blood-svm",
      rpcCalls: 0,
      staleFallback: true,
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// 2. Hybrid Token Holdings Merge & Metadata Optimization
// ---------------------------------------------------------------------------

/** Returns true when Blood SVM already holds live price, symbol, and name for a token holding. */
export function hasCompleteSvmTokenMeta(token: SvmTokenHolding): boolean {
  if (!isPositivePrice(token.priceUsd)) return false;
  const symbol = plain(token.symbol, 14);
  const name = plain(token.name, 40);
  return !isPlaceholderLabel(symbol, token.mint) && !isPlaceholderLabel(name, token.mint);
}

/** Converts a Blood SVM tracked holding into the app's canonical `Token` shape. */
export function svmTokenToToken(
  token: SvmTokenHolding,
  decimalsOverride?: number,
  newerOverride?: boolean,
): Token {
  const fallback = short(token.mint, 4);
  const rawSymbol = plain(token.symbol, 14);
  const rawName = plain(token.name, 40);
  const symbol = token.mint === SOL_MINT ? "SOL" : rawSymbol || fallback;
  const name = token.mint === SOL_MINT ? "Solana" : rawName || symbol;
  return {
    mint: token.mint,
    symbol,
    name,
    image: null,
    decimals: decimalsOverride ?? token.decimals,
    newer: newerOverride ?? token.tokenProgram === TOKEN_2022_PROGRAM_ID,
    price: isPositivePrice(token.priceUsd) ? token.priceUsd : null,
  };
}

/**
 * Merges upstream RPC `getTokenAccountsByOwner` holdings (SPL Token + Token-2022) with Blood SVM
 * live tracked holdings from `/market/rpc/tokens/<owner>`.
 *
 * - Prefers fresh RPC quantities for every mint returned by RPC.
 * - Overlays any brand-new tracked Blood SVM mint position not yet visible on slower RPC lag,
 *   and serves all Blood SVM tracked holdings if RPC fails (graceful degradation).
 * - Uses Blood SVM's live `priceUsd`, `symbol`, and `name` directly whenever complete to avoid
 *   redundant metadata lookups.
 */
export function mergeWalletTokens(
  rpcProgramResults: readonly (RpcProgramTokenAccounts | null)[],
  svmTokens: SvmTokensResponse | null,
): MergedWalletTokens {
  const rpcByMint = new Map<string, { amount: bigint; decimals: number; newer: boolean }>();

  for (const programResult of rpcProgramResults) {
    if (!programResult) continue;
    const programIsNewer = programResult.programId === TOKEN_2022_PROGRAM_ID;
    for (const entry of programResult.accounts) {
      const info = entry?.account?.data?.parsed?.info;
      if (!info || !isValidAddress(info.mint)) continue;
      const amountStr = info.tokenAmount?.amount;
      const decimals = info.tokenAmount?.decimals;
      if (typeof amountStr !== "string" || !UINT_RE.test(amountStr)) continue;
      if (typeof decimals !== "number" || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) continue;
      // A single unit without decimals is an NFT, not a fungible token balance.
      if (amountStr === "0" || (decimals === 0 && amountStr === "1")) continue;
      const qty = BigInt(amountStr);
      if (qty <= 0n) continue;
      const newer = programIsNewer || entry.account.owner === TOKEN_2022_PROGRAM_ID;
      const prev = rpcByMint.get(info.mint);
      if (prev) {
        prev.amount += qty;
      } else {
        rpcByMint.set(info.mint, { amount: qty, decimals, newer });
      }
    }
  }

  const svmByMint = new Map<string, { amount: bigint; token: SvmTokenHolding }>();
  if (svmTokens) {
    for (const token of svmTokens.tokens) {
      if (!isValidAddress(token.mint) || !UINT_RE.test(token.amountRaw)) continue;
      if (token.amountRaw === "0" || (token.decimals === 0 && token.amountRaw === "1")) continue;
      const qty = BigInt(token.amountRaw);
      if (qty <= 0n) continue;
      const prev = svmByMint.get(token.mint);
      if (prev) {
        prev.amount += qty;
      } else {
        svmByMint.set(token.mint, { amount: qty, token });
      }
    }
  }

  const holdings = new Map<string, MergedTokenHolding>();
  const mintsNeedingFacts: string[] = [];
  let svmContributed = false;

  // 1. Add all RPC-observed holdings first (preferring fresh RPC token quantities).
  for (const [mint, rpcEntry] of rpcByMint) {
    const svmEntry = svmByMint.get(mint);
    if (svmEntry) {
      const complete = hasCompleteSvmTokenMeta(svmEntry.token);
      if (complete || isPositivePrice(svmEntry.token.priceUsd)) {
        svmContributed = true;
      }
      holdings.set(mint, {
        mint,
        amount: rpcEntry.amount,
        decimals: rpcEntry.decimals,
        newer: rpcEntry.newer,
        source: "merged",
        svmToken: svmEntry.token,
        directToken: complete ? svmTokenToToken(svmEntry.token, rpcEntry.decimals, rpcEntry.newer) : null,
      });
      if (!complete) mintsNeedingFacts.push(mint);
    } else {
      holdings.set(mint, {
        mint,
        amount: rpcEntry.amount,
        decimals: rpcEntry.decimals,
        newer: rpcEntry.newer,
        source: "rpc",
        svmToken: null,
        directToken: null,
      });
      mintsNeedingFacts.push(mint);
    }
  }

  // 2. Overlay any Blood SVM tracked holdings not yet visible in RPC (or all holdings when RPC failed).
  for (const [mint, svmEntry] of svmByMint) {
    if (holdings.has(mint)) continue;
    svmContributed = true;
    const complete = hasCompleteSvmTokenMeta(svmEntry.token);
    holdings.set(mint, {
      mint,
      amount: svmEntry.amount,
      decimals: svmEntry.token.decimals,
      newer: svmEntry.token.tokenProgram === TOKEN_2022_PROGRAM_ID,
      source: "blood-svm",
      svmToken: svmEntry.token,
      directToken: complete ? svmTokenToToken(svmEntry.token) : null,
    });
    if (!complete) mintsNeedingFacts.push(mint);
  }

  return { holdings, mintsNeedingFacts, svmContributed };
}

/**
 * Combines merged wallet holdings, AMM LP pool shares, and resolved `facts(...)` metadata into the
 * final value-sorted `Held[]` array. Pure and non-mutating.
 */
export function assembleHeldTokens(
  holdings: ReadonlyMap<string, MergedTokenHolding>,
  pools: readonly PoolView[],
  factsByMint: ReadonlyMap<string, Token>,
): Held[] {
  const handledShares = new Set<string>();
  const shares: Held[] = [];

  for (const pool of pools) {
    const held = holdings.get(pool.sharesMint);
    if (!held || held.amount <= 0n) continue;
    handledShares.add(pool.sharesMint);
    const worth = worthOf(pool);
    const totalShares = Number(pool.shares) / 1e9;
    const price = worth !== null && totalShares > 0 ? worth / totalShares : null;
    shares.push({
      mint: pool.sharesMint,
      symbol: `${pool.a.symbol} / ${pool.b.symbol}`,
      name: "Share of a pool",
      image: null,
      decimals: 9,
      newer: false,
      price,
      amount: held.amount.toString(),
      pool: pool.address,
    });
  }

  const tokens: Held[] = [...shares];
  for (const [mint, holding] of holdings) {
    if (handledShares.has(mint)) continue;

    if (holding.directToken) {
      tokens.push({ ...holding.directToken, amount: holding.amount.toString() });
      continue;
    }

    const fact = factsByMint.get(mint);
    if (fact) {
      const svmPrice =
        holding.svmToken && isPositivePrice(holding.svmToken.priceUsd)
          ? holding.svmToken.priceUsd
          : null;
      tokens.push({
        ...fact,
        price: svmPrice ?? fact.price,
        amount: holding.amount.toString(),
      });
      continue;
    }

    if (holding.svmToken) {
      tokens.push({
        ...svmTokenToToken(holding.svmToken, holding.decimals, holding.newer),
        amount: holding.amount.toString(),
      });
      continue;
    }

    // Nobody can say what it is called, but the wallet has it.
    const label = short(mint, 4);
    tokens.push({ mint, symbol: label, name: label, image: null, decimals: holding.decimals, newer: holding.newer, price: null, amount: holding.amount.toString() });
  }

  const value = ({ price, amount, decimals }: Held) => (price ?? 0) * (Number(amount) / 10 ** decimals);
  return tokens.sort((x, y) => value(y) - value(x));
}

/** Computes `X-Blood-Source` and `X-Blood-Rpc-Calls` (`0..3`) for `/api/wallet/[address]`. */
export function determineWalletHeaders(input: WalletHeaderInput): {
  source: WalletHybridSource;
  rpcCalls: number;
} {
  const rpcTokenCalls = Math.max(0, Math.min(2, Math.floor(input.rpcTokenProgramsSucceeded)));
  const rpcCalls = input.balanceRpcCalls + rpcTokenCalls;

  if (input.balanceSource === "blood-svm" && rpcTokenCalls === 0) {
    return { source: "blood-svm", rpcCalls: 0 };
  }

  if (
    input.balanceSource === "blood-svm" ||
    input.svmContributed ||
    (rpcTokenCalls === 0 && input.svmTokensAvailable)
  ) {
    return { source: "blood-hybrid", rpcCalls };
  }

  return { source: "rpc-fallback", rpcCalls };
}

// ---------------------------------------------------------------------------
// 3. Zero-RPC First Swap / Transaction Confirmation
// ---------------------------------------------------------------------------

/**
 * Decodes Blood SVM `/market/explorer/tx/<signature>` into a strict execution status.
 * Accepts both Blood SVM's canonical `{ tx: { sig, slot, ok, err? } }` wrapper and flat objects.
 * Returns null if `slot` is not a positive safe integer, `ok` is missing, or `sig` mismatches.
 */
export function parseSvmTxStatus(raw: unknown, expectedSignature?: string): SvmTxStatus | null {
  if (!isPlainObject(raw)) return null;
  const inner = isPlainObject(raw.tx) ? raw.tx : raw;

  const rawSig = inner.sig ?? inner.signature ?? raw.sig;
  if (rawSig !== undefined) {
    if (typeof rawSig !== "string" || rawSig.length === 0) return null;
    if (expectedSignature && rawSig !== expectedSignature) return null;
  }

  const slot = inner.slot ?? raw.slot;
  if (!isPositiveSafeInt(slot)) return null;

  const rawOk = inner.ok;
  if (typeof rawOk !== "boolean" && rawOk !== 0 && rawOk !== 1) return null;

  const err = inner.err !== undefined && inner.err !== null && inner.err !== "" ? inner.err : null;
  const ok = (rawOk === true || rawOk === 1) && err === null;

  return { ok, slot, err };
}

/**
 * Resolves transaction confirmation with Blood SVM FIRST at 0 RPC:
 * - If Blood SVM executed & confirmed (`ok === true && slot > 0`), returns `status: "done"` immediately at 0 RPC.
 * - If `stateStatus` is supplied (from Level 3 Blood State NVMe), resolves confirmed/failed transactions at 0 RPC.
 * - If `fetchChainStatus` is supplied (3-tier Blood Chain `bloodGetSignatureStatuses`), resolves through Blood SVM ->
 *   Blood Node -> Blood State NVMe -> upstream RPC fallback with accurate source and `rpcCalls` reporting.
 * - Otherwise falls back cleanly to `fetchRpcStatus` (upstream RPC `getSignatureStatuses`), degrading to Blood SVM
 *   failure or Blood Node pending telemetry if upstream fails.
 */
export async function resolveHybridTxStatus(input: {
  signature: string;
  node: Sent | null;
  svmTxRaw: unknown;
  stateStatus?: StateTxStatusInput | null;
  fetchChainStatus?: () => Promise<ChainTxStatusResult | null>;
  fetchRpcStatus?: () => Promise<Omit<Look, "node">>;
  explainError: (data: unknown) => string;
}): Promise<HybridTxResult | null> {
  const svmTx = parseSvmTxStatus(input.svmTxRaw, input.signature);

  if (svmTx && svmTx.ok && svmTx.slot > 0) {
    return {
      look: { status: "done", slot: svmTx.slot, node: input.node },
      source: "blood-svm",
      rpcCalls: 0,
    };
  }

  if (input.stateStatus) {
    if (input.stateStatus.err) {
      return {
        look: {
          status: "failed",
          error: input.explainError({ err: input.stateStatus.err }),
          slot: input.stateStatus.slot,
          node: input.node,
        },
        source: "blood-state",
        rpcCalls: 0,
      };
    }
    if (
      input.stateStatus.confirmationStatus === "confirmed" ||
      input.stateStatus.confirmationStatus === "finalized"
    ) {
      return {
        look: { status: "done", slot: input.stateStatus.slot, node: input.node },
        source: "blood-state",
        rpcCalls: 0,
      };
    }
  }

  if (input.fetchChainStatus) {
    const chain = await input.fetchChainStatus().catch(() => null);
    if (chain) {
      return {
        look: { ...chain.look, node: input.node },
        source: chain.source,
        rpcCalls: chain.rpcCalls,
      };
    }
  } else if (input.fetchRpcStatus) {
    const said = await input.fetchRpcStatus().catch(() => null);
    if (said) {
      return {
        look: { ...said, node: input.node },
        source: "rpc-fallback",
        rpcCalls: 1,
      };
    }
  }

  if (svmTx && !svmTx.ok && svmTx.slot > 0) {
    return {
      look: {
        status: "failed",
        error: input.explainError({ err: svmTx.err }),
        slot: svmTx.slot,
        node: input.node,
      },
      source: "blood-svm",
      rpcCalls: 0,
    };
  }

  if (input.node) {
    return {
      look: { status: "pending", node: input.node },
      source: "blood-node",
      rpcCalls: 0,
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// 4. Zero-RPC Token DAS Fast Path (`/market/rpc/asset/<mint>`)
// ---------------------------------------------------------------------------

/**
 * Parses a Blood SVM `/market/rpc/asset/<mint>` response into a `Token` plus `uri` and `tokenProgram`.
 * Returns null unless `found === true`, the mint ID matches, and `decimals` is a valid integer in 0..18.
 */
export function parseSvmDasAsset(raw: unknown, expectedMint?: string): SvmDasToken | null {
  if (!isPlainObject(raw)) return null;
  if (raw.found !== true) return null;
  if (expectedMint && isValidAddress(raw.id) && raw.id !== expectedMint) return null;
  if (
    typeof raw.decimals !== "number" ||
    !Number.isInteger(raw.decimals) ||
    raw.decimals < 0 ||
    raw.decimals > 18
  ) {
    return null;
  }

  const asset = parseSvmAsset(raw, expectedMint);
  if (!asset || !asset.found || !isValidAddress(asset.id)) return null;
  if (expectedMint && asset.id !== expectedMint) return null;

  const fallback = short(asset.id, 4);
  const rawSymbol = plain(asset.symbol, 14);
  const rawName = plain(asset.name, 40);
  const symbol = asset.id === SOL_MINT ? "SOL" : rawSymbol || fallback;
  const name = asset.id === SOL_MINT ? "Solana" : rawName || symbol;

  const token: Token = {
    mint: asset.id,
    symbol,
    name,
    image: null,
    decimals: raw.decimals,
    newer: asset.tokenProgram === TOKEN_2022_PROGRAM_ID,
    price: isPositivePrice(asset.priceUsd) ? asset.priceUsd : null,
  };

  return {
    token,
    uri: asset.uri.length > 0 ? asset.uri : null,
    tokenProgram: asset.tokenProgram,
    asset,
  };
}

/**
 * Queries Blood SVM `/market/rpc/asset/<mint>` in parallel for unknown mints so callers only fall
 * back to upstream RPC `getMultipleAccounts` for mints Blood SVM did not resolve.
 */
export async function hydrateMintsViaSvmDas(
  mints: readonly string[],
  readAssetRaw: (mint: string) => Promise<unknown>,
): Promise<DasHydrationResult> {
  const unique = [...new Set(mints)];
  const dasByMint = new Map<string, SvmDasToken>();
  const missingMints: string[] = [];

  await Promise.all(
    unique.map(async (mint) => {
      if (!isValidAddress(mint)) {
        missingMints.push(mint);
        return;
      }
      const raw = await readAssetRaw(mint).catch(() => null);
      const parsed = parseSvmDasAsset(raw, mint);
      if (parsed) {
        dasByMint.set(mint, parsed);
      } else {
        missingMints.push(mint);
      }
    }),
  );

  return { dasByMint, missingMints };
}
