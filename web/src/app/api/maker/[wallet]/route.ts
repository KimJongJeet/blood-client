import { aboutOf } from "@/lib/about-server";
import { mergeMaker, readOurMaker } from "@/lib/maker-read";
import type { Market } from "@/lib/market";
import type { Maker } from "@/lib/more-read";
import { readMarket } from "@/lib/node";
import { isTooMuch } from "@/lib/pace";
import { ADDRESS, refuse } from "@/lib/rpc";

export const dynamic = "force-dynamic";

const CACHE_MAX = 500;
const CACHE_TTL_MS = 30_000;
const ABOUT_TIMEOUT_MS = 2_500;
const HYDRATE_LIMIT = 5;

const CACHE_HEADER = "public, max-age=0, s-maxage=30, stale-while-revalidate=120";

type ResolveOutcome = { maker: Maker; degraded: boolean };
type CacheEntry = { until: number; pending: Promise<ResolveOutcome> };

/** Bounded single-flight cache so concurrent requests for the same creator coalesce to one Blood Node lookup. */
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

async function hydrateCoins(coins: Market[]): Promise<Market[]> {
  if (!coins.length) return coins;
  const targets = coins.slice(0, HYDRATE_LIMIT);
  const abouts = await Promise.all(
    targets.map((coin) => withTimeout(aboutOf(coin.mint, { skipChainRpc: true }), ABOUT_TIMEOUT_MS)),
  );
  return coins.map((coin, index) => {
    const about = index < abouts.length ? abouts[index] : null;
    if (!about) {
      return coin.icon ? coin : { ...coin, icon: `/api/coin-image/${coin.mint}` };
    }
    return {
      ...coin,
      icon: about.image ?? coin.icon ?? `/api/coin-image/${coin.mint}`,
      links: {
        site: about.links.site ?? coin.links.site,
        x: about.links.x ?? coin.links.x,
        telegram: about.links.telegram ?? coin.links.telegram,
        discord: about.links.discord ?? coin.links.discord ?? null,
      },
    };
  });
}

async function resolveFresh(wallet: string): Promise<ResolveOutcome> {
  const ours = await readNodeMaker(wallet);
  const merged = mergeMaker(ours.maker, null);
  const coins = await hydrateCoins(merged.coins);
  return {
    maker: { ...merged, coins },
    degraded: !ours.ok,
  };
}

function resolveMaker(wallet: string): Promise<ResolveOutcome> {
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
    pending: resolveFresh(wallet),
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

/** Creator launch history (`made`, `bonded`, `week`, top `coins`) backed strictly by our own Blood Node. */
export async function GET(request: Request, { params }: { params: Promise<{ wallet: string }> }) {
  if (isTooMuch(request, "maker", 90)) return refuse("Too much at once. Wait a minute.", 429);
  const { wallet } = await params;

  if (!ADDRESS.test(wallet)) {
    return refuse("This is no address.", 400);
  }

  const { maker, degraded } = await resolveMaker(wallet);
  return Response.json(maker, {
    headers: { "cache-control": degraded ? "no-store" : CACHE_HEADER },
  });
}
