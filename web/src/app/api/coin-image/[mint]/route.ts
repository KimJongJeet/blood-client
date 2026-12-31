import { PublicKey } from "@solana/web3.js";
import { readFromChain, readFromNode } from "@/lib/about-server";
import { fetchFile, readCoinFile } from "@/lib/coin-file";
import { BoundedImageLruCache, type CachedCoinImage, COIN_IMAGE_CACHE_CONTROL, COIN_IMAGE_MAX_BYTES, extractMetadataImageUrl } from "@/lib/coin-image";
import { isTooMuch } from "@/lib/pace";
import { OWN_LOGOS } from "@/lib/picture";
import { ADDRESS, refuse } from "@/lib/rpc";
import { small } from "@/lib/small-picture";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** How long nobody looks again after no picture was found. One that was just made can have it in a moment. */
const NONE_MS = 5_000;
const NEGATIVE_CACHE_MAX = 1_000;

const imageCache = new BoundedImageLruCache({
  maxEntries: 2_000,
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

async function resolveCoinImageFresh(mint: string): Promise<CachedCoinImage | null> {
  // Our engine has seen most coins being made. The others have it written in an account.
  const uri = (await readFromNode(mint))?.uri || (await readFromChain(mint, new PublicKey(mint))).meta?.uri;
  const about = await readCoinFile(uri).catch(() => null);
  const file = await fetchFile(extractMetadataImageUrl(about), COIN_IMAGE_MAX_BYTES);
  const image = file && (await small(file));
  if (!image) return null;

  const now = Date.now();
  imageCache.set(mint, image.bytes, image.contentType, now);
  return { ...image, cachedAt: now };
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
