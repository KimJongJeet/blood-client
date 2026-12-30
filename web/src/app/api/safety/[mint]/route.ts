import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { accountOf, TOKEN, TOKEN_2022, WSOL } from "@/lib/amm";
import { bloodGetMultipleAccounts, bloodGetTokenSupply } from "@/lib/blood-chain";
import { type BloodSource, mergeBloodSources } from "@/lib/blood-rpc";
import { parseNodeForensics } from "@/lib/forensics-read";
import { analyzeCoinForensics } from "@/lib/forensics-server";
import { readMarket } from "@/lib/node";
import { type Ours, readCoins, readOurHolders, readOurPools, stillOnCurve } from "@/lib/ours-read";
import { isTooMuch } from "@/lib/pace";
import { curveOf, poolOf } from "@/lib/pump-trade";
import { type Account, ADDRESS, bytesOf, refuse, rpc } from "@/lib/rpc";
import {
  type ChainHolder,
  classifyLpLock,
  computeHolderConcentration,
  isBurnAddress,
  isLockAccount,
  type LpHolder,
  MARKET_AUTHORITIES,
  MARKET_PROGRAMS,
  METAPLEX_PROGRAM,
  parseMetaplexMutable,
  parseMintSafety,
  parsePoolLpState,
  parsePumpCurve,
  parseTokenAccount,
  type PoolLpState,
  type SafetyReport,
  scoreSafety,
} from "@/lib/safety-read";

export const dynamic = "force-dynamic";

const METAPLEX_ID = new PublicKey(METAPLEX_PROGRAM);
const CACHE_MAX = 500;
const HIT_TTL_MS = 30_000;
const DEGRADED_TTL_MS = 10_000;
const NOT_FOUND_TTL_MS = 10_000;
const TOP_ACCOUNTS_LIMIT = 20;
const EXTRA_POOLS_LIMIT = 5;
const OUR_HOLDERS_LIMIT = 50;

const CACHE_OK = "public, max-age=0, s-maxage=30, stale-while-revalidate=120";
const CACHE_DEGRADED = "public, max-age=0, s-maxage=10, stale-while-revalidate=30";
const CACHE_NOT_FOUND = "public, max-age=0, s-maxage=30";

type SafetyOutcome =
  | { status: 200; report: SafetyReport; source: BloodSource; rpcCalls: number; degraded?: boolean }
  | { status: 404; cacheable: boolean }
  | { status: 502 };

type CacheEntry = {
  until: number;
  pending: Promise<SafetyOutcome>;
};

type TokenAmountEntry = {
  address: string;
  amount: string;
};

type TokenLargestResult = {
  value: TokenAmountEntry[];
};

type BloodTracker = {
  sources: BloodSource[];
  rpcCalls: number;
};

function recordBlood(tracker: BloodTracker, source: BloodSource, rpcCalls: number): void {
  tracker.sources.push(source);
  tracker.rpcCalls += rpcCalls;
}

/** Bounded single-flight in-memory cache so concurrent safety queries coalesce cleanly. */
const inflight = new Map<string, CacheEntry>();

/** Null where there is no account, undefined where nobody can tell right now. */
async function fetchAccounts(addresses: string[], tracker: BloodTracker): Promise<(Account | null | undefined)[]> {
  if (addresses.length === 0) return [];
  const res = await bloodGetMultipleAccounts(addresses);
  recordBlood(tracker, res.source, res.rpcCalls);
  return res.value;
}

async function fetchAccountsSafe(addresses: string[], tracker: BloodTracker): Promise<(Account | null | undefined)[] | null> {
  if (addresses.length === 0) return [];
  try {
    return await fetchAccounts(addresses, tracker);
  } catch {
    return null;
  }
}

async function fetchTokenSupplySafe(mint: string, tracker: BloodTracker): Promise<bigint | null> {
  try {
    const res = await bloodGetTokenSupply(mint);
    recordBlood(tracker, res.source, res.rpcCalls);
    return BigInt(res.value.amount);
  } catch {
    return null;
  }
}

async function fetchLargestAccountsSafe(mint: string, tracker: BloodTracker): Promise<TokenAmountEntry[] | null> {
  try {
    const res = await rpc<TokenLargestResult>("getTokenLargestAccounts", mint, { commitment: "confirmed" });
    recordBlood(tracker, "rpc-fallback", 1);
    return Array.isArray(res.value) ? res.value.slice(0, TOP_ACCOUNTS_LIMIT) : null;
  } catch {
    return null;
  }
}

function parseJsonSafe(raw: string | null | undefined): unknown {
  if (typeof raw !== "string") return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseBigIntSafe(value: string): bigint {
  try {
    return BigInt(value);
  } catch {
    return 0n;
  }
}

type RawNodeHolder = {
  address: string;
  kind: "wallet" | "curve" | "pool";
  amount: number;
};

/**
 * Extracts positive-balance holders from Blood node `/market/holders/<mint>` — using `readOurHolders`
 * when the coin is `whole`, and falling back to raw non-zero wallet rows for older coins so the
 * forensics graph can still merge Blood node holders with live RPC largest accounts.
 */
function extractNodeHolders(
  ourHolders: ReturnType<typeof readOurHolders>,
  holdersJson: unknown,
): RawNodeHolder[] {
  if (ourHolders !== null) {
    return ourHolders.map((h) => ({
      address: h.address,
      kind: h.kind === "curve" ? "curve" : h.kind === "pool" ? "pool" : "wallet",
      amount: h.amount,
    }));
  }
  if (!holdersJson || typeof holdersJson !== "object" || Array.isArray(holdersJson)) return [];
  const wallets = (holdersJson as { wallets?: unknown }).wallets;
  if (!Array.isArray(wallets)) return [];
  const out: RawNodeHolder[] = [];
  for (const row of wallets) {
    if (!Array.isArray(row)) continue;
    const address = row[0];
    const kindNum = row[1];
    const amount = row[2];
    if (typeof address !== "string" || !ADDRESS.test(address)) continue;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) continue;
    const kind = kindNum === 1 ? "curve" : kindNum === 2 ? "pool" : "wallet";
    out.push({ address, kind, amount });
  }
  return out;
}

async function resolveFresh(mint: string, mintKey: PublicKey): Promise<SafetyOutcome> {
  const tracker: BloodTracker = { sources: [], rpcCalls: 0 };
  const [metaplexPda] = PublicKey.findProgramAddressSync(
    [Buffer.from("metadata"), METAPLEX_ID.toBuffer(), mintKey.toBuffer()],
    METAPLEX_ID,
  );
  const pumpCurvePda = curveOf(mintKey);
  const pumpSwapPoolPda = poolOf(mintKey, WSOL);
  const pumpCurveAddr = pumpCurvePda.toBase58();
  const pumpSwapPoolAddr = pumpSwapPoolPda.toBase58();

  // Wave 1: query ONLY our Blood node first — zero RPC calls when Blood SVM already holds the full coin state.
  const [ofRaw, poolsRaw, holdersRaw, forensicsRaw] = await Promise.all([
    readMarket(`/market/of/${mint}`, 5),
    readMarket(`/market/pools/${mint}`, 5),
    readMarket(`/market/holders/${mint}`, 5),
    readMarket(`/market/forensics/${mint}`, 5),
  ]);

  const ourPage = readCoins(parseJsonSafe(ofRaw));
  const ours: Ours | null = ourPage?.coins.find((one) => one.market.mint === mint) ?? null;
  const ourPools = readOurPools(parseJsonSafe(poolsRaw));
  const holdersJson = parseJsonSafe(holdersRaw);
  const ourHolders = readOurHolders(holdersJson);
  const nodeHolders = extractNodeHolders(ourHolders, holdersJson);
  const nodeForensics = parseNodeForensics(parseJsonSafe(forensicsRaw));
  const nodeSafety = nodeForensics?.safety ?? null;
  const hasNodeWholeHolders = Boolean(ours?.whole && ourHolders !== null);

  const nodeOnBondingCurve = stillOnCurve(ours, ourPools);

  // Zero-RPC Fast Path: when Blood SVM has seen this coin from Block 0 (`whole`) AND decoded its live
  // mint authorities, Token-2022 extensions, and curve/LP burn state directly from SVM RAM, serve the
  // entire safety + 2-hop funding forensics report with ZERO RPC calls!
  if (hasNodeWholeHolders && ourHolders && nodeSafety && (nodeSafety.lockKind !== null || nodeOnBondingCurve)) {
    const excludeOwners = new Set<string>([pumpCurveAddr, pumpSwapPoolAddr]);
    for (const pool of ourPools?.pools ?? []) excludeOwners.add(pool.address);
    if (ours?.market.pool) excludeOwners.add(ours.market.pool);
    for (const h of nodeHolders) {
      if (h.kind === "curve" || h.kind === "pool" || isBurnAddress(h.address) || isLockAccount(h.address)) {
        excludeOwners.add(h.address);
      }
    }

    const supplyWhole = nodeForensics?.supply ?? ours?.market.supply ?? null;
    let top10Pct: number | null = ours?.market.top ?? null;
    let top1Pct: number | null = null;
    if (supplyWhole && supplyWhole > 0) {
      const nonMarket = ourHolders
        .filter((h) => h.kind !== "curve" && h.kind !== "pool" && !isBurnAddress(h.address) && !isLockAccount(h.address))
        .sort((a, b) => b.amount - a.amount);
      top1Pct = Math.min(100, ((nonMarket[0]?.amount ?? 0) / supplyWhole) * 100);
      if (top10Pct === null) {
        top10Pct = Math.min(100, (nonMarket.slice(0, 10).reduce((sum, h) => sum + h.amount, 0) / supplyWhole) * 100);
      }
    }

    const poolMadeAt =
      ourPools?.pools.reduce<number | null>(
        (earliest, pool) => (pool.made !== null && (earliest === null || pool.made < earliest) ? pool.made : earliest),
        null,
      ) ?? null;
    const madeAt = ours?.market.made ?? poolMadeAt;
    const creatorAddress = ours?.market.maker ?? nodeForensics?.maker ?? null;

    const forensics = await analyzeCoinForensics({
      mint,
      creator: creatorAddress,
      madeAt,
      supply: supplyWhole,
      excludeOwners,
      nodeData: nodeForensics,
      skipRpc: true,
    }).catch(() => null);

    const lockKind = nodeSafety.lockKind ?? (nodeOnBondingCurve ? "curve" : null);
    const locked = lockKind !== null ? (nodeSafety.locked ?? 100) : null;

    const report = scoreSafety({
      mintable: nodeSafety.mintable,
      freezable: nodeSafety.freezable,
      mutable: nodeSafety.mutable,
      transferFeePct: nodeSafety.transferFeePct,
      permanentDelegate: nodeSafety.permanentDelegate,
      transferHook: nodeSafety.transferHook,
      defaultFrozen: nodeSafety.defaultFrozen,
      closeAuthority: nodeSafety.closeAuthority,
      locked,
      lockKind,
      top10Pct,
      top1Pct,
      devPct: ours?.market.dev ?? null,
      snipersPct: ours?.market.snipers ?? null,
      lpMint: lockKind === "curve" ? null : nodeSafety.lpMint,
      forensics,
    });
    return { status: 200, report, source: "blood-svm", rpcCalls: 0 };
  }

  // Fallback path for older coins predating Blood SVM tracking (or mints not yet cached in SVM RAM).
  const coreAccounts = await fetchAccounts(
    [
      mint,
      metaplexPda.toBase58(),
      pumpCurveAddr,
      pumpSwapPoolAddr,
      SYSVAR_CLOCK_PUBKEY.toBase58(),
    ],
    tracker,
  ).catch(() => null);

  // A coin that the engine trades is there, even if it is younger than what the state server can tell.
  const [mintThere] = coreAccounts ?? [];
  if (!coreAccounts || mintThere === undefined || (mintThere === null && ours)) {
    // Even if every upstream RPC fails simultaneously, serve Blood SVM's own zero-RPC
    // holder distribution and forensics graph whenever our node tracks this coin.
    if (!ours && !ourPools && nodeHolders.length === 0) return { status: 502 };

    const excludeOwners = new Set<string>([pumpCurveAddr, pumpSwapPoolAddr]);
    for (const pool of ourPools?.pools ?? []) excludeOwners.add(pool.address);
    if (ours?.market.pool) excludeOwners.add(ours.market.pool);
    for (const h of nodeHolders) {
      if (h.kind === "curve" || h.kind === "pool" || isBurnAddress(h.address) || isLockAccount(h.address)) {
        excludeOwners.add(h.address);
      }
    }

    const supplyWhole = nodeForensics?.supply ?? ours?.market.supply ?? null;
    const onBondingCurve = nodeOnBondingCurve;

    let top10Pct: number | null = ours?.whole ? ours.market.top : null;
    let top1Pct: number | null = null;
    if (hasNodeWholeHolders && ourHolders && supplyWhole && supplyWhole > 0) {
      const nonMarket = ourHolders
        .filter((h) => h.kind !== "curve" && h.kind !== "pool" && !isBurnAddress(h.address) && !isLockAccount(h.address))
        .sort((a, b) => b.amount - a.amount);
      top1Pct = Math.min(100, ((nonMarket[0]?.amount ?? 0) / supplyWhole) * 100);
      top10Pct =
        ours?.market.top ??
        Math.min(100, (nonMarket.slice(0, 10).reduce((sum, h) => sum + h.amount, 0) / supplyWhole) * 100);
    }

    const poolMadeAt =
      ourPools?.pools.reduce<number | null>(
        (earliest, pool) => (pool.made !== null && (earliest === null || pool.made < earliest) ? pool.made : earliest),
        null,
      ) ?? null;
    const madeAt = ours?.market.made ?? poolMadeAt;

    const forensics = await analyzeCoinForensics({
      mint,
      creator: ours?.market.maker ?? nodeForensics?.maker ?? null,
      madeAt,
      supply: supplyWhole,
      excludeOwners,
      nodeData: nodeForensics,
      skipRpc: true,
    }).catch(() => null);

    const lockKind = nodeSafety?.lockKind ?? (onBondingCurve ? "curve" : null);
    const report = scoreSafety({
      mintable: nodeSafety?.mintable ?? null,
      freezable: nodeSafety?.freezable ?? null,
      mutable: nodeSafety?.mutable ?? null,
      transferFeePct: nodeSafety?.transferFeePct ?? null,
      permanentDelegate: nodeSafety?.permanentDelegate ?? false,
      transferHook: nodeSafety?.transferHook ?? false,
      defaultFrozen: nodeSafety?.defaultFrozen ?? false,
      closeAuthority: nodeSafety?.closeAuthority ?? false,
      locked: lockKind !== null ? (nodeSafety?.locked ?? 100) : null,
      lockKind,
      top10Pct,
      top1Pct,
      devPct: ours?.market.dev ?? null,
      snipersPct: ours?.market.snipers ?? null,
      lpMint: lockKind === "curve" ? null : (nodeSafety?.lpMint ?? null),
      forensics,
    });
    return {
      status: 200,
      report,
      source: hasNodeWholeHolders || nodeSafety ? "blood-svm" : "blood-node",
      rpcCalls: tracker.rpcCalls,
      degraded: true,
    };
  }

  const [mintAcc, metaplexAcc, pumpCurveAcc, pumpSwapPoolAcc, clockAcc] = coreAccounts;
  if (!mintAcc) return { status: 404, cacheable: true };

  let currentEpoch: bigint | undefined;
  if (clockAcc) {
    const clockBytes = bytesOf(clockAcc);
    if (clockBytes.length >= 24) {
      currentEpoch = new DataView(clockBytes.buffer, clockBytes.byteOffset, clockBytes.byteLength).getBigUint64(16, true);
    }
  }

  const mintSafety = parseMintSafety(bytesOf(mintAcc), mintAcc.owner, currentEpoch);
  if (!mintSafety) return { status: 404, cacheable: true };

  const metaplexMutable = metaplexAcc?.owner === METAPLEX_PROGRAM ? parseMetaplexMutable(bytesOf(metaplexAcc)) : null;
  const mutable = mintSafety.metadataMutable ?? metaplexMutable;

  // Blood SVM already holds every genesis-to-tip holder when `hasNodeWholeHolders` is true.
  const needLargestMintAccounts = mintSafety.supply > 0n && !hasNodeWholeHolders;

  const pumpCurve = pumpCurveAcc ? parsePumpCurve(pumpCurveAcc.owner, bytesOf(pumpCurveAcc)) : null;
  const pumpSwapState = pumpSwapPoolAcc ? parsePoolLpState(pumpSwapPoolAcc.owner, bytesOf(pumpSwapPoolAcc)) : null;

  const onBondingCurve =
    pumpCurve?.active === true ||
    (pumpCurve === null && pumpSwapState === null && nodeOnBondingCurve);

  // Ordered candidate pool addresses (deepest liquidity first) to inspect for LP mints.
  const orderedPoolAddrs: string[] = [];
  const seenPools = new Set<string>();
  const addPoolCandidate = (addr: string | null | undefined) => {
    if (!addr || seenPools.has(addr) || addr === pumpCurveAddr) return;
    seenPools.add(addr);
    orderedPoolAddrs.push(addr);
  };
  for (const pool of ourPools?.pools ?? []) addPoolCandidate(pool.address);
  addPoolCandidate(ours?.market.pool);
  addPoolCandidate(pumpSwapPoolAddr);

  const extraPoolAddrs = orderedPoolAddrs.filter((addr) => addr !== pumpSwapPoolAddr).slice(0, EXTRA_POOLS_LIMIT);
  const speculativePumpSwap =
    !onBondingCurve &&
    pumpSwapState !== null &&
    (extraPoolAddrs.length === 0 || orderedPoolAddrs[0] === pumpSwapPoolAddr);

  // Wave 2: inspect extra pools, fetch top 20 token holders whenever Blood node lacks a full holder list,
  // and speculatively fetch PumpSwap LP supply (0 RPC via Blood State NVMe) when PumpSwap is the primary pool.
  const [extraPoolAccs, largestMintAccounts, specLpSupply] = await Promise.all([
    !onBondingCurve && extraPoolAddrs.length > 0 ? fetchAccountsSafe(extraPoolAddrs, tracker) : Promise.resolve(null),
    needLargestMintAccounts ? fetchLargestAccountsSafe(mint, tracker) : Promise.resolve(null),
    speculativePumpSwap ? fetchTokenSupplySafe(pumpSwapState.lpMint, tracker) : Promise.resolve(null),
  ]);

  const poolStatesByAddr = new Map<string, PoolLpState>();
  if (pumpSwapState) poolStatesByAddr.set(pumpSwapPoolAddr, pumpSwapState);
  if (extraPoolAccs) {
    extraPoolAccs.forEach((acc, idx) => {
      if (!acc) return;
      const parsed = parsePoolLpState(acc.owner, bytesOf(acc));
      if (parsed) poolStatesByAddr.set(extraPoolAddrs[idx], parsed);
    });
  }

  let primaryPoolAddr: string | null = null;
  let primaryPool: PoolLpState | null = null;
  if (!onBondingCurve) {
    for (const addr of orderedPoolAddrs) {
      const state = poolStatesByAddr.get(addr);
      if (state) {
        primaryPoolAddr = addr;
        primaryPool = state;
        break;
      }
    }
  }

  // Wave 3: resolve primary pool LP supply (0 RPC via Blood State NVMe), and only query
  // `getTokenLargestAccounts` for LP holders when circulating LP supply is non-zero (not burned).
  let lpMintSupply: bigint | null = null;
  let largestLpAccounts: TokenAmountEntry[] | null = null;
  if (!onBondingCurve && primaryPool) {
    lpMintSupply =
      speculativePumpSwap && primaryPoolAddr === pumpSwapPoolAddr
        ? specLpSupply
        : await fetchTokenSupplySafe(primaryPool.lpMint, tracker);
    if (lpMintSupply !== null && lpMintSupply > 0n) {
      largestLpAccounts = await fetchLargestAccountsSafe(primaryPool.lpMint, tracker);
    }
  }

  // Resolve creator address from Blood node, PumpSwap pool, or pump.fun curve.
  const creatorAddress =
    ours?.market.maker ?? pumpSwapState?.coinCreator ?? primaryPool?.coinCreator ?? pumpCurve?.creator ?? null;

  let creatorAta: string | null = null;
  if (!hasNodeWholeHolders && creatorAddress && ours?.market.dev == null && mintSafety.supply > 0n) {
    try {
      creatorAta = accountOf(new PublicKey(creatorAddress), {
        mint: mintKey,
        program: mintSafety.isToken2022 ? TOKEN_2022 : TOKEN,
      }).toBase58();
    } catch {
      creatorAta = null;
    }
  }

  const needPoolVaultCheck =
    !onBondingCurve &&
    primaryPool !== null &&
    lpMintSupply === 0n &&
    (primaryPool.poolLpSupply === null || primaryPool.poolLpSupply <= primaryPool.protocolMinLp) &&
    primaryPool.vaults !== null;

  // Wave 4a: resolve token account owners for top mint holders, top LP holders, creator ATA, and vaults in ONE batch.
  const batchAddresses: string[] = [];
  const batchIndex = new Map<string, number>();
  const enqueue = (addr: string | null | undefined) => {
    if (!addr || batchIndex.has(addr)) return;
    batchIndex.set(addr, batchAddresses.length);
    batchAddresses.push(addr);
  };

  for (const entry of largestMintAccounts ?? []) enqueue(entry.address);
  if (lpMintSupply !== null && lpMintSupply > 0n) {
    for (const entry of largestLpAccounts ?? []) enqueue(entry.address);
  }
  enqueue(creatorAta);
  if (needPoolVaultCheck && primaryPool?.vaults) {
    enqueue(primaryPool.vaults[0]);
    enqueue(primaryPool.vaults[1]);
  }

  const resolvedTokenAccounts = await fetchAccountsSafe(batchAddresses, tracker);
  const getTokenAccount = (addr: string) => {
    if (!resolvedTokenAccounts) return null;
    const idx = batchIndex.get(addr);
    if (idx === undefined) return null;
    const acc = resolvedTokenAccounts[idx];
    return acc ? parseTokenAccount(bytesOf(acc), acc.owner) : null;
  };

  // Wave 4b: fetch owner accounts themselves in ONE batch to identify DEX pool PDAs and lock program escrows.
  const ownerSet = new Set<string>();
  const mintOwners = new Map<string, string | null>();
  for (const entry of largestMintAccounts ?? []) {
    const parsed = getTokenAccount(entry.address);
    mintOwners.set(entry.address, parsed?.owner ?? null);
    if (parsed?.owner) ownerSet.add(parsed.owner);
  }

  const lpOwners = new Map<string, string | null>();
  if (lpMintSupply !== null && lpMintSupply > 0n) {
    for (const entry of largestLpAccounts ?? []) {
      const parsed = getTokenAccount(entry.address);
      lpOwners.set(entry.address, parsed?.owner ?? null);
      if (parsed?.owner) ownerSet.add(parsed.owner);
    }
  }

  const uniqueOwners = [...ownerSet];
  const ownerAccounts = await fetchAccountsSafe(uniqueOwners, tracker);
  const ownerProgramMap = new Map<string, string | null>();
  if (ownerAccounts) {
    uniqueOwners.forEach((addr, idx) => {
      ownerProgramMap.set(addr, ownerAccounts[idx]?.owner ?? null);
    });
  }

  // Classify pool liquidity lock status.
  let poolHasLiquidity = Boolean(ourPools?.liquidity && ourPools.liquidity > 0);
  if (needPoolVaultCheck && primaryPool?.vaults && resolvedTokenAccounts) {
    const v0 = getTokenAccount(primaryPool.vaults[0]);
    const v1 = getTokenAccount(primaryPool.vaults[1]);
    if (v0 && v1 && v0.amount > 0n && v1.amount > 0n) poolHasLiquidity = true;
  }

  const lpHolders: LpHolder[] = [];
  if (lpMintSupply !== null && lpMintSupply > 0n) {
    for (const entry of largestLpAccounts ?? []) {
      const owner = lpOwners.get(entry.address);
      if (!owner) continue;
      lpHolders.push({
        owner,
        amount: parseBigIntSafe(entry.amount),
        ownerProgram: ownerProgramMap.get(owner) ?? null,
      });
    }
  }

  const lpLock = classifyLpLock({
    onBondingCurve,
    lpMintSupply: onBondingCurve ? null : lpMintSupply,
    poolLpSupply: primaryPool?.poolLpSupply ?? null,
    protocolMinLp: primaryPool?.protocolMinLp ?? 0n,
    poolHasLiquidity,
    holders: lpHolders,
  });

  // Compute holder concentration (Blood node when whole, on-chain largest accounts otherwise).
  let top10Pct: number | null = ours?.whole ? ours.market.top : null;
  let top1Pct: number | null = null;
  let devPct: number | null = ours?.market.dev ?? null;
  const snipersPct: number | null = ours?.market.snipers ?? null;

  const excludeOwners = new Set<string>([pumpCurveAddr, pumpSwapPoolAddr]);
  for (const addr of orderedPoolAddrs) excludeOwners.add(addr);
  for (const state of poolStatesByAddr.values()) {
    if (state.vaults) {
      excludeOwners.add(state.vaults[0]);
      excludeOwners.add(state.vaults[1]);
    }
  }

  for (const h of nodeHolders) {
    if (h.kind === "curve" || h.kind === "pool" || isBurnAddress(h.address) || isLockAccount(h.address)) {
      excludeOwners.add(h.address);
    }
  }

  // Always resolve RPC chainHolders when fetched so live shares and discovered DEX/lock exclusions
  // are available for both concentration metrics and the merged forensics holder list.
  const chainHolders: ChainHolder[] = [];
  const chainByOwner = new Map<string, bigint>();
  if (largestMintAccounts && mintSafety.supply > 0n) {
    for (const entry of largestMintAccounts) {
      const owner = mintOwners.get(entry.address) ?? null;
      const holder: ChainHolder = {
        tokenAccount: entry.address,
        owner,
        ownerProgram: owner ? (ownerProgramMap.get(owner) ?? null) : null,
        amount: parseBigIntSafe(entry.amount),
      };
      chainHolders.push(holder);
      if (holder.amount <= 0n) continue;
      const isExcludedAccount = excludeOwners.has(holder.tokenAccount);
      const isExcludedOwner =
        holder.owner !== null &&
        (excludeOwners.has(holder.owner) ||
          MARKET_AUTHORITIES.has(holder.owner) ||
          isBurnAddress(holder.owner) ||
          isLockAccount(holder.owner, holder.ownerProgram));
      const isExcludedProgram = Boolean(holder.ownerProgram && MARKET_PROGRAMS.has(holder.ownerProgram));
      if (isExcludedAccount || isExcludedOwner || isExcludedProgram) {
        if (holder.owner) excludeOwners.add(holder.owner);
        continue;
      }
      if (holder.owner) {
        chainByOwner.set(holder.owner, (chainByOwner.get(holder.owner) ?? 0n) + holder.amount);
      }
    }
  }

  if (hasNodeWholeHolders && ourHolders) {
    const nonMarket = ourHolders
      .filter((h) => h.kind !== "curve" && h.kind !== "pool" && !isBurnAddress(h.address) && !isLockAccount(h.address))
      .sort((a, b) => b.amount - a.amount);
    const supplyUi = ours?.market.supply ?? (mintSafety.supply > 0n ? Number(mintSafety.supply) / 10 ** mintSafety.decimals : 0);
    if (supplyUi > 0) {
      top1Pct = Math.min(100, ((nonMarket[0]?.amount ?? 0) / supplyUi) * 100);
      top10Pct =
        ours?.market.top ??
        Math.min(100, (nonMarket.slice(0, 10).reduce((sum, h) => sum + h.amount, 0) / supplyUi) * 100);
    } else {
      top10Pct = ours?.market.top ?? null;
    }
  } else if (chainHolders.length > 0 && mintSafety.supply > 0n) {
    // Combine creator's balance cleanly without double-counting if creatorAta is already in top 20.
    let creatorBalance: bigint | null = null;
    if (creatorAddress && devPct === null) {
      let sum = 0n;
      let sawCreator = false;
      let sawCreatorAtaInTop = false;
      for (const h of chainHolders) {
        if (h.owner === creatorAddress) {
          sum += h.amount;
          sawCreator = true;
          if (creatorAta && h.tokenAccount === creatorAta) sawCreatorAtaInTop = true;
        }
      }
      if (creatorAta && !sawCreatorAtaInTop && resolvedTokenAccounts) {
        const idx = batchIndex.get(creatorAta);
        if (idx !== undefined) {
          const parsedAta = getTokenAccount(creatorAta);
          sum += parsedAta?.amount ?? 0n;
          sawCreator = true;
        }
      }
      if (sawCreator) creatorBalance = sum;
    }

    const concentration = computeHolderConcentration({
      supply: mintSafety.supply,
      holders: chainHolders,
      excludeAddresses: excludeOwners,
      creatorAddress,
      creatorBalance,
    });
    top10Pct = concentration.top10Pct;
    top1Pct = concentration.top1Pct;
    if (devPct === null) devPct = concentration.devPct;
  }

  const rawSupplyWhole = mintSafety.supply > 0n ? Number(mintSafety.supply) / 10 ** mintSafety.decimals : null;
  const supplyWhole =
    rawSupplyWhole !== null && Number.isFinite(rawSupplyWhole) && rawSupplyWhole > 0
      ? rawSupplyWhole
      : (ours?.market.supply ?? null);

  // Build up to 50 real-balance holders for the forensics graph without ever trusting synthetic
  // `whole === false` pre-tracking balances from Blood node:
  // - When `hasNodeWholeHolders` is true, Blood node balances are exact from genesis.
  // - Otherwise combine live `getTokenLargestAccounts` (top 20) + ONE batched `getMultipleAccounts`
  //   lookup of ATAs for up to 30 extra active Blood-node wallets so older coins still get 35-48
  //   100% exact on-chain holder balances!
  const fallbackByOwner = new Map<string, number>();
  if (hasNodeWholeHolders && supplyWhole && supplyWhole > 0 && nodeHolders.length > 0) {
    const nodeNonMarket = nodeHolders
      .filter(
        (h) =>
          h.kind === "wallet" &&
          h.amount > 0 &&
          !excludeOwners.has(h.address) &&
          !MARKET_AUTHORITIES.has(h.address) &&
          !isBurnAddress(h.address) &&
          !isLockAccount(h.address),
      )
      .sort((a, b) => b.amount - a.amount)
      .slice(0, OUR_HOLDERS_LIMIT);
    for (const h of nodeNonMarket) {
      const pct = Math.round(Math.min(100, (h.amount / supplyWhole) * 100) * 1000) / 1000;
      if (pct > 0) fallbackByOwner.set(h.address, pct);
    }
  }
  if (mintSafety.supply > 0n && chainByOwner.size > 0) {
    for (const [address, amount] of chainByOwner) {
      const pct =
        Math.round(Math.min(100, Number((amount * 1_000_000n) / mintSafety.supply) / 10_000) * 1000) / 1000;
      if (pct > 0) fallbackByOwner.set(address, pct);
    }
  }
  if (!hasNodeWholeHolders && mintSafety.supply > 0n && nodeHolders.length > 0 && fallbackByOwner.size < OUR_HOLDERS_LIMIT) {
    const tokenProgram = mintSafety.isToken2022 ? TOKEN_2022 : TOKEN;
    const extraLimit = chainByOwner.size === 0 ? OUR_HOLDERS_LIMIT : 30;
    const extraWallets: { owner: string; ata: string }[] = [];
    for (const h of nodeHolders) {
      if (extraWallets.length >= extraLimit) break;
      if (
        h.kind !== "wallet" ||
        fallbackByOwner.has(h.address) ||
        excludeOwners.has(h.address) ||
        MARKET_AUTHORITIES.has(h.address) ||
        isBurnAddress(h.address) ||
        isLockAccount(h.address)
      ) {
        continue;
      }
      try {
        const ata = accountOf(new PublicKey(h.address), { mint: mintKey, program: tokenProgram }).toBase58();
        extraWallets.push({ owner: h.address, ata });
      } catch {
        // Ignore malformed addresses.
      }
    }
    if (extraWallets.length > 0) {
      const extraAccs = await fetchAccountsSafe(
        extraWallets.map((w) => w.ata),
        tracker,
      );
      if (extraAccs) {
        for (let i = 0; i < extraWallets.length; i++) {
          const acc = extraAccs[i];
          if (!acc) continue;
          const parsed = parseTokenAccount(bytesOf(acc), acc.owner);
          if (!parsed || parsed.amount <= 0n) continue;
          const pct =
            Math.round(Math.min(100, Number((parsed.amount * 1_000_000n) / mintSafety.supply) / 10_000) * 1000) / 1000;
          if (pct > 0) fallbackByOwner.set(extraWallets[i].owner, pct);
        }
      }
    }
  }
  const fallbackHolders = [...fallbackByOwner.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, OUR_HOLDERS_LIMIT)
    .map(([address, pct]) => ({ address, pct }));
  const poolMadeAt =
    ourPools?.pools.reduce<number | null>(
      (earliest, pool) => (pool.made !== null && (earliest === null || pool.made < earliest) ? pool.made : earliest),
      null,
    ) ?? null;
  const madeAt = ours?.market.made ?? poolMadeAt;

  const forensics = await analyzeCoinForensics({
    mint,
    creator: creatorAddress,
    madeAt,
    supply: supplyWhole,
    excludeOwners,
    fallbackHolders: fallbackHolders.length > 0 ? fallbackHolders : undefined,
    nodeData: nodeForensics,
  }).catch(() => null);

  const report = scoreSafety({
    mintable: mintSafety.mintable,
    freezable: mintSafety.freezable,
    mutable,
    transferFeePct: mintSafety.transferFeePct,
    permanentDelegate: mintSafety.permanentDelegate,
    transferHook: mintSafety.transferHook,
    defaultFrozen: mintSafety.defaultFrozen,
    closeAuthority: mintSafety.closeAuthority,
    locked: lpLock.locked,
    lockKind: lpLock.lockKind,
    top10Pct,
    top1Pct,
    devPct,
    snipersPct,
    lpMint: onBondingCurve ? null : (primaryPool?.lpMint ?? null),
    forensics,
  });

  return {
    status: 200,
    report,
    source: mergeBloodSources(tracker.sources),
    rpcCalls: tracker.rpcCalls,
  };
}

function resolveCached(mint: string, mintKey: PublicKey): Promise<SafetyOutcome> {
  const now = Date.now();
  const existing = inflight.get(mint);
  if (existing && existing.until > now) return existing.pending;

  if (inflight.size >= CACHE_MAX) {
    for (const [key, entry] of inflight) {
      if (entry.until <= now) inflight.delete(key);
    }
    while (inflight.size >= CACHE_MAX) {
      const oldest = inflight.keys().next().value;
      if (oldest === undefined) break;
      inflight.delete(oldest);
    }
  }

  const entry: CacheEntry = {
    until: now + HIT_TTL_MS,
    pending: resolveFresh(mint, mintKey),
  };
  inflight.set(mint, entry);

  entry.pending.then(
    (outcome) => {
      if (inflight.get(mint) !== entry) return;
      if (outcome.status === 502) {
        inflight.delete(mint);
      } else if (outcome.status === 404) {
        if (!outcome.cacheable) inflight.delete(mint);
        else entry.until = Date.now() + NOT_FOUND_TTL_MS;
      } else {
        entry.until = Date.now() + (outcome.degraded ? DEGRADED_TTL_MS : HIT_TTL_MS);
      }
    },
    () => {
      if (inflight.get(mint) === entry) inflight.delete(mint);
    },
  );

  return entry.pending;
}

/** Computes a live on-chain safety report for any SPL Token or Token-2022 mint. */
export async function GET(request: Request, { params }: { params: Promise<{ mint: string }> }) {
  if (isTooMuch(request, "safety", 90)) return refuse("Too much at once. Wait a minute.", 429);
  const { mint } = await params;

  let mintKey: PublicKey;
  try {
    if (!ADDRESS.test(mint)) throw 0;
    mintKey = new PublicKey(mint);
  } catch {
    return refuse("This is no address.", 400);
  }

  const outcome = await resolveCached(mint, mintKey);
  if (outcome.status === 502) {
    return refuse("Unable to read on-chain safety data right now.", 502);
  }
  if (outcome.status === 404) {
    return Response.json(
      { error: "Token mint not found." },
      { status: 404, headers: { "cache-control": outcome.cacheable ? CACHE_NOT_FOUND : "no-store" } },
    );
  }

  return Response.json(outcome.report, {
    headers: {
      "cache-control": outcome.degraded ? CACHE_DEGRADED : CACHE_OK,
      "X-Blood-Source": outcome.source,
      "X-Blood-Rpc-Calls": String(outcome.rpcCalls),
    },
  });
}
