import { PublicKey } from "@solana/web3.js";
import { aboutOf } from "@/lib/about-server";
import {
  type ChainMakerCounts,
  countChainCurves,
  extractCurveCompleteSlice,
  mergeMaker,
  PUMP_PROGRAM,
  readCreatedMintsFromTxs,
  readOurMaker,
} from "@/lib/maker-read";
import type { Market } from "@/lib/market";
import type { Maker } from "@/lib/more-read";
import { readMarket } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { type Account, ADDRESS, bytesOf, refuse, rpc } from "@/lib/rpc";

export const dynamic = "force-dynamic";

const PUMP_PROGRAM_ID = new PublicKey(PUMP_PROGRAM);
const BONDING_CURVE_SEED = Buffer.from("bonding-curve");

const CACHE_MAX = 500;
const CACHE_TTL_MS = 30_000;
const CHAIN_TIMEOUT_MS = 3_000;
const ABOUT_TIMEOUT_MS = 2_500;
const HYDRATE_LIMIT = 5;
const TX_PAGE_LIMIT = 100;
const MAX_CHAIN_MINTS = 200;
const GMA_BATCH_SIZE = 100;
const WEEK_SECONDS = 7 * 86_400;

const CACHE_HEADER = "public, max-age=0, s-maxage=30, stale-while-revalidate=120";

type ResolveOutcome = { maker: Maker; degraded: boolean };
type CacheEntry = { until: number; pending: Promise<ResolveOutcome> };
type TxPage = { data?: unknown[]; paginationToken?: string | null };

/** Bounded single-flight cache so concurrent requests for the same creator coalesce to one upstream lookup. */
const inflight = new Map<string, CacheEntry>();

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  if (ms <= 0) return null;
  const safe = promise.catch(() => null);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      safe,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readNodeMaker(wallet: string): Promise<{ maker: Maker | null; ok: boolean }> {
  const body = await readMarket(`/market/maker/${wallet}`, 15);
  if (body === undefined) return { maker: null, ok: false };
  if (body === null) return { maker: null, ok: true };
  try {
    return { maker: readOurMaker(JSON.parse(body)), ok: true };
  } catch {
    return { maker: null, ok: false };
  }
}

function fetchTxPage(wallet: string, sortOrder: "desc" | "asc", paginationToken?: string) {
  return rpc<TxPage>("getTransactionsForAddress", wallet, {
    transactionDetails: "full",
    encoding: "jsonParsed",
    maxSupportedTransactionVersion: 1,
    sortOrder,
    limit: TX_PAGE_LIMIT,
    filters: { status: "succeeded" },
    ...(paginationToken ? { paginationToken } : {}),
  });
}

/**
 * Resolves lifetime pump.fun creation and graduation counts directly from Solana via Helius RPC.
 *
 * Pump.fun owns >10M accounts on mainnet, so `getProgramAccountsV2` scans a tiny pubkey window per page
 * and cannot sweep the program within a request budget. Instead, we read the creator wallet's own
 * `create` / `create_v2` transactions via `getTransactionsForAddress` and verify each derived
 * `BondingCurve` PDA (`17b7f83760d8ac60`, `complete` at byte 48, `creator` at bytes 49..81) via `getMultipleAccounts`.
 */
async function readChainMaker(wallet: string, walletKey: PublicKey): Promise<{ counts: ChainMakerCounts | null; ok: boolean }> {
  const deadline = Date.now() + CHAIN_TIMEOUT_MS;
  const firstPage = await withTimeout(fetchTxPage(wallet, "desc"), deadline - Date.now());
  if (!firstPage || !Array.isArray(firstPage.data)) return { counts: null, ok: false };

  const allTxs: unknown[] = [...firstPage.data];
  if (firstPage.data.length >= TX_PAGE_LIMIT && firstPage.paginationToken && deadline - Date.now() > 350) {
    const remaining = deadline - Date.now();
    const [secondDesc, oldestAsc] = await Promise.all([
      withTimeout(fetchTxPage(wallet, "desc", firstPage.paginationToken), remaining),
      withTimeout(fetchTxPage(wallet, "asc"), remaining),
    ]);
    if (Array.isArray(secondDesc?.data)) allTxs.push(...secondDesc.data);
    if (Array.isArray(oldestAsc?.data)) allTxs.push(...oldestAsc.data);
  }

  const candidates = readCreatedMintsFromTxs(allTxs, wallet, MAX_CHAIN_MINTS);
  if (!candidates.length) return { counts: { made: 0, bonded: 0, week: 0 }, ok: true };

  const pdas: string[] = [];
  const validCandidates: typeof candidates = [];
  for (const candidate of candidates) {
    try {
      const [pda] = PublicKey.findProgramAddressSync(
        [BONDING_CURVE_SEED, new PublicKey(candidate.mint).toBuffer()],
        PUMP_PROGRAM_ID,
      );
      pdas.push(pda.toBase58());
      validCandidates.push(candidate);
    } catch {
      // Skip unparseable mint keys.
    }
  }
  if (!validCandidates.length) return { counts: { made: 0, bonded: 0, week: 0 }, ok: true };

  const batches: string[][] = [];
  for (let i = 0; i < pdas.length; i += GMA_BATCH_SIZE) {
    batches.push(pdas.slice(i, i + GMA_BATCH_SIZE));
  }

  const gmaRemaining = deadline - Date.now();
  const responses = await Promise.all(
    batches.map((batch) =>
      withTimeout(
        rpc<{ value: (Account | null)[] }>("getMultipleAccounts", batch, {
          encoding: "base64",
          commitment: "confirmed",
          dataSlice: { offset: 0, length: 81 },
        }),
        gmaRemaining,
      ),
    ),
  );
  if (responses.some((response) => !response || !Array.isArray(response.value))) {
    return { counts: null, ok: false };
  }

  const accounts = responses.flatMap((response) => response!.value);
  const walletBytes = walletKey.toBytes();
  const nowSec = Math.floor(Date.now() / 1000);
  const slices: Uint8Array[] = [];
  let week = 0;

  for (let i = 0; i < validCandidates.length; i++) {
    const account = accounts[i];
    if (!account || account.owner !== PUMP_PROGRAM) continue;
    const slice = extractCurveCompleteSlice(bytesOf(account), walletBytes, validCandidates[i].legacyUser);
    if (!slice) continue;
    slices.push(slice);
    const createdAt = validCandidates[i].at;
    if (createdAt > 0 && nowSec - createdAt <= WEEK_SECONDS) week++;
  }

  const { made, bonded } = countChainCurves(slices);
  return { counts: { made, bonded, week }, ok: true };
}

async function hydrateCoins(coins: Market[]): Promise<Market[]> {
  if (!coins.length) return coins;
  const targets = coins.slice(0, HYDRATE_LIMIT);
  const abouts = await Promise.all(
    targets.map((coin) => withTimeout(aboutOf(coin.mint), ABOUT_TIMEOUT_MS)),
  );
  return coins.map((coin, index) => {
    const about = index < abouts.length ? abouts[index] : null;
    if (!about) return coin;
    return {
      ...coin,
      icon: about.image ?? coin.icon,
      links: {
        site: about.links.site ?? coin.links.site,
        x: about.links.x ?? coin.links.x,
        telegram: about.links.telegram ?? coin.links.telegram,
        discord: about.links.discord ?? coin.links.discord ?? null,
      },
    };
  });
}

async function resolveFresh(wallet: string, walletKey: PublicKey): Promise<ResolveOutcome> {
  const [ours, chain] = await Promise.all([readNodeMaker(wallet), readChainMaker(wallet, walletKey)]);
  const merged = mergeMaker(ours.maker, chain.counts);
  const coins = await hydrateCoins(merged.coins);
  return {
    maker: { ...merged, coins },
    degraded: !ours.ok && !chain.ok,
  };
}

function resolveMaker(wallet: string, walletKey: PublicKey): Promise<ResolveOutcome> {
  const now = Date.now();
  const cached = inflight.get(wallet);
  if (cached && cached.until > now) return cached.pending;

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
    until: now + CACHE_TTL_MS,
    pending: resolveFresh(wallet, walletKey),
  };
  inflight.set(wallet, entry);

  entry.pending.then(
    (outcome) => {
      if (inflight.get(wallet) !== entry) return;
      if (outcome.degraded) inflight.delete(wallet);
      else entry.until = Date.now() + CACHE_TTL_MS;
    },
    () => {
      if (inflight.get(wallet) === entry) inflight.delete(wallet);
    },
  );

  return entry.pending;
}

/** Creator launch history (`made`, `bonded`, `week`, top `coins`) backed by our Blood node and verified on-chain pump.fun curves. */
export async function GET(request: Request, { params }: { params: Promise<{ wallet: string }> }) {
  if (isTooMuch(request, "maker", 90)) return refuse("Too much at once. Wait a minute.", 429);
  const { wallet } = await params;

  let walletKey: PublicKey;
  try {
    if (!ADDRESS.test(wallet)) throw 0;
    walletKey = new PublicKey(wallet);
  } catch {
    return refuse("This is no address.", 400);
  }

  const { maker, degraded } = await resolveMaker(wallet, walletKey);
  return Response.json(maker, {
    headers: { "cache-control": degraded ? "no-store" : CACHE_HEADER },
  });
}
