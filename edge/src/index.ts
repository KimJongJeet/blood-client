// Blood RPC Global Anycast Edge Cloudflare Worker entry point.
// Terminates TLS & CORS preflights city-locally across 330+ Cloudflare PoPs,
// serves sub-millisecond L1 RAM (SWR + singleflight) and L2 PoP cache hits,
// passes WebSocket upgrades straight through, and enforces 2.5s post-write
// read-your-own-writes consistency in front of the Amsterdam Rust origin.

import {
  type CachedEdgeEntry,
  EdgeCache,
  type EdgeWaitUntilCtx,
} from "./cache.ts";
import { handlePreflight } from "./cors.ts";
import {
  applyPostWriteHeaders,
  buildEdgeHeaders,
  extractEdgeColo,
  readOptionalHeader,
} from "./headers.ts";
import {
  type ClassifiedRpc,
  classifyRpcRequest,
  hasRecentWriteBypass,
  inspectRestV1Response,
  inspectRpcResponse,
  isReadOnlyRpcMethod,
  type JsonRpcId,
  rewriteJsonRpcIds,
  shouldUseL2Cache,
} from "./policy.ts";

export interface EdgeEnv {
  ORIGIN_URL?: string;
  ORIGIN_RPC_URL?: string;
  ORIGIN_WS_URL?: string;
  ORIGIN_SHARED_SECRET?: string;
}

export interface EdgeDeps {
  cache?: EdgeCache;
  fetcher?: typeof fetch;
  now?: () => number;
}

interface OriginFetchResult {
  body: string;
  status: number;
  contentType: string;
  originLatencyMs: string | null;
  originSource: string | null;
  originRpcCalls: string | null;
  originProofTier: string | null;
  originMs: number;
  cacheable: boolean;
}

export const DEFAULT_ORIGIN_URL = "https://node.bloodclient.app/state/rpc";
export const DEFAULT_ORIGIN_WS_URL = "https://node.bloodclient.app/state/ws";
export const MAX_RPC_BODY_BYTES = 1024 * 1024;

const GET_ROOT_FRESH_MS = 3_000;
const GET_ROOT_STALE_MS = 10_000;
const V1_HOT_SWR_MS = 300;
const V1_HOT_STALE_MS = 1_200;
const V1_IMMUTABLE_SWR_MS = 60_000;
const V1_IMMUTABLE_STALE_MS = 300_000;
const V1_IMMUTABLE_L2_MAX_AGE_SEC = 86_400;
const L2_CACHE_ORIGIN = "https://edge-cache.bloodclient.app";
const L2_FETCHED_AT_HEADER = "x-blood-edge-fetched-at";

const ALLOWED_POST_PATHS: ReadonlySet<string> = new Set([
  "/",
  "/rpc",
  "/rpc/",
  "/state/rpc",
  "/state/rpc/",
]);

const V1_HOT_PATHS: ReadonlySet<string> = new Set([
  "/v1/slot",
  "/v1/blockhash",
  "/v1/fees",
  "/v1/tip-floor",
  "/v1/schedule",
  "/v1/live",
  "/v1/overview",
  "/v1/shreds",
  "/v1/spec/status",
  "/v1/physics",
  "/v1/alpenglow",
  "/v1/bankhash",
  "/v1/zk/status",
]);

const PROOF_ZK_READ_ONLY_RPC_METHODS: ReadonlySet<string> = new Set([
  "blood_getProof",
  "blood_getEpochValidators",
  "getCompressedAccount",
  "getCompressedAccountProof",
  "blood_verifyGroth16",
]);

interface MatchedV1Route {
  canonicalPath: string;
  tier: "slot-hot" | "immutable";
  swrMs: number;
  staleMs: number;
  l2MaxAgeSec: number;
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

function resolveOriginUrl(env?: EdgeEnv): string {
  const configured = env?.ORIGIN_URL?.trim() || env?.ORIGIN_RPC_URL?.trim();
  return configured && configured.length > 0 ? configured : DEFAULT_ORIGIN_URL;
}

function resolveOriginWsUrl(env?: EdgeEnv): string {
  const configured = env?.ORIGIN_WS_URL?.trim();
  return configured && configured.length > 0 ? configured : DEFAULT_ORIGIN_WS_URL;
}

function resolveStateBaseUrl(originUrl: string): string {
  try {
    const parsed = new URL(originUrl);
    let basePath = parsed.pathname.replace(/\/+$/, "");
    if (basePath.endsWith("/rpc")) {
      basePath = basePath.slice(0, -"/rpc".length);
    }
    if (basePath.length === 0) {
      basePath = "/state";
    }
    return `${parsed.origin}${basePath}`;
  } catch {
    return "https://node.bloodclient.app/state";
  }
}

function buildL2CacheUrl(cacheKey: string): string {
  return `${L2_CACHE_ORIGIN}/rpc/${encodeURIComponent(cacheKey)}`;
}

function buildL2V1CacheUrl(cacheKey: string): string {
  return `${L2_CACHE_ORIGIN}/v1/${encodeURIComponent(cacheKey)}`;
}

function matchV1Route(pathname: string): MatchedV1Route | null {
  let normalized = pathname;
  if (normalized.startsWith("/state/v1/")) {
    normalized = normalized.slice("/state".length);
  }
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }

  if (V1_HOT_PATHS.has(normalized)) {
    return {
      canonicalPath: normalized,
      tier: "slot-hot",
      swrMs: V1_HOT_SWR_MS,
      staleMs: V1_HOT_STALE_MS,
      l2MaxAgeSec: 0,
    };
  }

  const txMatch = /^\/v1\/tx\/([^/]+)$/.exec(normalized);
  if (txMatch) {
    const seg = txMatch[1];
    if (seg.length > 0 && seg !== "." && seg !== "..") {
      return {
        canonicalPath: normalized,
        tier: "immutable",
        swrMs: V1_IMMUTABLE_SWR_MS,
        staleMs: V1_IMMUTABLE_STALE_MS,
        l2MaxAgeSec: V1_IMMUTABLE_L2_MAX_AGE_SEC,
      };
    }
    return null;
  }

  const blockMatch = /^\/v1\/block\/([^/]+)$/.exec(normalized);
  if (blockMatch) {
    const seg = blockMatch[1];
    if (seg.length > 0 && seg !== "." && seg !== "..") {
      return {
        canonicalPath: normalized,
        tier: "immutable",
        swrMs: V1_IMMUTABLE_SWR_MS,
        staleMs: V1_IMMUTABLE_STALE_MS,
        l2MaxAgeSec: V1_IMMUTABLE_L2_MAX_AGE_SEC,
      };
    }
    return null;
  }

  const physicsSlotMatch = /^\/v1\/physics\/([^/]+)$/.exec(normalized);
  if (physicsSlotMatch) {
    const seg = physicsSlotMatch[1];
    if (seg.length > 0 && seg !== "." && seg !== "..") {
      return {
        canonicalPath: normalized,
        tier: "slot-hot",
        swrMs: 2_000,
        staleMs: 15_000,
        l2MaxAgeSec: 0,
      };
    }
    return null;
  }

  if (normalized === "/v1/proof/epoch") {
    return {
      canonicalPath: normalized,
      tier: "slot-hot",
      swrMs: 5_000,
      staleMs: 30_000,
      l2MaxAgeSec: 0,
    };
  }

  const proofBlockMatch = /^\/v1\/proof\/block\/([^/]+)$/.exec(normalized);
  if (proofBlockMatch) {
    const seg = proofBlockMatch[1];
    if (seg === "latest") {
      return {
        canonicalPath: normalized,
        tier: "slot-hot",
        swrMs: V1_HOT_SWR_MS,
        staleMs: V1_HOT_STALE_MS,
        l2MaxAgeSec: 0,
      };
    }
    if (seg.length > 0 && seg !== "." && seg !== "..") {
      return {
        canonicalPath: normalized,
        tier: "immutable",
        swrMs: V1_IMMUTABLE_SWR_MS,
        staleMs: V1_IMMUTABLE_STALE_MS,
        l2MaxAgeSec: V1_IMMUTABLE_L2_MAX_AGE_SEC,
      };
    }
    return null;
  }

  const proofTxMatch = /^\/v1\/proof\/tx\/([^/]+)$/.exec(normalized);
  if (proofTxMatch) {
    const seg = proofTxMatch[1];
    if (seg.length > 0 && seg !== "." && seg !== "..") {
      return {
        canonicalPath: normalized,
        tier: "immutable",
        swrMs: V1_IMMUTABLE_SWR_MS,
        staleMs: V1_IMMUTABLE_STALE_MS,
        l2MaxAgeSec: V1_IMMUTABLE_L2_MAX_AGE_SEC,
      };
    }
    return null;
  }

  const proofAccountMatch = /^\/v1\/proof\/account\/([^/]+)$/.exec(normalized);
  if (proofAccountMatch) {
    const seg = proofAccountMatch[1];
    if (seg.length > 0 && seg !== "." && seg !== "..") {
      return {
        canonicalPath: normalized,
        tier: "slot-hot",
        swrMs: V1_HOT_SWR_MS,
        staleMs: V1_HOT_STALE_MS,
        l2MaxAgeSec: 0,
      };
    }
    return null;
  }

  const traceMatch = /^\/v1\/trace\/([^/]+)$/.exec(normalized);
  if (traceMatch) {
    const seg = traceMatch[1];
    if (seg.length > 0 && seg !== "." && seg !== "..") {
      return {
        canonicalPath: normalized,
        tier: "slot-hot",
        swrMs: 5_000,
        staleMs: 30_000,
        l2MaxAgeSec: 0,
      };
    }
    return null;
  }

  return null;
}

function canonicalizeSearchParams(searchParams: URLSearchParams): string {
  const entries: Array<[string, string]> = [];
  searchParams.forEach((value, key) => {
    entries.push([key, value]);
  });
  if (entries.length === 0) {
    return "";
  }
  entries.sort((a, b) => {
    if (a[0] !== b[0]) {
      return a[0] < b[0] ? -1 : 1;
    }
    return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
  });
  const canonical = new URLSearchParams();
  for (let i = 0; i < entries.length; i += 1) {
    canonical.append(entries[i][0], entries[i][1]);
  }
  const qs = canonical.toString();
  return qs.length > 0 ? `?${qs}` : "";
}

function parseGetRpcId(searchParams: URLSearchParams): JsonRpcId {
  if (!searchParams.has("id")) {
    return 1;
  }
  const raw = (searchParams.get("id") ?? "").trim();
  if (raw === "null") {
    return null;
  }
  if (/^-?(?:0|[1-9]\d*)$/.test(raw)) {
    const num = Number(raw);
    if (Number.isSafeInteger(num)) {
      return num;
    }
  }
  if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === "string") {
        return parsed;
      }
    } catch {
      // Fall through to raw string id.
    }
  }
  return raw;
}

function parseUrlSafe(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function isWebSocketUpgrade(request: Request): boolean {
  const upgrade = request.headers.get("upgrade");
  return upgrade !== null && upgrade.trim().toLowerCase() === "websocket";
}

function parsePathname(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "/";
  }
}

function monotonicNowMs(): number {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function hasBloodProofRequest(headers: Headers, rawBody?: string): boolean {
  const hdr = headers.get("x-blood-proof");
  if (hdr !== null) {
    const norm = hdr.trim().toLowerCase();
    if (norm === "1" || norm === "true") {
      return true;
    }
  }
  if (rawBody !== undefined && rawBody.includes('"bloodProof"')) {
    return true;
  }
  return false;
}

function buildUpstreamHeaders(
  env?: EdgeEnv,
  isJsonPost = false,
  forwardBloodProof = false,
): Headers {
  const headers = new Headers();
  if (isJsonPost) {
    headers.set("Content-Type", "application/json");
  }
  headers.set("Accept-Encoding", "zstd, gzip");
  if (forwardBloodProof) {
    headers.set("x-blood-proof", "1");
  }

  const secret = env?.ORIGIN_SHARED_SECRET?.trim();
  if (secret && secret.length > 0) {
    headers.set("x-blood-edge-secret", secret);
  }
  return headers;
}

async function readBodyWithLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; tooLarge: true }> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const parsedLength = Number(contentLengthHeader.trim());
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return { ok: false, tooLarge: true };
    }
  }

  if (request.body && typeof request.body.getReader === "function") {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => undefined);
            return { ok: false, tooLarge: true };
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }

    if (chunks.length === 0) {
      return { ok: true, text: "" };
    }
    if (chunks.length === 1) {
      return { ok: true, text: TEXT_DECODER.decode(chunks[0]) };
    }

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      merged.set(chunks[i], offset);
      offset += chunks[i].byteLength;
    }
    return { ok: true, text: TEXT_DECODER.decode(merged) };
  }

  const text = await request.text();
  if (TEXT_ENCODER.encode(text).byteLength > maxBytes) {
    return { ok: false, tooLarge: true };
  }
  return { ok: true, text };
}

function parseMaxAgeSeconds(cacheControl: string | null): number | null {
  if (!cacheControl) {
    return null;
  }
  const match = /(?:^|,)\s*max-age\s*=\s*(\d+)/i.exec(cacheControl);
  if (!match) {
    return null;
  }
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function computePromotedL1Ttl(
  l2Headers: Headers,
  policy: { swrMs: number; staleMs: number; l2MaxAgeSec: number },
  nowMs: number,
): { fetchedAt: number; freshMs: number; staleMs: number } {
  const fetchedAtRaw = readOptionalHeader(l2Headers, L2_FETCHED_AT_HEADER);
  if (fetchedAtRaw !== null) {
    const fetchedAt = Number(fetchedAtRaw);
    if (Number.isFinite(fetchedAt) && fetchedAt > 0) {
      const ageMs = Math.max(0, nowMs - fetchedAt);
      const l2RemainingMs = Math.max(0, policy.l2MaxAgeSec * 1_000 - ageMs);
      const freshMs = Math.max(0, Math.min(policy.swrMs - ageMs, l2RemainingMs));
      const staleMs = Math.max(freshMs, policy.staleMs - ageMs);
      return { fetchedAt, freshMs, staleMs };
    }
  }

  const maxAgeSec = parseMaxAgeSeconds(l2Headers.get("cache-control")) ?? policy.l2MaxAgeSec;
  const ageHeader = readOptionalHeader(l2Headers, "age");
  const ageSec = ageHeader !== null && Number.isFinite(Number(ageHeader)) ? Math.max(0, Number(ageHeader)) : 0;
  const l2RemainingMs = Math.max(0, (maxAgeSec - ageSec) * 1_000);
  const freshMs = Math.min(policy.swrMs, l2RemainingMs);
  const staleMs = Math.max(freshMs, Math.min(policy.staleMs, l2RemainingMs));
  return {
    fetchedAt: Math.max(0, nowMs - ageSec * 1_000),
    freshMs,
    staleMs,
  };
}

function buildL2ResponseForStorage(
  body: string,
  status: number,
  contentType: string,
  originLatencyMs: string | null,
  originSource: string | null,
  originRpcCalls: string | null,
  fetchedAtMs: number,
): Response {
  const headers = new Headers();
  headers.set("Content-Type", contentType || "application/json");
  headers.set(L2_FETCHED_AT_HEADER, String(Math.floor(fetchedAtMs)));
  if (originLatencyMs) {
    headers.set("x-blood-latency-ms", originLatencyMs);
  }
  if (originSource) {
    headers.set("x-blood-source", originSource);
  }
  headers.set("x-blood-rpc-calls", originRpcCalls ?? "0");
  return new Response(body, { status, headers });
}

export function createEdgeHandler(deps?: EdgeDeps): {
  fetch(request: Request, env?: EdgeEnv, ctx?: EdgeWaitUntilCtx): Promise<Response>;
} {
  const cache = deps?.cache ?? new EdgeCache();
  const fetcher: typeof fetch =
    deps?.fetcher ?? ((input, init) => globalThis.fetch(input, init));
  const now = deps?.now ?? (() => Date.now());
  const hasCustomClock = typeof deps?.now === "function";

  function measureElapsedMs(clockStart: number, perfStart: number): number {
    if (hasCustomClock) {
      const clockDelta = now() - clockStart;
      if (clockDelta > 0) {
        return clockDelta;
      }
    }
    return Math.max(0, monotonicNowMs() - perfStart);
  }

  async function fetchAndStoreRpcOrigin(
    originUrl: string,
    classified: ClassifiedRpc,
    cacheKey: string,
    l2Url: string,
    env?: EdgeEnv,
    ctx?: EdgeWaitUntilCtx,
  ): Promise<OriginFetchResult> {
    const originClockStart = now();
    const originPerfStart = monotonicNowMs();

    const originRes = await fetcher(originUrl, {
      method: "POST",
      headers: buildUpstreamHeaders(env, true),
      body: classified.normalizedBody,
    });

    const bodyText = await originRes.text();
    const originMs = measureElapsedMs(originClockStart, originPerfStart);
    const originLatencyMs = readOptionalHeader(originRes.headers, "x-blood-latency-ms");
    const originSource = readOptionalHeader(originRes.headers, "x-blood-source");
    const originRpcCalls = readOptionalHeader(originRes.headers, "x-blood-rpc-calls");
    const originProofTier = readOptionalHeader(originRes.headers, "x-blood-proof-tier");
    const contentType =
      readOptionalHeader(originRes.headers, "content-type") ?? "application/json";

    const inspection = inspectRpcResponse(bodyText, classified.tier);
    const cacheable = originRes.status === 200 && inspection.cacheable;

    if (cacheable) {
      const fetchedAt = now();
      cache.setL1(cacheKey, {
        body: bodyText,
        status: originRes.status,
        contentType,
        fetchedAt,
        freshUntil: fetchedAt + classified.swrMs,
        staleUntil: fetchedAt + classified.staleMs,
        originLatencyMs,
        originSource,
      });

      if (shouldUseL2Cache(classified.tier, classified.l2MaxAgeSec)) {
        const l2Response = buildL2ResponseForStorage(
          bodyText,
          originRes.status,
          contentType,
          originLatencyMs,
          originSource,
          originRpcCalls,
          fetchedAt,
        );
        cache.putL2(l2Url, l2Response, classified.l2MaxAgeSec, ctx);
      }
    }

    return {
      body: bodyText,
      status: originRes.status,
      contentType,
      originLatencyMs,
      originSource,
      originRpcCalls,
      originProofTier,
      originMs,
      cacheable,
    };
  }

  async function fetchAndStoreGetV1(
    targetOriginUrl: string,
    route: MatchedV1Route,
    cacheKey: string,
    l2Url: string,
    env?: EdgeEnv,
    ctx?: EdgeWaitUntilCtx,
  ): Promise<OriginFetchResult> {
    const originClockStart = now();
    const originPerfStart = monotonicNowMs();

    const originRes = await fetcher(targetOriginUrl, {
      method: "GET",
      headers: buildUpstreamHeaders(env, false),
    });

    const bodyText = await originRes.text();
    const originMs = measureElapsedMs(originClockStart, originPerfStart);
    const originLatencyMs = readOptionalHeader(originRes.headers, "x-blood-latency-ms");
    const originSource = readOptionalHeader(originRes.headers, "x-blood-source");
    const originRpcCalls = readOptionalHeader(originRes.headers, "x-blood-rpc-calls");
    const originProofTier = readOptionalHeader(originRes.headers, "x-blood-proof-tier");
    const contentType =
      readOptionalHeader(originRes.headers, "content-type") ?? "application/json";

    const inspection = inspectRestV1Response(bodyText, route.tier);
    const cacheable = originRes.status === 200 && inspection.cacheable;

    if (cacheable) {
      const fetchedAt = now();
      cache.setL1(cacheKey, {
        body: bodyText,
        status: originRes.status,
        contentType,
        fetchedAt,
        freshUntil: fetchedAt + route.swrMs,
        staleUntil: fetchedAt + route.staleMs,
        originLatencyMs,
        originSource,
      });

      if (shouldUseL2Cache(route.tier, route.l2MaxAgeSec)) {
        const l2Response = buildL2ResponseForStorage(
          bodyText,
          originRes.status,
          contentType,
          originLatencyMs,
          originSource,
          originRpcCalls,
          fetchedAt,
        );
        cache.putL2(l2Url, l2Response, route.l2MaxAgeSec, ctx);
      }
    }

    return {
      body: bodyText,
      status: originRes.status,
      contentType,
      originLatencyMs,
      originSource,
      originRpcCalls,
      originProofTier,
      originMs,
      cacheable,
    };
  }

  async function fetchAndStoreGetRoot(
    originUrl: string,
    getCacheKey: string,
    env?: EdgeEnv,
  ): Promise<OriginFetchResult> {
    const originClockStart = now();
    const originPerfStart = monotonicNowMs();

    const originRes = await fetcher(originUrl, {
      method: "GET",
      headers: buildUpstreamHeaders(env, false),
    });

    const bodyText = await originRes.text();
    const originMs = measureElapsedMs(originClockStart, originPerfStart);
    const originLatencyMs = readOptionalHeader(originRes.headers, "x-blood-latency-ms");
    const originSource = readOptionalHeader(originRes.headers, "x-blood-source");
    const originRpcCalls = readOptionalHeader(originRes.headers, "x-blood-rpc-calls");
    const originProofTier = readOptionalHeader(originRes.headers, "x-blood-proof-tier");
    const contentType =
      readOptionalHeader(originRes.headers, "content-type") ?? "application/json";

    const cacheable = originRes.status === 200;
    if (cacheable) {
      const fetchedAt = now();
      cache.setL1(getCacheKey, {
        body: bodyText,
        status: originRes.status,
        contentType,
        fetchedAt,
        freshUntil: fetchedAt + GET_ROOT_FRESH_MS,
        staleUntil: fetchedAt + GET_ROOT_STALE_MS,
        originLatencyMs,
        originSource,
      });
    }

    return {
      body: bodyText,
      status: originRes.status,
      contentType,
      originLatencyMs,
      originSource,
      originRpcCalls,
      originProofTier,
      originMs,
      cacheable,
    };
  }

  async function handleGetV1(
    request: Request,
    parsedUrl: URL,
    route: MatchedV1Route,
    originUrl: string,
    colo: string,
    reqClockStart: number,
    reqPerfStart: number,
    env?: EdgeEnv,
    ctx?: EdgeWaitUntilCtx,
  ): Promise<Response> {
    const stateBase = resolveStateBaseUrl(originUrl);
    const targetOriginUrl = `${stateBase}${route.canonicalPath}${parsedUrl.search}`;
    const bypassV1 =
      route.tier === "slot-hot" && hasRecentWriteBypass(request.headers, reqClockStart);

    if (bypassV1) {
      const originClockStart = now();
      const originPerfStart = monotonicNowMs();
      try {
        const originRes = await fetcher(targetOriginUrl, {
          method: "GET",
          headers: buildUpstreamHeaders(env, false),
        });
        const bodyText = await originRes.text();
        const originMs = measureElapsedMs(originClockStart, originPerfStart);
        const headers = buildEdgeHeaders({
          cacheStatus: "BYPASS",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs,
          originLatencyMs: readOptionalHeader(originRes.headers, "x-blood-latency-ms"),
          originSource: readOptionalHeader(originRes.headers, "x-blood-source"),
          originRpcCalls: readOptionalHeader(originRes.headers, "x-blood-rpc-calls"),
          contentType:
            readOptionalHeader(originRes.headers, "content-type") ?? "application/json",
        });
        const proofTier = readOptionalHeader(originRes.headers, "x-blood-proof-tier");
        if (proofTier) {
          headers.set("x-blood-proof-tier", proofTier);
        }
        return new Response(bodyText, { status: originRes.status, headers });
      } catch {
        const originMs = measureElapsedMs(originClockStart, originPerfStart);
        const headers = buildEdgeHeaders({
          cacheStatus: "BYPASS",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs,
          originRpcCalls: "0",
          contentType: "application/json",
        });
        return new Response(JSON.stringify({ ok: false, error: "Origin RPC unavailable" }), {
          status: 502,
          headers,
        });
      }
    }

    const canonicalQuery = canonicalizeSearchParams(parsedUrl.searchParams);
    const cacheKey = `v1:rest:${route.tier}:${stateBase}${route.canonicalPath}${canonicalQuery}`;
    const l2Url = buildL2V1CacheUrl(cacheKey);
    const useL2 = shouldUseL2Cache(route.tier, route.l2MaxAgeSec);

    // Step A: L1 isolate RAM cache (fresh HIT or STALE-L1 with background SWR).
    const l1 = cache.getL1(cacheKey, reqClockStart);

    if (l1.state === "HIT" && l1.entry) {
      const headers = buildEdgeHeaders({
        cacheStatus: "HIT-L1",
        colo,
        edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
        originMs: 0,
        originLatencyMs: l1.entry.originLatencyMs,
        originSource: l1.entry.originSource,
        originRpcCalls: "0",
        contentType: l1.entry.contentType,
      });
      return new Response(l1.entry.body, { status: l1.entry.status, headers });
    }

    if (l1.state === "STALE" && l1.entry) {
      const bgRefresh = cache
        .singleflight(cacheKey, () =>
          fetchAndStoreGetV1(targetOriginUrl, route, cacheKey, l2Url, env, ctx),
        )
        .catch(() => undefined);
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(bgRefresh);
      }

      const headers = buildEdgeHeaders({
        cacheStatus: "STALE-L1",
        colo,
        edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
        originMs: 0,
        originLatencyMs: l1.entry.originLatencyMs,
        originSource: l1.entry.originSource,
        originRpcCalls: "0",
        contentType: l1.entry.contentType,
      });
      return new Response(l1.entry.body, { status: l1.entry.status, headers });
    }

    const expiredEntry: CachedEdgeEntry | undefined =
      l1.state === "EXPIRED" ? l1.entry : undefined;

    // Step B: L2 Cloudflare PoP shared cache ONLY for immutable /v1/tx/* & /v1/block/*.
    if (useL2) {
      const l2Res = await cache.getL2(l2Url);
      if (l2Res !== null && l2Res.status === 200) {
        const l2Body = await l2Res.text();
        if (l2Body.length > 0) {
          const promoteNow = now();
          const originLatencyMs = readOptionalHeader(l2Res.headers, "x-blood-latency-ms");
          const originSource = readOptionalHeader(l2Res.headers, "x-blood-source");
          const originRpcCalls = readOptionalHeader(l2Res.headers, "x-blood-rpc-calls");
          const contentType =
            readOptionalHeader(l2Res.headers, "content-type") ?? "application/json";

          const ttl = computePromotedL1Ttl(l2Res.headers, route, promoteNow);
          if (ttl.staleMs > 0) {
            cache.setL1(cacheKey, {
              body: l2Body,
              status: l2Res.status,
              contentType,
              fetchedAt: ttl.fetchedAt,
              freshUntil: promoteNow + ttl.freshMs,
              staleUntil: promoteNow + ttl.staleMs,
              originLatencyMs,
              originSource,
            });
          }

          const headers = buildEdgeHeaders({
            cacheStatus: "HIT-L2",
            colo,
            edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
            originMs: 0,
            originLatencyMs,
            originSource,
            originRpcCalls,
            contentType,
          });
          return new Response(l2Body, { status: l2Res.status, headers });
        }
      }
    }

    // Step C: Singleflight origin fetch with stale-on-error resilience.
    try {
      const result = await cache.singleflight(cacheKey, () =>
        fetchAndStoreGetV1(targetOriginUrl, route, cacheKey, l2Url, env, ctx),
      );

      if (result.status >= 500 && expiredEntry) {
        const headers = buildEdgeHeaders({
          cacheStatus: "STALE-ON-ERROR",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs: 0,
          originLatencyMs: expiredEntry.originLatencyMs,
          originSource: expiredEntry.originSource,
          originRpcCalls: "0",
          contentType: expiredEntry.contentType,
        });
        return new Response(expiredEntry.body, {
          status: expiredEntry.status,
          headers,
        });
      }

      const headers = buildEdgeHeaders({
        cacheStatus: "MISS",
        colo,
        edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
        originMs: result.originMs,
        originLatencyMs: result.originLatencyMs,
        originSource: result.originSource,
        originRpcCalls: result.originRpcCalls,
        contentType: result.contentType,
      });
      if (result.originProofTier) {
        headers.set("x-blood-proof-tier", result.originProofTier);
      }
      return new Response(result.body, { status: result.status, headers });
    } catch {
      if (expiredEntry) {
        const headers = buildEdgeHeaders({
          cacheStatus: "STALE-ON-ERROR",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs: 0,
          originLatencyMs: expiredEntry.originLatencyMs,
          originSource: expiredEntry.originSource,
          originRpcCalls: "0",
          contentType: expiredEntry.contentType,
        });
        return new Response(expiredEntry.body, {
          status: expiredEntry.status,
          headers,
        });
      }

      const elapsed = measureElapsedMs(reqClockStart, reqPerfStart);
      const headers = buildEdgeHeaders({
        cacheStatus: "MISS",
        colo,
        edgeMs: elapsed,
        originMs: elapsed,
        originRpcCalls: "0",
        contentType: "application/json",
      });
      return new Response(JSON.stringify({ ok: false, error: "Origin RPC unavailable" }), {
        status: 502,
        headers,
      });
    }
  }

  async function handleGetRpc(
    request: Request,
    parsedUrl: URL,
    originUrl: string,
    colo: string,
    reqClockStart: number,
    reqPerfStart: number,
    env?: EdgeEnv,
    ctx?: EdgeWaitUntilCtx,
  ): Promise<Response> {
    const rpcMethod = (parsedUrl.searchParams.get("m") ?? "").trim();
    const rpcId = parseGetRpcId(parsedUrl.searchParams);

    if (rpcMethod.length === 0) {
      const headers = buildEdgeHeaders({
        cacheStatus: "BYPASS",
        colo,
        edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
        originMs: 0,
        originRpcCalls: "0",
        contentType: "application/json",
      });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpcId ?? null,
          error: { code: -32600, message: "Missing RPC method query parameter 'm'" },
        }),
        { status: 400, headers },
      );
    }

    if (!isReadOnlyRpcMethod(rpcMethod) && !PROOF_ZK_READ_ONLY_RPC_METHODS.has(rpcMethod)) {
      const headers = buildEdgeHeaders({
        cacheStatus: "BYPASS",
        colo,
        edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
        originMs: 0,
        originRpcCalls: "0",
        contentType: "application/json",
      });
      headers.set("Allow", "POST");
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpcId ?? null,
          error: { code: -32601, message: "Method not allowed over GET; use POST" },
        }),
        { status: 405, headers },
      );
    }

    let rawParamsJson = "[]";
    const rawParams = parsedUrl.searchParams.get("p");
    if (rawParams !== null && rawParams.trim().length > 0) {
      let parsedParams: unknown;
      try {
        parsedParams = JSON.parse(rawParams);
      } catch {
        const headers = buildEdgeHeaders({
          cacheStatus: "BYPASS",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs: 0,
          originRpcCalls: "0",
          contentType: "application/json",
        });
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpcId ?? null,
            error: { code: -32602, message: "Invalid JSON in 'p' query parameter" },
          }),
          { status: 400, headers },
        );
      }

      if (parsedParams === null || typeof parsedParams !== "object") {
        const headers = buildEdgeHeaders({
          cacheStatus: "BYPASS",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs: 0,
          originRpcCalls: "0",
          contentType: "application/json",
        });
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpcId ?? null,
            error: {
              code: -32602,
              message: "RPC 'p' query parameter must be a JSON array or object",
            },
          }),
          { status: 400, headers },
        );
      }
      // Preserve raw numeric literals in `p` (avoid JS Number rounding of >53-bit integers).
      rawParamsJson = rawParams.trim();
    }

    const syntheticBody = `{"jsonrpc":"2.0","id":${JSON.stringify(rpcId)},"method":${JSON.stringify(rpcMethod)},"params":${rawParamsJson}}`;

    if (TEXT_ENCODER.encode(syntheticBody).byteLength > MAX_RPC_BODY_BYTES) {
      const headers = buildEdgeHeaders({
        cacheStatus: "BYPASS",
        colo,
        edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
        originMs: 0,
        originRpcCalls: "0",
        contentType: "application/json",
      });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpcId ?? null,
          error: { code: -32600, message: "Request body exceeds 1 MiB limit" },
        }),
        { status: 413, headers },
      );
    }

    return executeRpcPayload(
      syntheticBody,
      request.headers,
      originUrl,
      colo,
      reqClockStart,
      reqPerfStart,
      env,
      ctx,
    );
  }

  async function handleGet(
    request: Request,
    originUrl: string,
    colo: string,
    reqClockStart: number,
    reqPerfStart: number,
    env?: EdgeEnv,
    ctx?: EdgeWaitUntilCtx,
  ): Promise<Response> {
    const parsedUrl = parseUrlSafe(request.url);
    const pathname = parsedUrl ? parsedUrl.pathname : parsePathname(request.url);

    // HTTP/3 0-RTT read-only JSON-RPC over GET (`GET /rpc?m=<method>&p=<json>&id=<id>`).
    if (parsedUrl && ALLOWED_POST_PATHS.has(pathname) && parsedUrl.searchParams.has("m")) {
      return handleGetRpc(
        request,
        parsedUrl,
        originUrl,
        colo,
        reqClockStart,
        reqPerfStart,
        env,
        ctx,
      );
    }

    // HTTP/3 0-RTT REST `/v1/*` endpoints forwarded to Amsterdam `/state/v1/*`.
    if (parsedUrl) {
      const v1Route = matchV1Route(pathname);
      if (v1Route !== null) {
        return handleGetV1(
          request,
          parsedUrl,
          v1Route,
          originUrl,
          colo,
          reqClockStart,
          reqPerfStart,
          env,
          ctx,
        );
      }
    }

    const bypassGetCache = hasRecentWriteBypass(request.headers, reqClockStart);

    if (pathname === "/" && !bypassGetCache) {
      const getCacheKey = `v1:get:${originUrl}:/`;
      const l1 = cache.getL1(getCacheKey, reqClockStart);

      if (l1.state === "HIT" && l1.entry) {
        const headers = buildEdgeHeaders({
          cacheStatus: "HIT-L1",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs: 0,
          originLatencyMs: l1.entry.originLatencyMs,
          originSource: l1.entry.originSource,
          originRpcCalls: "0",
          contentType: l1.entry.contentType,
        });
        return new Response(l1.entry.body, { status: l1.entry.status, headers });
      }

      if (l1.state === "STALE" && l1.entry) {
        const bgRefresh = cache
          .singleflight(getCacheKey, () =>
            fetchAndStoreGetRoot(originUrl, getCacheKey, env),
          )
          .catch(() => undefined);
        if (ctx && typeof ctx.waitUntil === "function") {
          ctx.waitUntil(bgRefresh);
        }

        const headers = buildEdgeHeaders({
          cacheStatus: "STALE-L1",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs: 0,
          originLatencyMs: l1.entry.originLatencyMs,
          originSource: l1.entry.originSource,
          originRpcCalls: "0",
          contentType: l1.entry.contentType,
        });
        return new Response(l1.entry.body, { status: l1.entry.status, headers });
      }

      const expiredEntry: CachedEdgeEntry | undefined =
        l1.state === "EXPIRED" ? l1.entry : undefined;

      try {
        const result = await cache.singleflight(getCacheKey, () =>
          fetchAndStoreGetRoot(originUrl, getCacheKey, env),
        );

        if (result.status >= 500 && expiredEntry) {
          const headers = buildEdgeHeaders({
            cacheStatus: "STALE-ON-ERROR",
            colo,
            edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
            originMs: 0,
            originLatencyMs: expiredEntry.originLatencyMs,
            originSource: expiredEntry.originSource,
            originRpcCalls: "0",
            contentType: expiredEntry.contentType,
          });
          return new Response(expiredEntry.body, {
            status: expiredEntry.status,
            headers,
          });
        }

        const headers = buildEdgeHeaders({
          cacheStatus: "MISS",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs: result.originMs,
          originLatencyMs: result.originLatencyMs,
          originSource: result.originSource,
          originRpcCalls: result.originRpcCalls,
          contentType: result.contentType,
        });
        return new Response(result.body, { status: result.status, headers });
      } catch {
        if (expiredEntry) {
          const headers = buildEdgeHeaders({
            cacheStatus: "STALE-ON-ERROR",
            colo,
            edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
            originMs: 0,
            originLatencyMs: expiredEntry.originLatencyMs,
            originSource: expiredEntry.originSource,
            originRpcCalls: "0",
            contentType: expiredEntry.contentType,
          });
          return new Response(expiredEntry.body, {
            status: expiredEntry.status,
            headers,
          });
        }

        const elapsed = measureElapsedMs(reqClockStart, reqPerfStart);
        const headers = buildEdgeHeaders({
          cacheStatus: "MISS",
          colo,
          edgeMs: elapsed,
          originMs: elapsed,
          originRpcCalls: "0",
          contentType: "application/json",
        });
        return new Response(JSON.stringify({ ok: false, error: "Origin RPC unavailable" }), {
          status: 502,
          headers,
        });
      }
    }

    const originClockStart = now();
    const originPerfStart = monotonicNowMs();
    try {
      const originRes = await fetcher(originUrl, {
        method: "GET",
        headers: buildUpstreamHeaders(env, false),
      });
      const bodyText = await originRes.text();
      const originMs = measureElapsedMs(originClockStart, originPerfStart);
      const headers = buildEdgeHeaders({
        cacheStatus: "BYPASS",
        colo,
        edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
        originMs,
        originLatencyMs: readOptionalHeader(originRes.headers, "x-blood-latency-ms"),
        originSource: readOptionalHeader(originRes.headers, "x-blood-source"),
        originRpcCalls: readOptionalHeader(originRes.headers, "x-blood-rpc-calls"),
        contentType:
          readOptionalHeader(originRes.headers, "content-type") ?? "application/json",
      });
      return new Response(bodyText, { status: originRes.status, headers });
    } catch {
      const originMs = measureElapsedMs(originClockStart, originPerfStart);
      const headers = buildEdgeHeaders({
        cacheStatus: "BYPASS",
        colo,
        edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
        originMs,
        originRpcCalls: "0",
        contentType: "application/json",
      });
      return new Response(JSON.stringify({ ok: false, error: "Origin RPC unavailable" }), {
        status: 502,
        headers,
      });
    }
  }

  async function executeRpcPayload(
    rawBody: string,
    requestHeaders: Headers,
    originUrl: string,
    colo: string,
    reqClockStart: number,
    reqPerfStart: number,
    env?: EdgeEnv,
    ctx?: EdgeWaitUntilCtx,
  ): Promise<Response> {
    const requestNowMs = now();
    const classified = classifyRpcRequest(rawBody, requestHeaders, requestNowMs);
    const wantsBloodProof = hasBloodProofRequest(requestHeaders, rawBody);

    // Non-cacheable path (writes, simulations, proof-carrying RPCs, bypass headers/cookies, malformed payloads).
    if (classified.tier === "bypass" || classified.cacheKey === null || wantsBloodProof) {
      const originClockStart = now();
      const originPerfStart = monotonicNowMs();

      try {
        const originRes = await fetcher(originUrl, {
          method: "POST",
          headers: buildUpstreamHeaders(env, true, wantsBloodProof),
          body: rawBody,
        });
        const bodyText = await originRes.text();
        const originMs = measureElapsedMs(originClockStart, originPerfStart);

        const headers = buildEdgeHeaders({
          cacheStatus: "BYPASS",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs,
          originLatencyMs: readOptionalHeader(originRes.headers, "x-blood-latency-ms"),
          originSource: readOptionalHeader(originRes.headers, "x-blood-source"),
          originRpcCalls: readOptionalHeader(originRes.headers, "x-blood-rpc-calls"),
          contentType:
            readOptionalHeader(originRes.headers, "content-type") ?? "application/json",
        });
        const proofTier = readOptionalHeader(originRes.headers, "x-blood-proof-tier");
        if (proofTier) {
          headers.set("x-blood-proof-tier", proofTier);
        }

        if (
          classified.isWrite &&
          originRes.status === 200 &&
          !inspectRpcResponse(bodyText, classified.tier).hasError
        ) {
          applyPostWriteHeaders(headers, now());
        }

        return new Response(bodyText, { status: originRes.status, headers });
      } catch {
        const originMs = measureElapsedMs(originClockStart, originPerfStart);
        const headers = buildEdgeHeaders({
          cacheStatus: "BYPASS",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs,
          originRpcCalls: "0",
          contentType: "application/json",
        });
        const errorId =
          classified.isBatch || classified.ids === undefined ? null : classified.ids;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: errorId,
            error: { code: -32000, message: "Origin RPC unavailable" },
          }),
          { status: 502, headers },
        );
      }
    }

    const cacheKey = classified.cacheKey;
    const l2Url = buildL2CacheUrl(cacheKey);
    const useL2 = shouldUseL2Cache(classified.tier, classified.l2MaxAgeSec);

    // Step A: L1 isolate RAM cache (fresh HIT or STALE-L1 with background SWR).
    const l1 = cache.getL1(cacheKey, requestNowMs);

    if (l1.state === "HIT" && l1.entry) {
      const body = rewriteJsonRpcIds(l1.entry.body, classified.ids, classified.isBatch);
      const headers = buildEdgeHeaders({
        cacheStatus: "HIT-L1",
        colo,
        edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
        originMs: 0,
        originLatencyMs: l1.entry.originLatencyMs,
        originSource: l1.entry.originSource,
        originRpcCalls: "0",
        contentType: l1.entry.contentType,
      });
      return new Response(body, { status: l1.entry.status, headers });
    }

    if (l1.state === "STALE" && l1.entry) {
      const body = rewriteJsonRpcIds(l1.entry.body, classified.ids, classified.isBatch);
      const bgRefresh = cache
        .singleflight(cacheKey, () =>
          fetchAndStoreRpcOrigin(originUrl, classified, cacheKey, l2Url, env, ctx),
        )
        .catch(() => undefined);
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(bgRefresh);
      }

      const headers = buildEdgeHeaders({
        cacheStatus: "STALE-L1",
        colo,
        edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
        originMs: 0,
        originLatencyMs: l1.entry.originLatencyMs,
        originSource: l1.entry.originSource,
        originRpcCalls: "0",
        contentType: l1.entry.contentType,
      });
      return new Response(body, { status: l1.entry.status, headers });
    }

    const expiredEntry: CachedEdgeEntry | undefined =
      l1.state === "EXPIRED" ? l1.entry : undefined;

    // Step B: L2 Cloudflare PoP shared cache (`caches.default`) ONLY for immutable entries (>= 60s).
    // Skipping L2 for `slot-hot` and `account-read` saves 5-8 ms on every L1 miss.
    if (useL2) {
      const l2Res = await cache.getL2(l2Url);
      if (l2Res !== null && l2Res.status === 200) {
        const l2Body = await l2Res.text();
        if (l2Body.length > 0) {
          const promoteNow = now();
          const originLatencyMs = readOptionalHeader(l2Res.headers, "x-blood-latency-ms");
          const originSource = readOptionalHeader(l2Res.headers, "x-blood-source");
          const originRpcCalls = readOptionalHeader(l2Res.headers, "x-blood-rpc-calls");
          const contentType =
            readOptionalHeader(l2Res.headers, "content-type") ?? "application/json";

          const ttl = computePromotedL1Ttl(l2Res.headers, classified, promoteNow);
          if (ttl.staleMs > 0) {
            cache.setL1(cacheKey, {
              body: l2Body,
              status: l2Res.status,
              contentType,
              fetchedAt: ttl.fetchedAt,
              freshUntil: promoteNow + ttl.freshMs,
              staleUntil: promoteNow + ttl.staleMs,
              originLatencyMs,
              originSource,
            });
          }

          const rewritten = rewriteJsonRpcIds(l2Body, classified.ids, classified.isBatch);
          const headers = buildEdgeHeaders({
            cacheStatus: "HIT-L2",
            colo,
            edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
            originMs: 0,
            originLatencyMs,
            originSource,
            originRpcCalls,
            contentType,
          });
          return new Response(rewritten, { status: l2Res.status, headers });
        }
      }
    }

    // Step C: Singleflight origin fetch with stale-on-error resilience.
    try {
      const originResult = await cache.singleflight(cacheKey, () =>
        fetchAndStoreRpcOrigin(originUrl, classified, cacheKey, l2Url, env, ctx),
      );

      if (originResult.status >= 500 && expiredEntry) {
        const staleBody = rewriteJsonRpcIds(
          expiredEntry.body,
          classified.ids,
          classified.isBatch,
        );
        const headers = buildEdgeHeaders({
          cacheStatus: "STALE-ON-ERROR",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs: 0,
          originLatencyMs: expiredEntry.originLatencyMs,
          originSource: expiredEntry.originSource,
          originRpcCalls: "0",
          contentType: expiredEntry.contentType,
        });
        return new Response(staleBody, { status: expiredEntry.status, headers });
      }

      const rewritten = rewriteJsonRpcIds(
        originResult.body,
        classified.ids,
        classified.isBatch,
      );
      const headers = buildEdgeHeaders({
        cacheStatus: "MISS",
        colo,
        edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
        originMs: originResult.originMs,
        originLatencyMs: originResult.originLatencyMs,
        originSource: originResult.originSource,
        originRpcCalls: originResult.originRpcCalls,
        contentType: originResult.contentType,
      });
      return new Response(rewritten, { status: originResult.status, headers });
    } catch {
      if (expiredEntry) {
        const staleBody = rewriteJsonRpcIds(
          expiredEntry.body,
          classified.ids,
          classified.isBatch,
        );
        const headers = buildEdgeHeaders({
          cacheStatus: "STALE-ON-ERROR",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs: 0,
          originLatencyMs: expiredEntry.originLatencyMs,
          originSource: expiredEntry.originSource,
          originRpcCalls: "0",
          contentType: expiredEntry.contentType,
        });
        return new Response(staleBody, { status: expiredEntry.status, headers });
      }

      const elapsed = measureElapsedMs(reqClockStart, reqPerfStart);
      const headers = buildEdgeHeaders({
        cacheStatus: "MISS",
        colo,
        edgeMs: elapsed,
        originMs: elapsed,
        originRpcCalls: "0",
        contentType: "application/json",
      });
      const errorId =
        classified.isBatch || classified.ids === undefined ? null : classified.ids;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: errorId,
          error: { code: -32000, message: "Origin RPC unavailable" },
        }),
        { status: 502, headers },
      );
    }
  }

  async function handlePost(
    request: Request,
    originUrl: string,
    colo: string,
    reqClockStart: number,
    reqPerfStart: number,
    env?: EdgeEnv,
    ctx?: EdgeWaitUntilCtx,
  ): Promise<Response> {
    const pathname = parsePathname(request.url);
    if (pathname === "/v1/trace/replay" || pathname === "/state/v1/trace/replay") {
      const bodyRead = await readBodyWithLimit(request, MAX_RPC_BODY_BYTES);
      if (!bodyRead.ok) {
        const headers = buildEdgeHeaders({
          cacheStatus: "BYPASS",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs: 0,
          originRpcCalls: "0",
          contentType: "application/json",
        });
        return new Response(
          JSON.stringify({ ok: false, error: "Request body exceeds 1 MiB limit" }),
          { status: 413, headers },
        );
      }
      const upstreamUrl = `${resolveStateBaseUrl(originUrl)}/v1/trace/replay`;
      const originPerfStart = monotonicNowMs();
      try {
        const upstream = await fetcher(upstreamUrl, {
          method: "POST",
          headers: buildUpstreamHeaders(env, true),
          body: bodyRead.text,
        });
        const respText = await upstream.text();
        const originMs = Math.max(0, monotonicNowMs() - originPerfStart);
        const headers = buildEdgeHeaders({
          cacheStatus: "BYPASS",
          colo,
          edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
          originMs,
          originLatencyMs: upstream.headers.get("x-blood-latency-ms"),
          originSource: upstream.headers.get("x-blood-source") ?? "blood-state",
          originRpcCalls: upstream.headers.get("x-blood-rpc-calls") ?? "0",
          contentType: upstream.headers.get("content-type") ?? "application/json",
        });
        return new Response(respText, { status: upstream.status, headers });
      } catch {
        const elapsed = measureElapsedMs(reqClockStart, reqPerfStart);
        const headers = buildEdgeHeaders({
          cacheStatus: "BYPASS",
          colo,
          edgeMs: elapsed,
          originMs: elapsed,
          originRpcCalls: "0",
          contentType: "application/json",
        });
        return new Response(
          JSON.stringify({ ok: false, error: "Origin trace service unavailable" }),
          { status: 502, headers },
        );
      }
    }

    if (!ALLOWED_POST_PATHS.has(pathname)) {
      const headers = buildEdgeHeaders({
        cacheStatus: "BYPASS",
        colo,
        edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
        originMs: 0,
        originRpcCalls: "0",
        contentType: "application/json",
      });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Not Found" },
        }),
        { status: 404, headers },
      );
    }

    const bodyRead = await readBodyWithLimit(request, MAX_RPC_BODY_BYTES);
    if (!bodyRead.ok) {
      const headers = buildEdgeHeaders({
        cacheStatus: "BYPASS",
        colo,
        edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
        originMs: 0,
        originRpcCalls: "0",
        contentType: "application/json",
      });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Request body exceeds 1 MiB limit" },
        }),
        { status: 413, headers },
      );
    }

    return executeRpcPayload(
      bodyRead.text,
      request.headers,
      originUrl,
      colo,
      reqClockStart,
      reqPerfStart,
      env,
      ctx,
    );
  }

  return {
    async fetch(
      request: Request,
      env?: EdgeEnv,
      ctx?: EdgeWaitUntilCtx,
    ): Promise<Response> {
      const reqClockStart = now();
      const reqPerfStart = monotonicNowMs();
      const colo = extractEdgeColo(request);
      const method = request.method.toUpperCase();

      // 1. Instant zero-origin CORS preflight at the Cloudflare PoP.
      if (method === "OPTIONS") {
        return handlePreflight(colo);
      }

      // 2. Direct WebSocket upgrade passthrough (preserves headers & WS upgrade).
      if (isWebSocketUpgrade(request)) {
        const originWsUrl = resolveOriginWsUrl(env);
        return fetcher(originWsUrl, request);
      }

      const originUrl = resolveOriginUrl(env);

      // 3. GET capability / health proxy with short 3s L1 cache on `/`.
      if (method === "GET") {
        return handleGet(
          request,
          originUrl,
          colo,
          reqClockStart,
          reqPerfStart,
          env,
          ctx,
        );
      }

      // 4. JSON-RPC 2.0 POST pipeline.
      if (method === "POST") {
        return handlePost(
          request,
          originUrl,
          colo,
          reqClockStart,
          reqPerfStart,
          env,
          ctx,
        );
      }

      // 5. Reject unsupported HTTP methods with 405 + CORS headers.
      const headers = buildEdgeHeaders({
        cacheStatus: "BYPASS",
        colo,
        edgeMs: measureElapsedMs(reqClockStart, reqPerfStart),
        originMs: 0,
        originRpcCalls: "0",
        contentType: "application/json",
      });
      headers.set("Allow", "GET, POST, OPTIONS");
      return new Response(JSON.stringify({ ok: false, error: "Method Not Allowed" }), {
        status: 405,
        headers,
      });
    },
  };
}

export default createEdgeHandler();
