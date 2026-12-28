import { lookup } from "node:dns/promises";
import { PublicKey } from "@solana/web3.js";
import { type ChainMeta, type CoinAbout, isPublicIp, metadataFetchCandidates, readMetadataJson, readMetaplexMeta, readToken2022Meta, safeMetadataUrl } from "@/lib/about-read";
import { readMarket } from "@/lib/node";
import { readAboutCoin } from "@/lib/ours-read";
import { isTooMuch } from "@/lib/pace";
import { type Account, ADDRESS, bytesOf, refuse, rpc } from "@/lib/rpc";

export const dynamic = "force-dynamic";

const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const METAPLEX_ID = new PublicKey("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const METAPLEX_OWNER = METAPLEX_ID.toBase58();

const MAX_BODY_BYTES = 65_536;
const FETCH_TIMEOUT_MS = 4_000;
const CACHE_MAX = 500;
const HIT_TTL_MS = 5 * 60_000;
const SHORT_TTL_MS = 30_000;

const CACHE_RESOLVED = "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400";
const CACHE_DEGRADED = "public, max-age=0, s-maxage=60, stale-while-revalidate=300";
const CACHE_NOT_FOUND = "public, max-age=0, s-maxage=30";

type Resolved = { status: 200; about: CoinAbout; degraded: boolean } | { status: 404; cacheable: boolean };
type CacheEntry = { until: number; pending: Promise<Resolved> };

/** Bounded single-flight cache so concurrent requests for a new mint coalesce to one upstream fetch. */
const inflight = new Map<string, CacheEntry>();

async function readFromNode(mint: string): Promise<ChainMeta | null> {
  const body = await readMarket(`/market/about/${mint}`, 30);
  if (typeof body !== "string") return null;
  try {
    const meta = readAboutCoin(JSON.parse(body));
    return meta && (meta.name || meta.symbol || meta.uri) ? meta : null;
  } catch {
    return null;
  }
}

async function readFromChain(mint: string, mintKey: PublicKey): Promise<{ meta: ChainMeta | null; failed: boolean }> {
  const [metaplexPda] = PublicKey.findProgramAddressSync([Buffer.from("metadata"), METAPLEX_ID.toBuffer(), mintKey.toBuffer()], METAPLEX_ID);
  try {
    const { value } = await rpc<{ value: (Account | null)[] }>("getMultipleAccounts", [mint, metaplexPda.toBase58()], { encoding: "base64", commitment: "confirmed" });
    const [mintAccount, pdaAccount] = value;
    if (mintAccount?.owner === TOKEN_2022) {
      const embedded = readToken2022Meta(bytesOf(mintAccount));
      if (embedded) return { meta: embedded, failed: false };
    }
    if (pdaAccount?.owner === METAPLEX_OWNER) {
      return { meta: readMetaplexMeta(bytesOf(pdaAccount)), failed: false };
    }
    return { meta: null, failed: false };
  } catch {
    return { meta: null, failed: true };
  }
}

async function readBoundedText(response: Response, limit: number): Promise<string | null> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

const REDIRECTS = new Set([301, 302, 307, 308]);

async function assertPublicHost(hostname: string): Promise<"ok" | "blocked" | "error"> {
  try {
    const resolved = await lookup(hostname, { all: true, verbatim: true });
    if (!resolved.length || !resolved.every((entry) => isPublicIp(entry.address))) return "blocked";
    return "ok";
  } catch {
    return "error";
  }
}

async function fetchCandidateJson(initialHref: string): Promise<{ data: unknown } | { status: "blocked" | "error" }> {
  let currentHref = initialHref;
  for (let hop = 0; hop <= 1; hop++) {
    let url: URL;
    try {
      url = new URL(currentHref);
    } catch {
      return { status: "blocked" };
    }
    const hostCheck = await assertPublicHost(url.hostname);
    if (hostCheck !== "ok") return { status: hostCheck };

    let response: Response;
    try {
      response = await fetch(url.href, {
        redirect: "manual",
        cache: "no-store",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: { accept: "application/json" },
      });
    } catch {
      return { status: "error" };
    }

    if (REDIRECTS.has(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location || hop === 1) return { status: "error" };
      let nextRaw: string;
      try {
        nextRaw = new URL(location, url).href;
      } catch {
        return { status: "blocked" };
      }
      const safeNext = safeMetadataUrl(nextRaw);
      if (!safeNext) return { status: "blocked" };
      currentHref = safeNext;
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel();
      return { status: "error" };
    }

    const contentLength = response.headers.get("content-length");
    if (contentLength !== null && Number(contentLength) > MAX_BODY_BYTES) {
      await response.body?.cancel();
      return { status: "error" };
    }

    try {
      const rawText = await readBoundedText(response, MAX_BODY_BYTES);
      if (rawText === null) return { status: "error" };
      const parsed: unknown = JSON.parse(rawText);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { status: "error" };
      return { data: parsed };
    } catch {
      return { status: "error" };
    }
  }
  return { status: "error" };
}

async function fetchMetadata(base: ChainMeta): Promise<{ about: CoinAbout; degraded: boolean }> {
  const fallback = readMetadataJson({}, base);
  const candidates = metadataFetchCandidates(base.uri);
  if (!candidates.length) return { about: fallback, degraded: false };

  let hadError = false;
  for (const href of candidates) {
    const outcome = await fetchCandidateJson(href);
    if ("data" in outcome) return { about: readMetadataJson(outcome.data, base), degraded: false };
    if (outcome.status === "error") hadError = true;
  }
  return { about: fallback, degraded: hadError };
}

async function resolveAbout(mint: string, mintKey: PublicKey): Promise<Resolved> {
  const nodeMeta = await readFromNode(mint);
  if (nodeMeta) {
    const { about, degraded } = await fetchMetadata(nodeMeta);
    return { status: 200, about, degraded };
  }

  const chain = await readFromChain(mint, mintKey);
  if (!chain.meta) return { status: 404, cacheable: !chain.failed };

  const { about, degraded } = await fetchMetadata(chain.meta);
  return { status: 200, about, degraded };
}

function getOrResolve(mint: string, mintKey: PublicKey): Promise<Resolved> {
  const now = Date.now();
  const cached = inflight.get(mint);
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
    until: now + HIT_TTL_MS,
    pending: resolveAbout(mint, mintKey),
  };
  inflight.set(mint, entry);

  entry.pending.then(
    (result) => {
      if (inflight.get(mint) !== entry) return;
      if (result.status === 404) {
        if (!result.cacheable) inflight.delete(mint);
        else entry.until = Date.now() + SHORT_TTL_MS;
      } else if (result.degraded) {
        entry.until = Date.now() + SHORT_TTL_MS;
      } else {
        entry.until = Date.now() + HIT_TTL_MS;
      }
    },
    () => {
      if (inflight.get(mint) === entry) inflight.delete(mint);
    },
  );

  return entry.pending;
}

/** Resolves token metadata (name, symbol, description, image, links) from our Blood node or on-chain accounts. */
export async function GET(request: Request, { params }: { params: Promise<{ mint: string }> }) {
  if (isTooMuch(request, "about", 120)) return refuse("Too much at once. Wait a minute.", 429);
  const { mint } = await params;

  let mintKey: PublicKey;
  try {
    if (!ADDRESS.test(mint)) throw 0;
    mintKey = new PublicKey(mint);
  } catch {
    return refuse("This is no address.", 400);
  }

  const result = await getOrResolve(mint, mintKey);
  if (result.status === 404) {
    return Response.json(null, {
      status: 404,
      headers: { "cache-control": result.cacheable ? CACHE_NOT_FOUND : "no-store" },
    });
  }

  return Response.json(result.about, {
    headers: { "cache-control": result.degraded ? CACHE_DEGRADED : CACHE_RESOLVED },
  });
}
