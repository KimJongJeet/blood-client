import "server-only";
import { type ExplorerFundingEdge, parseSvmAddress } from "./explorer-read";
import {
  analyzeForensics,
  type BirthBundlersResult,
  extractBirthBundlersFromTxs,
  extractSolFunder,
  type ForensicsHolderInput,
  type ForensicsReport,
  KNOWN_FUNDERS,
  type NodeForensics,
  parseNodeForensics,
  type SolFunderInfo,
} from "./forensics-read";
import { readMarket } from "./node";
import { ADDRESS, isPrimaryRpcBlocked, markPrimaryRpcBlocked } from "./rpc";
import { isBurnAddress, isLockAccount, MARKET_AUTHORITIES } from "./safety-read";

// Server-side on-chain forensics orchestrator prioritizing Blood SVM's zero-RPC holder/transfer/funder
// indexes (`/market/forensics/<mint>` + `/market/explorer/address/<wallet>` 800k-funder ring),
// falling back to bounded parallel Helius `getTransactionsForAddress` queries ONLY for wallets
// still missing funding ancestry when RPC fallback is allowed.

const FUNDING_CACHE_MAX = 4_000;
const FUNDING_TTL_MS = 10 * 60_000;
const FUNDING_EMPTY_TTL_MS = 60_000;
const SVM_FUNDING_EMPTY_TTL_MS = 30_000;
const FUNDING_TIMEOUT_MS = 2_400;
const FUNDING_CONCURRENCY = 10;
const SVM_FUNDING_CONCURRENCY = 10;
const SVM_UNREACHABLE_THRESHOLD = 3;
const MAX_FUNDING_LOOKUPS = 28;
const MAX_GRANDPARENT_LOOKUPS = 12;
const MAX_TOP_HOLDERS = 48;
const MIN_MEANINGFUL_SOL = 0.001;

const BIRTH_TIMEOUT_MS = 2_500;
const BIRTH_TX_LIMIT = 40;

const CACHE_MAX = 300;
const CACHE_TTL_MS = 30_000;

type TxPage = { data?: unknown[] };
type FundingCacheEntry = { until: number; pending: Promise<SolFunderInfo | null> };
type ReportCacheEntry = { until: number; pending: Promise<ForensicsReport | null> };
type SvmReachabilityState = { reachableCount: number; unreachableCount: number };

const svmFundingCache = new Map<string, FundingCacheEntry>();
const fundingCache = new Map<string, FundingCacheEntry>();
const reportCache = new Map<string, ReportCacheEntry>();
let heliusTxMethodUnsupported = false;

function rpcEndpoint(): string | null {
  const explicit = process.env.RPC_URL;
  if (explicit) return explicit;
  const key = process.env.HELIUS_API_KEY;
  return key ? `https://mainnet.helius-rpc.com/?api-key=${key}` : null;
}

function canCallHelius(skipRpc?: boolean): boolean {
  return !skipRpc && !isPrimaryRpcBlocked() && !heliusTxMethodUnsupported && rpcEndpoint() !== null;
}

async function rpcWithTimeout<T>(method: string, params: unknown[], timeoutMs: number): Promise<T | null> {
  const endpoint = rpcEndpoint();
  if (!endpoint || isPrimaryRpcBlocked() || heliusTxMethodUnsupported) return null;
  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 402 || response.status === 403) {
        markPrimaryRpcBlocked();
      }
      return null;
    }
    const payload = (await response.json()) as {
      result?: T;
      error?: { code?: unknown; message?: string };
    };
    if (payload.error || payload.result === undefined) {
      const code = payload.error?.code;
      const msg = payload.error?.message ?? "";
      if (
        code === -32401 ||
        code === -32403 ||
        /api.?key|credit|forbidden|unauthorized|disabled/i.test(msg)
      ) {
        markPrimaryRpcBlocked();
      } else if (code === -32601) {
        heliusTxMethodUnsupported = true;
      }
      return null;
    }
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
  try {
    const raw = await readMarket(`/market/forensics/${mint}`, 5);
    if (typeof raw !== "string") return null;
    return parseNodeForensics(JSON.parse(raw));
  } catch {
    return null;
  }
}

function edgeToSolFunderInfo(edge: ExplorerFundingEdge): SolFunderInfo {
  const known = KNOWN_FUNDERS.get(edge.funder);
  const fundedAt =
    edge.at !== null && Number.isFinite(edge.at) && edge.at > 0
      ? edge.at > 1e12
        ? Math.floor(edge.at / 1000)
        : Math.floor(edge.at)
      : null;
  return {
    funder: edge.funder,
    fundedAt,
    fundedSol: Math.round(edge.sol * 1e6) / 1e6,
    funderLabel: edge.funderLabel ?? known?.label ?? null,
    funderKind: edge.funderKind ?? known?.kind ?? "wallet",
  };
}

function seedSvmFundingCacheHit(wallet: string, info: SolFunderInfo): void {
  const now = Date.now();
  pruneCache(svmFundingCache, FUNDING_CACHE_MAX, now);
  svmFundingCache.delete(wallet);
  svmFundingCache.set(wallet, {
    until: now + FUNDING_TTL_MS,
    pending: Promise.resolve(info),
  });
}

async function fetchSvmWalletFundingFresh(
  wallet: string,
  svmChainFunders: Map<string, SolFunderInfo>,
  svmState: SvmReachabilityState,
): Promise<{ info: SolFunderInfo | null; unreachable: boolean }> {
  try {
    const raw = await readMarket(`/market/explorer/address/${wallet}`, 5);
    if (raw === undefined) {
      svmState.unreachableCount += 1;
      return { info: null, unreachable: true };
    }
    svmState.reachableCount += 1;
    if (raw === null) {
      return { info: null, unreachable: false };
    }

    const parsed = parseSvmAddress(wallet, JSON.parse(raw));
    if (!parsed || parsed.fundingChain.length === 0) {
      return { info: null, unreachable: false };
    }

    let direct: SolFunderInfo | null = null;
    for (const edge of parsed.fundingChain) {
      if (!ADDRESS.test(edge.wallet) || !ADDRESS.test(edge.funder) || edge.wallet === edge.funder) continue;
      const info = edgeToSolFunderInfo(edge);
      if (!svmChainFunders.has(edge.wallet)) {
        svmChainFunders.set(edge.wallet, info);
      }
      if (edge.wallet === wallet) {
        if (!direct) direct = info;
      } else {
        // Pre-seed ancestor hops (Hop-2 grandparent, Hop-3) in the zero-RPC SVM cache as well.
        seedSvmFundingCacheHit(edge.wallet, info);
      }
    }

    return { info: direct, unreachable: false };
  } catch {
    return { info: null, unreachable: false };
  }
}

function fetchSvmWalletFundingCached(
  wallet: string,
  svmChainFunders: Map<string, SolFunderInfo>,
  svmState: SvmReachabilityState,
): Promise<SolFunderInfo | null> {
  const fromChain = svmChainFunders.get(wallet);
  if (fromChain) return Promise.resolve(fromChain);

  const now = Date.now();
  const cached = svmFundingCache.get(wallet);
  if (cached && cached.until > now) return cached.pending;

  if (svmState.unreachableCount >= SVM_UNREACHABLE_THRESHOLD && svmState.reachableCount === 0) {
    return Promise.resolve(null);
  }

  pruneCache(svmFundingCache, FUNDING_CACHE_MAX, now);

  let entry!: FundingCacheEntry;
  const pending = fetchSvmWalletFundingFresh(wallet, svmChainFunders, svmState).then(
    ({ info, unreachable }) => {
      if (svmFundingCache.get(wallet) !== entry) return info;
      if (unreachable) {
        svmFundingCache.delete(wallet);
      } else {
        entry.until = Date.now() + (info ? FUNDING_TTL_MS : SVM_FUNDING_EMPTY_TTL_MS);
      }
      return info;
    },
    () => {
      if (svmFundingCache.get(wallet) === entry) svmFundingCache.delete(wallet);
      return null;
    },
  );

  entry = { until: now + FUNDING_TTL_MS, pending };
  svmFundingCache.delete(wallet);
  svmFundingCache.set(wallet, entry);
  return pending;
}

/**
 * Checks Blood SVM `/market/explorer/address/<wallet>` (`fundingChain`, 0 RPC) for any wallets
 * missing funding edges from `nodeData.funders`, populating `targetMap` and seeding any multi-hop
 * ancestors into `svmChainFunders`. Returns only the wallets still unresolved after Blood SVM.
 */
async function resolveFundersFromSvmExplorer(
  wallets: readonly string[],
  targetMap: Map<string, SolFunderInfo>,
  svmChainFunders: Map<string, SolFunderInfo>,
  svmState: SvmReachabilityState,
): Promise<string[]> {
  if (wallets.length === 0) return [];

  const results = await mapConcurrent(wallets, SVM_FUNDING_CONCURRENCY, (wallet) =>
    fetchSvmWalletFundingCached(wallet, svmChainFunders, svmState),
  );

  const unresolved: string[] = [];
  for (let i = 0; i < wallets.length; i++) {
    const wallet = wallets[i];
    const info = results[i] ?? svmChainFunders.get(wallet) ?? null;
    if (info) {
      targetMap.set(wallet, info);
    } else {
      unresolved.push(wallet);
    }
  }
  return unresolved;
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
  nodeData?: NodeForensics | null;
  skipRpc?: boolean;
}): Promise<ForensicsReport | null> {
  const nodeData = params.nodeData !== undefined ? params.nodeData : await readNodeForensics(params.mint);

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

  if (holders.length === 0) {
    const mergedFallback = new Map<string, number>();
    if (Array.isArray(params.fallbackHolders)) {
      for (const entry of params.fallbackHolders) {
        if (!entry || isExcludedWallet(entry.address, params.excludeOwners)) continue;
        if (typeof entry.pct !== "number" || !Number.isFinite(entry.pct) || entry.pct <= 0) continue;
        mergedFallback.set(entry.address, (mergedFallback.get(entry.address) ?? 0) + entry.pct);
      }
    }

    // Never use synthetic `whole === false` pre-tracking balances from Blood node; rely strictly on
    // RPC-verified `fallbackHolders` balances while enriching each wallet with Blood node slot/buy/sell/received data.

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

  const heliusAllowed = canCallHelius(params.skipRpc);
  const needBirthRpc = heliusAllowed && (!nodeData || !nodeData.whole || nodeData.birthSlot === null);
  const fundingTargets = holders.slice(0, MAX_FUNDING_LOOKUPS).map((h) => h.address);
  const fundingTargetSet = new Set(fundingTargets);

  // Always trace the token creator in Hop-1 even if the creator sold to 0% and is absent from `holders`.
  if (creator && !isExcludedWallet(creator, params.excludeOwners) && !fundingTargetSet.has(creator)) {
    fundingTargets.push(creator);
    fundingTargetSet.add(creator);
  }

  // 3-tier funding waterfall for Hop-1:
  //   1. Blood SVM `nodeData.funders` from `/market/forensics/<mint>` (0 RPC, already in memory)
  //   2. Blood SVM `/market/explorer/address/<wallet>` 800k-funder ring (`fundingChain`, 0 RPC)
  //   3. Helius `getTransactionsForAddress` fallback ONLY for wallets still missing when RPC is allowed
  const nodeFunders = nodeData?.funders;
  const funders = new Map<string, SolFunderInfo>();
  const svmChainFunders = new Map<string, SolFunderInfo>();
  const svmState: SvmReachabilityState = { reachableCount: 0, unreachableCount: 0 };

  const resolveHop1Funders = async (): Promise<void> => {
    const missingFromNode: string[] = [];
    for (const wallet of fundingTargets) {
      const fromNode = nodeFunders?.get(wallet);
      if (fromNode) {
        funders.set(wallet, fromNode);
      } else {
        missingFromNode.push(wallet);
      }
    }

    if (missingFromNode.length === 0) return;

    const rpcFundingTargets = await resolveFundersFromSvmExplorer(
      missingFromNode,
      funders,
      svmChainFunders,
      svmState,
    );

    if (rpcFundingTargets.length > 0 && canCallHelius(params.skipRpc)) {
      const fundingResults = await mapConcurrent(
        rpcFundingTargets,
        FUNDING_CONCURRENCY,
        (wallet) => fetchWalletFunderCached(wallet),
      );
      for (let i = 0; i < rpcFundingTargets.length; i++) {
        const info = fundingResults[i];
        if (info) funders.set(rpcFundingTargets[i], info);
      }
    }
  };

  const [birthResult] = await Promise.all([
    needBirthRpc ? fetchBirthBundlers(params.mint) : Promise.resolve(null),
    resolveHop1Funders(),
  ]);

  const creatorFunder: SolFunderInfo | null = creator ? (funders.get(creator) ?? null) : null;

  // Hop-2 grandparent tracing: trace unique private parent wallets (wallet/null kind, non-excluded),
  // prioritizing creator's parent funder first, then shared parents (2+ holders) and largest holder shares.
  const holderPctByAddr = new Map<string, number>(holders.map((h) => [h.address, h.pct]));
  const isPrivateParent = (info: SolFunderInfo | null | undefined): info is SolFunderInfo & { funder: string } =>
    Boolean(
      info &&
      info.funder &&
      (info.funderKind === "wallet" || info.funderKind === null) &&
      !isExcludedWallet(info.funder, params.excludeOwners),
    );

  const grandparents = new Map<string, SolFunderInfo>();
  const parentStats = new Map<
    string,
    { isCreatorParent: boolean; holderCount: number; maxHolderPct: number; totalHolderPct: number }
  >();

  for (const [wallet, info] of funders) {
    if (wallet === creator && !holderPctByAddr.has(wallet)) continue;
    if (!isPrivateParent(info)) continue;
    const parentAddr = info.funder;
    if (fundingTargetSet.has(parentAddr)) {
      const already = funders.get(parentAddr);
      if (already) grandparents.set(parentAddr, already);
      continue;
    }
    const holderPct = holderPctByAddr.get(wallet) ?? 0;
    const prev = parentStats.get(parentAddr);
    if (!prev) {
      parentStats.set(parentAddr, {
        isCreatorParent: false,
        holderCount: 1,
        maxHolderPct: holderPct,
        totalHolderPct: holderPct,
      });
    } else {
      prev.holderCount += 1;
      prev.maxHolderPct = Math.max(prev.maxHolderPct, holderPct);
      prev.totalHolderPct += holderPct;
    }
  }

  if (isPrivateParent(creatorFunder)) {
    const creatorParent = creatorFunder.funder;
    if (fundingTargetSet.has(creatorParent)) {
      const already = funders.get(creatorParent);
      if (already) grandparents.set(creatorParent, already);
    } else {
      const prev = parentStats.get(creatorParent);
      if (prev) {
        prev.isCreatorParent = true;
      } else {
        parentStats.set(creatorParent, {
          isCreatorParent: true,
          holderCount: 0,
          maxHolderPct: 0,
          totalHolderPct: 0,
        });
      }
    }
  }

  const grandparentTargets = [...parentStats.entries()]
    .sort(([, a], [, b]) => {
      if (a.isCreatorParent !== b.isCreatorParent) return a.isCreatorParent ? -1 : 1;
      const aShared = a.holderCount >= 2 ? 1 : 0;
      const bShared = b.holderCount >= 2 ? 1 : 0;
      if (aShared !== bShared) return bShared - aShared;
      if (a.holderCount !== b.holderCount) return b.holderCount - a.holderCount;
      if (a.totalHolderPct !== b.totalHolderPct) return b.totalHolderPct - a.totalHolderPct;
      return b.maxHolderPct - a.maxHolderPct;
    })
    .slice(0, MAX_GRANDPARENT_LOOKUPS)
    .map(([addr]) => addr);

  if (grandparentTargets.length > 0) {
    // 3-tier funding waterfall for Hop-2 grandparents:
    //   1. Blood SVM `nodeData.funders` or ancestor edges already captured from Hop-1 `fundingChain` (0 RPC)
    //   2. Blood SVM `/market/explorer/address/<parent>` 800k-funder ring (0 RPC)
    //   3. Helius `getTransactionsForAddress` fallback ONLY for parents still unresolved when RPC is allowed
    const missingGrandparents: string[] = [];
    for (const parent of grandparentTargets) {
      const fromSvm = nodeFunders?.get(parent) ?? svmChainFunders.get(parent);
      if (fromSvm) {
        grandparents.set(parent, fromSvm);
      } else {
        missingGrandparents.push(parent);
      }
    }

    const rpcGrandparents =
      missingGrandparents.length > 0
        ? await resolveFundersFromSvmExplorer(
            missingGrandparents,
            grandparents,
            svmChainFunders,
            svmState,
          )
        : [];

    if (rpcGrandparents.length > 0 && canCallHelius(params.skipRpc)) {
      const grandparentResults = await mapConcurrent(
        rpcGrandparents,
        FUNDING_CONCURRENCY,
        (parent) => fetchWalletFunderCached(parent),
      );
      for (let i = 0; i < rpcGrandparents.length; i++) {
        const gpInfo = grandparentResults[i];
        if (gpInfo) grandparents.set(rpcGrandparents[i], gpInfo);
      }
    }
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
    grandparents,
    creatorFunder,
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
  nodeData?: NodeForensics | null;
  skipRpc?: boolean;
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
