import { lookup } from "node:dns/promises";
import {
  type ChainMeta,
  readMetaplexMeta,
  readToken2022Meta,
} from "@/lib/about-read";
import {
  allIpsPublic,
  BoundedImageLruCache,
  type CachedCoinImage,
  COIN_IMAGE_CACHE_CONTROL,
  COIN_IMAGE_MAX_BYTES,
  deriveMetaplexMetadataPda,
  extractMetadataImageUrl,
  normalizeImageContentType,
  readBoundedBytes,
  validateCoinImageUrl,
} from "@/lib/coin-image";
import { postState, readMarket } from "@/lib/node";
import { readAboutCoin } from "@/lib/ours-read";
import { isTooMuch } from "@/lib/pace";
import { ADDRESS, bytesOf, refuse } from "@/lib/rpc";

export const dynamic = "force-dynamic";

const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const METAPLEX_OWNER = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";

const METADATA_MAX_BYTES = 65_536;
const METADATA_TIMEOUT_MS = 3_500;
const IMAGE_TIMEOUT_MS = 5_000;
const NEGATIVE_TTL_MS = 60_000;
const NEGATIVE_CACHE_MAX = 1_000;
const MAX_REDIRECTS = 2;
const REDIRECTS = new Set([301, 302, 307, 308]);

const BLOOD_STATE_URL = (process.env.BLOOD_STATE_URL ?? "").trim().replace(/\/+$/, "");

/** These have no picture on the chain, so their logos are files of this site. */
const OWN_LOGOS: ReadonlyMap<string, string> = new Map([
  ["So11111111111111111111111111111111111111112", "/tokens/sol.svg"],
  ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "/tokens/usdc.svg"],
  ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "/tokens/usdt.svg"],
]);

/** The way to the logo of one of those, `null` for any other coin. */
function ownLogo(mint: string): Response | null {
  const location = OWN_LOGOS.get(mint);
  return location ? new Response(null, { status: 308, headers: { location, "cache-control": "public, max-age=86400" } }) : null;
}

const imageCache = new BoundedImageLruCache({
  maxEntries: 256,
  maxTotalBytes: 32 * 1024 * 1024,
});
const negativeCache = new Map<string, number>();
const inflight = new Map<string, Promise<CachedCoinImage | null>>();

function pruneNegativeCache(now: number): void {
  if (negativeCache.size < NEGATIVE_CACHE_MAX) return;
  for (const [k, until] of negativeCache) {
    if (until <= now) negativeCache.delete(k);
  }
  while (negativeCache.size >= NEGATIVE_CACHE_MAX) {
    const oldest = negativeCache.keys().next().value;
    if (oldest === undefined) break;
    negativeCache.delete(oldest);
  }
}

interface StateAccountInfo {
  data?: [string, string] | string;
  owner?: string;
}

/**
 * Queries strictly our own `blood-state` `getAccountInfo` endpoint (never external RPCs).
 * Supports explicit `BLOOD_STATE_URL` env override as well as the standard `postState("/state/rpc")` path.
 */
async function getAccountInfoFromBloodState(address: string): Promise<StateAccountInfo | null> {
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "getAccountInfo",
    params: [address, { encoding: "base64", commitment: "confirmed" }],
  });

  let rawText: string | null = null;
  if (BLOOD_STATE_URL) {
    try {
      const res = await fetch(`${BLOOD_STATE_URL}/state/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8" },
        body: payload,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(2_500),
      });
      if (res.ok) rawText = await res.text();
    } catch {
      rawText = null;
    }
  } else {
    rawText = await postState("/state/rpc", payload, 2_500);
  }

  if (!rawText) return null;
  try {
    const parsed = JSON.parse(rawText) as {
      result?: { value?: StateAccountInfo | null } | null;
      error?: unknown;
    };
    if (parsed.error || !parsed.result?.value) return null;
    return parsed.result.value;
  } catch {
    return null;
  }
}

/**
 * Resolves the on-chain metadata JSON `uri` strictly from our own Blood State (Metaplex PDA
 * `metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s` or Token-2022 TLV extension 19) and Blood Node `/market/about/<mint>`.
 */
async function readOnChainMetadataUri(mint: string): Promise<string | null> {
  const metaplexPda = deriveMetaplexMetadataPda(mint);
  if (metaplexPda) {
    const pdaAccount = await getAccountInfoFromBloodState(metaplexPda);
    if (pdaAccount?.owner === METAPLEX_OWNER && pdaAccount.data) {
      const meta: ChainMeta | null = readMetaplexMeta(
        bytesOf({
          owner: pdaAccount.owner,
          data: Array.isArray(pdaAccount.data) ? [pdaAccount.data[0], "base64"] : [pdaAccount.data, "base64"],
        }),
      );
      if (meta?.uri) return meta.uri;
    }
  }

  const mintAccount = await getAccountInfoFromBloodState(mint);
  if (mintAccount?.owner === TOKEN_2022 && mintAccount.data) {
    const embedded = readToken2022Meta(
      bytesOf({
        owner: mintAccount.owner,
        data: Array.isArray(mintAccount.data) ? [mintAccount.data[0], "base64"] : [mintAccount.data, "base64"],
      }),
    );
    if (embedded?.uri) return embedded.uri;
  }

  const nodeAboutRaw = await readMarket(`/market/about/${mint}`, 30);
  if (typeof nodeAboutRaw === "string") {
    try {
      const parsed = readAboutCoin(JSON.parse(nodeAboutRaw));
      if (parsed?.uri) return parsed.uri;
    } catch {
      // Ignore malformed node response.
    }
  }

  return null;
}

async function assertPublicHostname(hostname: string): Promise<boolean> {
  try {
    const resolved = await lookup(hostname, { all: true, verbatim: true });
    return allIpsPublic(resolved.map((entry) => entry.address));
  } catch {
    return false;
  }
}

/**
 * Performs an SSRF-hardened HTTPS fetch with DNS public-IP validation on every hop,
 * manual redirect chasing (<= MAX_REDIRECTS), and strict response byte capping.
 */
async function safeFetchBytes(
  initialUrl: string,
  opts: { accept: string; maxBytes: number; timeoutMs: number; requireImageMime: boolean },
): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  let current = validateCoinImageUrl(initialUrl);
  if (!current) return null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let url: URL;
    try {
      url = new URL(current);
    } catch {
      return null;
    }

    if (!(await assertPublicHostname(url.hostname))) return null;

    let response: Response;
    try {
      response = await fetch(url.href, {
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(opts.timeoutMs),
        headers: { accept: opts.accept },
      });
    } catch {
      return null;
    }

    if (REDIRECTS.has(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location || hop === MAX_REDIRECTS) return null;
      let nextRaw: string;
      try {
        nextRaw = new URL(location, url).href;
      } catch {
        return null;
      }
      const safeNext = validateCoinImageUrl(nextRaw);
      if (!safeNext) return null;
      current = safeNext;
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }

    let contentType = "application/octet-stream";
    if (opts.requireImageMime) {
      const normalized = normalizeImageContentType(response.headers.get("content-type"));
      if (!normalized) {
        await response.body?.cancel();
        return null;
      }
      contentType = normalized;
    }

    const bytes = await readBoundedBytes(response, opts.maxBytes);
    if (!bytes) return null;
    return { bytes, contentType };
  }

  return null;
}

async function resolveCoinImageFresh(mint: string): Promise<CachedCoinImage | null> {
  const metadataUri = await readOnChainMetadataUri(mint);
  if (!metadataUri) return null;

  const metaFetch = await safeFetchBytes(metadataUri, {
    accept: "application/json",
    maxBytes: METADATA_MAX_BYTES,
    timeoutMs: METADATA_TIMEOUT_MS,
    requireImageMime: false,
  });
  if (!metaFetch) return null;

  let metadataJson: unknown;
  try {
    metadataJson = JSON.parse(new TextDecoder("utf-8").decode(metaFetch.bytes));
  } catch {
    return null;
  }

  const imageUrl = extractMetadataImageUrl(metadataJson);
  if (!imageUrl) return null;

  const imageFetch = await safeFetchBytes(imageUrl, {
    accept: "image/avif,image/webp,image/png,image/jpeg,image/gif",
    maxBytes: COIN_IMAGE_MAX_BYTES,
    timeoutMs: IMAGE_TIMEOUT_MS,
    requireImageMime: true,
  });
  if (!imageFetch) return null;

  const now = Date.now();
  imageCache.set(mint, imageFetch.bytes, imageFetch.contentType, now);
  return {
    bytes: imageFetch.bytes,
    contentType: imageFetch.contentType,
    cachedAt: now,
  };
}

async function resolveCoinImage(mint: string): Promise<{ image: CachedCoinImage | null; hit: boolean }> {
  const now = Date.now();
  const cached = imageCache.get(mint, now);
  if (cached) return { image: cached, hit: true };

  const negUntil = negativeCache.get(mint);
  if (negUntil !== undefined && negUntil > now) {
    return { image: null, hit: true };
  }

  let pending = inflight.get(mint);
  if (!pending) {
    pending = resolveCoinImageFresh(mint).finally(() => {
      if (inflight.get(mint) === pending) inflight.delete(mint);
    });
    inflight.set(mint, pending);
  }

  const resolved = await pending;
  if (!resolved) {
    const doneAt = Date.now();
    pruneNegativeCache(doneAt);
    negativeCache.set(mint, doneAt + NEGATIVE_TTL_MS);
  }
  return { image: resolved, hit: false };
}

function buildImageResponse(image: CachedCoinImage, hit: boolean, headOnly: boolean): Response {
  const body = headOnly ? null : new Uint8Array(image.bytes);
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": image.contentType,
      "content-length": String(image.bytes.byteLength),
      "cache-control": COIN_IMAGE_CACHE_CONTROL,
      "x-content-type-options": "nosniff",
      "x-blood-image-cache": hit ? "HIT" : "MISS",
    },
  });
}

export async function GET(
  request: Request,
  { params }: RouteContext<"/api/coin-image/[mint]">,
): Promise<Response> {
  if (isTooMuch(request, "coin-image", 240)) {
    return refuse("Too much at once. Wait a minute.", 429);
  }
  const { mint } = await params;
  if (!ADDRESS.test(mint)) {
    return refuse("This is no address.", 400);
  }
  const own = ownLogo(mint);
  if (own) return own;

  const { image, hit } = await resolveCoinImage(mint);
  if (!image) {
    return new Response(null, {
      status: 404,
      headers: {
        "cache-control": "public, max-age=60",
        "x-content-type-options": "nosniff",
      },
    });
  }
  return buildImageResponse(image, hit, false);
}

export async function HEAD(
  request: Request,
  { params }: RouteContext<"/api/coin-image/[mint]">,
): Promise<Response> {
  if (isTooMuch(request, "coin-image", 240)) {
    return refuse("Too much at once. Wait a minute.", 429);
  }
  const { mint } = await params;
  if (!ADDRESS.test(mint)) {
    return refuse("This is no address.", 400);
  }
  const own = ownLogo(mint);
  if (own) return own;

  const { image, hit } = await resolveCoinImage(mint);
  if (!image) {
    return new Response(null, {
      status: 404,
      headers: {
        "cache-control": "public, max-age=60",
        "x-content-type-options": "nosniff",
      },
    });
  }
  return buildImageResponse(image, hit, true);
}
