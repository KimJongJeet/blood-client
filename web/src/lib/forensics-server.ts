import "server-only";
import {
  analyzeForensics,
  type BirthBundlersResult,
  extractBirthBundlersFromTxs,
  extractSolFunder,
  type ForensicsHolderInput,
  type ForensicsReport,
  type NodeForensics,
  parseNodeForensics,
  type SolFunderInfo,
} from "./forensics-read";
import { readMarket } from "./node";
import { ADDRESS } from "./rpc";
import { isBurnAddress, isLockAccount, MARKET_AUTHORITIES } from "./safety-read";

// Server-side on-chain forensics orchestrator combining Blood node's live holder/transfer index
// with bounded parallel Helius `getTransactionsForAddress` funding and birth-slot queries.

const FUNDING_CACHE_MAX = 2_000;
const FUNDING_TTL_MS = 10 * 60_000;
const FUNDING_EMPTY_TTL_MS = 60_000;
const FUNDING_TIMEOUT_MS = 3_000;
const FUNDING_CONCURRENCY = 8;
const MAX_FUNDING_LOOKUPS = 20;
const MAX_TOP_HOLDERS = 25;
const MIN_MEANINGFUL_SOL = 0.001;

const BIRTH_TIMEOUT_MS = 2_500;
const BIRTH_TX_LIMIT = 25;

const CACHE_MAX = 300;
const CACHE_TTL_MS = 30_000;

type TxPage = { data?: unknown[] };
type FundingCacheEntry = { until: number; pending: Promise<SolFunderInfo | null> };
type ReportCacheEntry = { until: number; pending: Promise<ForensicsReport | null> };

const fundingCache = new Map<string, FundingCacheEntry>();
const reportCache = new Map<string, ReportCacheEntry>();

function rpcEndpoint(): string | null {
  const explicit = process.env.RPC_URL;
  if (explicit) return explicit;
  const key = process.env.HELIUS_API_KEY;
  return key ? `https://mainnet.helius-rpc.com/?api-key=${key}` : null;
}

async function rpcWithTimeout<T>(method: string, params: unknown[], timeoutMs: number): Promise<T | null> {
  const endpoint = rpcEndpoint();
  if (!endpoint) return null;
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { result?: T; error?: unknown };
    if (payload.error || payload.result === undefined) return null;
    return payload.result;
  } catch {
    return null;
  }
}

function pruneCache<T extends { until: number }>(cache: Map<string, T>, max: number, now: number): void {
  if (cache.size < max) return;
  for (const [key, entry] of cache) {
    if (entry.until <= now) cache.delete(key);
  }
  while (cache.size >= max) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

async function readNodeForensics(mint: string): Promise<NodeForensics | null> {
  const raw = await readMarket(`/market/forensics/${mint}`, 5);
  if (typeof raw !== "string") return null;
  try {
    return parseNodeForensics(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function fetchWalletFunderFresh(wallet: string): Promise<{ info: SolFunderInfo | null; failed: boolean }> {
  const page = await rpcWithTimeout<TxPage>(
    "getTransactionsForAddress",
    [
      wallet,
      {
        transactionDetails: "full",
        encoding: "jsonParsed",
        maxSupportedTransactionVersion: 1,
        sortOrder: "asc",
        limit: 3,
        filters: { status: "succeeded" },
      },
    ],
    FUNDING_TIMEOUT_MS,
  );

  if (!page || !Array.isArray(page.data)) {
    return { info: null, failed: true };
  }

  let fallback: SolFunderInfo | null = null;
  for (const tx of page.data) {
    const parsed = extractSolFunder(tx, wallet);
    if (!parsed.funder) continue;
    if (parsed.fundedSol >= MIN_MEANINGFUL_SOL) {
      return { info: parsed, failed: false };
    }
    if (!fallback) fallback = parsed;
  }

  return { info: fallback, failed: false };
}

function fetchWalletFunderCached(wallet: string): Promise<SolFunderInfo | null> {
  const now = Date.now();
  const cached = fundingCache.get(wallet);
  if (cached && cached.until > now) return cached.pending;

  pruneCache(fundingCache, FUNDING_CACHE_MAX, now);

  let entry!: FundingCacheEntry;
  const pending = fetchWalletFunderFresh(wallet).then(
    ({ info, failed }) => {
      if (fundingCache.get(wallet) !== entry) return info;
      if (failed) {
        fundingCache.delete(wallet);
      } else {
        entry.until = Date.now() + (info ? FUNDING_TTL_MS : FUNDING_EMPTY_TTL_MS);
      }
      return info;
    },
    () => {
      if (fundingCache.get(wallet) === entry) fundingCache.delete(wallet);
      return null;
    },
  );

  entry = { until: now + FUNDING_TTL_MS, pending };
  fundingCache.delete(wallet);
  fundingCache.set(wallet, entry);
  return pending;
}

async function fetchBirthBundlers(mint: string): Promise<BirthBundlersResult | null> {
  const page = await rpcWithTimeout<TxPage>(
    "getTransactionsForAddress",
    [
      mint,
      {
        transactionDetails: "full",
        encoding: "jsonParsed",
        maxSupportedTransactionVersion: 1,
        sortOrder: "asc",
        limit: BIRTH_TX_LIMIT,
        filters: { status: "succeeded" },
      },
    ],
    BIRTH_TIMEOUT_MS,
  );
  if (!page || !Array.isArray(page.data)) return null;
  return extractBirthBundlersFromTxs(page.data, mint);
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;

  async function run(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await worker(items[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => run());
  await Promise.all(workers);
  return out;
}

function isExcludedWallet(address: string, excludeOwners: ReadonlySet<string>): boolean {
  return (
    !ADDRESS.test(address) ||
    excludeOwners.has(address) ||
    MARKET_AUTHORITIES.has(address) ||
    isBurnAddress(address) ||
    isLockAccount(address)
  );
}

async function resolveFresh(params: {
  mint: string;
  creator: string | null;
  madeAt: number | null;
  supply: number | null;
  excludeOwners: Set<string>;
  fallbackHolders?: { address: string; pct: number }[];
}): Promise<ForensicsReport | null> {
  const nodeData = await readNodeForensics(params.mint);

  const creator =
    (params.creator && ADDRESS.test(params.creator) ? params.creator : null) ??
    nodeData?.maker ??
    null;
  const supply =
    (nodeData?.supply && nodeData.supply > 0 ? nodeData.supply : null) ??
    (params.supply && Number.isFinite(params.supply) && params.supply > 0 ? params.supply : null);

  const nodeWalletsByAddr = new Map(
    (nodeData?.wallets ?? []).map((w) => [w.address, w]),
  );

  let holders: ForensicsHolderInput[] = [];
  let hasWholeBuysData = false;

  if (nodeData?.whole && supply && supply > 0) {
    holders = nodeData.wallets
      .filter((w) => w.amount > 0 && !isExcludedWallet(w.address, params.excludeOwners))
      .map((w) => ({
        address: w.address,
        pct: Math.min(100, (w.amount / supply) * 100),
        firstSlot: w.firstSlot,
        buys: w.buys,
        sells: w.sells,
        receivedAmount: w.received,
        receivedPct: Math.min(100, (w.received / supply) * 100),
        early: w.early,
      }))
      .sort((a, b) => b.pct - a.pct)
      .slice(0, MAX_TOP_HOLDERS);
    if (holders.length > 0) hasWholeBuysData = true;
  }

  if (holders.length === 0 && Array.isArray(params.fallbackHolders)) {
    const mergedFallback = new Map<string, number>();
    for (const entry of params.fallbackHolders) {
      if (!entry || isExcludedWallet(entry.address, params.excludeOwners)) continue;
      if (typeof entry.pct !== "number" || !Number.isFinite(entry.pct) || entry.pct <= 0) continue;
      mergedFallback.set(entry.address, (mergedFallback.get(entry.address) ?? 0) + entry.pct);
    }

    holders = [...mergedFallback.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_TOP_HOLDERS)
      .map(([address, pct]) => {
        const nodeWallet = nodeWalletsByAddr.get(address);
        return {
          address,
          pct: Math.min(100, pct),
          firstSlot: nodeWallet?.firstSlot ?? null,
          buys: nodeWallet?.buys ?? 0,
          sells: nodeWallet?.sells ?? 0,
          receivedAmount: nodeWallet?.received ?? 0,
          receivedPct:
            nodeWallet && nodeWallet.received > 0 && supply && supply > 0
              ? Math.min(100, (nodeWallet.received / supply) * 100)
              : 0,
          early: nodeWallet?.early ?? false,
        };
      });
  }

  if (holders.length === 0) return null;

  const needBirthRpc = !nodeData || !nodeData.whole || nodeData.birthSlot === null;
  const fundingTargets = holders.slice(0, MAX_FUNDING_LOOKUPS).map((h) => h.address);

  const [birthResult, fundingResults] = await Promise.all([
    needBirthRpc ? fetchBirthBundlers(params.mint) : Promise.resolve(null),
    mapConcurrent(fundingTargets, FUNDING_CONCURRENCY, (wallet) => fetchWalletFunderCached(wallet)),
  ]);

  const funders = new Map<string, SolFunderInfo>();
  for (let i = 0; i < fundingTargets.length; i++) {
    const info = fundingResults[i];
    if (info) funders.set(fundingTargets[i], info);
  }

  const birthSlot = nodeData?.birthSlot ?? birthResult?.birthSlot ?? null;
  const madeAt = params.madeAt ?? birthResult?.madeAt ?? null;

  return analyzeForensics({
    creator,
    birthSlot,
    madeAt,
    supply,
    hasWholeBuysData,
    holders,
    transfers: nodeData?.transfers ?? [],
    funders,
    earlySlots: birthResult?.byWallet,
    excludeOwners: params.excludeOwners,
  });
}

/**
 * Computes a cached on-chain forensics report (funding graph, bundlers, hidden splits, fresh wallets,
 * and bridge/mixer/CEX clusters) for any Solana SPL token mint.
 */
export async function analyzeCoinForensics(params: {
  mint: string;
  creator: string | null;
  madeAt: number | null;
  supply: number | null;
  excludeOwners: Set<string>;
  fallbackHolders?: { address: string; pct: number }[];
}): Promise<ForensicsReport | null> {
  if (!ADDRESS.test(params.mint)) return null;

  const now = Date.now();
  const cached = reportCache.get(params.mint);
  if (cached && cached.until > now) return cached.pending;

  pruneCache(reportCache, CACHE_MAX, now);

  let entry!: ReportCacheEntry;
  const pending = resolveFresh(params).then(
    (report) => {
      if (reportCache.get(params.mint) !== entry) return report;
      if (!report) {
        reportCache.delete(params.mint);
      } else {
        entry.until = Date.now() + CACHE_TTL_MS;
      }
      return report;
    },
    () => {
      if (reportCache.get(params.mint) === entry) reportCache.delete(params.mint);
      return null;
    },
  );

  entry = { until: now + CACHE_TTL_MS, pending };
  reportCache.delete(params.mint);
  reportCache.set(params.mint, entry);
  return pending;
}
