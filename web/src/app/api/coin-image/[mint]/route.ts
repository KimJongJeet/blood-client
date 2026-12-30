import { lookup } from "node:dns/promises";
import { PublicKey } from "@solana/web3.js";
import { readFromChain, readFromNode } from "@/lib/about-server";
import {
  allIpsPublic,
  BoundedImageLruCache,
  type CachedCoinImage,
  COIN_IMAGE_CACHE_CONTROL,
  COIN_IMAGE_MAX_BYTES,
  extractMetadataImageUrl,
  pictureType,
  readBoundedBytes,
  validateCoinImageUrl,
  waysTo,
} from "@/lib/coin-image";
import { isTooMuch } from "@/lib/pace";
import { twice } from "@/lib/patience";
import { OWN_LOGOS } from "@/lib/picture";
import { ADDRESS, refuse } from "@/lib/rpc";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

const METADATA_MAX_BYTES = 65_536;
/** How long a file may take, and after how long it is asked for once more. Some places need seconds for a new one. */
const [FILE_MS, LATE_MS] = [12_000, 2_500];
/** How long nobody looks again after no picture was found. One that was just made can have it in a moment. */
const NONE_MS = 5_000;
const NEGATIVE_CACHE_MAX = 1_000;
const MAX_REDIRECTS = 2;
const REDIRECTS = new Set([301, 302, 307, 308]);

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
 * manual redirect chasing (<= MAX_REDIRECTS), and strict response byte capping. The first address is one of `waysTo`.
 */
async function safeFetchBytes(initialUrl: string, maxBytes: number, timeoutMs: number): Promise<Uint8Array | null> {
  let current = initialUrl;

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
        signal: AbortSignal.timeout(timeoutMs),
        // Whoever asks Arweave for something special gets the way to the file in words, and not the file.
        headers: { accept: "*/*" },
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

    return readBoundedBytes(response, maxBytes);
  }

  return null;
}

/** The file at the address that somebody wrote down, or undefined. The first place that hands it out counts. */
async function fetchFile(address: unknown, maxBytes: number) {
  const ways = waysTo(address);
  let turn = 0;
  const ask = async (timeoutMs: number) => (await safeFetchBytes(ways[turn++ % ways.length], maxBytes, timeoutMs)) ?? undefined;
  return ways.length ? twice(ask, FILE_MS, LATE_MS) : undefined;
}

async function resolveCoinImageFresh(mint: string): Promise<CachedCoinImage | null> {
  // Our engine has seen most coins being made. The others have it written in an account.
  const uri = (await readFromNode(mint))?.uri || (await readFromChain(mint, new PublicKey(mint))).meta?.uri;
  const metadata = await fetchFile(uri, METADATA_MAX_BYTES);
  if (!metadata) return null;

  let metadataJson: unknown;
  try {
    metadataJson = JSON.parse(new TextDecoder("utf-8").decode(metadata));
  } catch {
    return null;
  }

  const bytes = await fetchFile(extractMetadataImageUrl(metadataJson), COIN_IMAGE_MAX_BYTES);
  // It leaves from our own address, so it has to be a picture and nothing that a browser could run.
  const contentType = bytes && pictureType(bytes);
  if (!contentType) return null;

  const now = Date.now();
  imageCache.set(mint, bytes, contentType, now);
  return { bytes, contentType, cachedAt: now };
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
    negativeCache.set(mint, doneAt + NONE_MS);
  }
  return { image: resolved, hit: false };
}

/** The picture of a coin, from this site. Whoever only asks for the head of it gets the head of the same answer. */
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
  const location = OWN_LOGOS.get(mint);
  if (location) {
    return new Response(null, { status: 308, headers: { location, "cache-control": "public, max-age=86400" } });
  }

  const { image, hit } = await resolveCoinImage(mint).catch(() => ({ image: null, hit: false }));
  if (!image) {
    // Everybody who looks at the same coin waits for the same few seconds, and no browser keeps the answer.
    return new Response(null, {
      status: 404,
      headers: {
        "cache-control": `public, max-age=0, s-maxage=${NONE_MS / 1000}`,
        "x-content-type-options": "nosniff",
      },
    });
  }
  return new Response(new Uint8Array(image.bytes), {
    headers: {
      "content-type": image.contentType,
      "content-length": String(image.bytes.byteLength),
      "cache-control": COIN_IMAGE_CACHE_CONTROL,
      "x-content-type-options": "nosniff",
      "x-blood-image-cache": hit ? "HIT" : "MISS",
    },
  });
}
