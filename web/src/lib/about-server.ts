import "server-only";
import { PublicKey } from "@solana/web3.js";
import { type ChainMeta, type CoinAbout, OWN_ABOUT, readMetadataJson, readMetaplexMeta, readToken2022Meta, safeMetadataUrl } from "./about-read";
import { bloodGetMultipleAccounts } from "./blood-chain";
import { readCoinFile } from "./coin-file";
import { readMarket } from "./node";
import { readAboutCoin } from "./ours-read";
import { bytesOf } from "./rpc";

// Server-side SSRF-hardened token metadata resolver backed by our Blood node and on-chain Token-2022 / Metaplex accounts.
// Shared by `/api/about/[mint]`, `/api/coin`, and `token-facts.ts` so every Blood-node token gets its real logo and links.

const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const METAPLEX_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const METAPLEX_OWNER = METAPLEX_ID.toBase58();

const CACHE_MAX = 500;
const HIT_TTL_MS = 5 * 60_000;
const SHORT_TTL_MS = 30_000;

export type AboutResult = { status: 200; about: CoinAbout; degraded: boolean } | { status: 404; cacheable: boolean };
type CacheEntry = { until: number; pending: Promise<AboutResult> };

/** Bounded single-flight cache so concurrent requests for a mint coalesce to one upstream fetch. */
const inflight = new Map<string, CacheEntry>();

/** What our engine has read about a coin when it was made. */
export async function readFromNode(mint: string): Promise<ChainMeta | null> {
  const path = `/market/about/${mint}`;
  // Of a coin that was made this second it may know more in the next.
  const body = (await readMarket(path, 30)) ?? (await readMarket(path, 2));
  if (typeof body !== "string") return null;
  try {
    const meta = readAboutCoin(JSON.parse(body));
    return meta && (meta.name || meta.symbol || meta.uri) ? meta : null;
  } catch {
    return null;
  }
}

/** What the chain says about it, in the account of the coin itself or in the one that Metaplex keeps for it. */
export async function readFromChain(mint: string, mintKey: PublicKey): Promise<{ meta: ChainMeta | null; failed: boolean }> {
  const [metaplexPda] = PublicKey.findProgramAddressSync([Buffer.from("metadata"), METAPLEX_ID.toBuffer(), mintKey.toBuffer()], METAPLEX_ID);
  try {
    const { value: [mintAccount, pdaAccount] } = await bloodGetMultipleAccounts([mint, metaplexPda.toBase58()], "once");
    if (mintAccount?.owner === TOKEN_2022) {
      const embedded = readToken2022Meta(bytesOf(mintAccount));
      if (embedded) return { meta: embedded, failed: false };
    }
    if (pdaAccount?.owner === METAPLEX_OWNER) {
      return { meta: readMetaplexMeta(bytesOf(pdaAccount)), failed: false };
    }
    return { meta: null, failed: mintAccount === undefined || pdaAccount === undefined };
  } catch {
    return { meta: null, failed: true };
  }
}

/** Only a file at a place that we know is read for its words. */
async function fetchMetadata(base: ChainMeta): Promise<{ about: CoinAbout; degraded: boolean }> {
  const file = safeMetadataUrl(base.uri) ? await readCoinFile(base.uri).catch(() => undefined) : null;
  return { about: readMetadataJson(file ?? {}, base), degraded: file === undefined };
}

/** With `skipJson` only what our engine and the chain say counts: enough for a name, and nobody waits for the file that its maker keeps elsewhere. */
export interface AboutOptions {
  skipChainRpc?: boolean;
  skipJson?: boolean;
}

async function resolveFresh(
  mint: string,
  mintKey: PublicKey,
  { skipChainRpc = false, skipJson = false }: AboutOptions,
): Promise<AboutResult> {
  const complete = skipJson ? (base: ChainMeta) => ({ about: readMetadataJson({}, base), degraded: false }) : fetchMetadata;
  const nodeMeta = await readFromNode(mint);
  const nodeHasUri = Boolean(nodeMeta?.uri);
  const nodeHasRealName = Boolean(nodeMeta && nodeMeta.name && nodeMeta.name !== mint);
  if (nodeMeta && nodeHasRealName && (nodeHasUri || (skipJson && nodeMeta.symbol))) {
    const { about, degraded } = await complete(nodeMeta);
    return { status: 200, about, degraded };
  }

  if (skipChainRpc) {
    const localOnly: ChainMeta | null =
      nodeMeta && (nodeHasRealName || nodeMeta.symbol || nodeMeta.uri)
        ? { name: nodeHasRealName ? nodeMeta.name : "", symbol: nodeMeta.symbol, uri: nodeMeta.uri }
        : null;
    if (!localOnly) return { status: 404, cacheable: false };
    const { about, degraded } = await complete(localOnly);
    return { status: 200, about, degraded };
  }

  const chain = await readFromChain(mint, mintKey);
  const merged: ChainMeta | null = chain.meta
    ? {
        name: (nodeHasRealName ? nodeMeta!.name : "") || chain.meta.name,
        symbol: nodeMeta?.symbol || chain.meta.symbol,
        uri: nodeMeta?.uri || chain.meta.uri,
      }
    : nodeMeta && (nodeHasRealName || nodeMeta.symbol || nodeMeta.uri)
      ? { name: nodeHasRealName ? nodeMeta.name : "", symbol: nodeMeta.symbol, uri: nodeMeta.uri }
      : null;

  if (!merged) return { status: 404, cacheable: !chain.failed };

  const { about, degraded } = await complete(merged);
  return { status: 200, about, degraded };
}

/** Resolves and caches token metadata for a valid Solana mint address. */
export function resolveAboutMint(
  mint: string,
  mintKey?: PublicKey,
  options: AboutOptions = {},
): Promise<AboutResult> {
  const own = OWN_ABOUT.get(mint);
  if (own) return Promise.resolve({ status: 200, about: own, degraded: false });
  const now = Date.now();
  const cacheKey = `${mint}${options.skipChainRpc ? ":nochain" : ""}${options.skipJson ? ":nojson" : ""}`;
  // Whoever wants less is served with all of it, if that is there.
  for (const key of new Set([mint, cacheKey])) {
    const cached = inflight.get(key);
    if (cached && cached.until > now) return cached.pending;
  }

  let key: PublicKey;
  try {
    key = mintKey ?? new PublicKey(mint);
  } catch {
    return Promise.resolve({ status: 404, cacheable: true });
  }

  if (inflight.size >= CACHE_MAX) {
    for (const [k, entry] of inflight) {
      if (entry.until <= now) inflight.delete(k);
    }
    while (inflight.size >= CACHE_MAX) {
      const oldest = inflight.keys().next().value;
      if (oldest === undefined) break;
      inflight.delete(oldest);
    }
  }

  const entry: CacheEntry = {
    until: now + HIT_TTL_MS,
    pending: resolveFresh(mint, key, options),
  };
  inflight.delete(cacheKey);
  inflight.set(cacheKey, entry);

  entry.pending.then(
    (result) => {
      if (inflight.get(cacheKey) !== entry) return;
      if (result.status === 404) {
        if (!result.cacheable) inflight.delete(cacheKey);
        else entry.until = Date.now() + SHORT_TTL_MS;
      } else if (result.degraded) {
        entry.until = Date.now() + SHORT_TTL_MS;
      } else {
        entry.until = Date.now() + HIT_TTL_MS;
      }
    },
    () => {
      if (inflight.get(cacheKey) === entry) inflight.delete(cacheKey);
    },
  );

  return entry.pending;
}

/** Convenience helper returning just the sanitized `CoinAbout` record (or null). */
export async function aboutOf(
  mint: string,
  options?: AboutOptions,
): Promise<CoinAbout | null> {
  const result = await resolveAboutMint(mint, undefined, options);
  return result.status === 200 ? result.about : null;
}
