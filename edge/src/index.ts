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
  inspectRpcResponse,
  rewriteJsonRpcIds,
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
  originMs: number;
  cacheable: boolean;
}

export const DEFAULT_ORIGIN_URL = "https://node.bloodclient.app/state/rpc";
export const DEFAULT_ORIGIN_WS_URL = "https://node.bloodclient.app/state/ws";
export const MAX_RPC_BODY_BYTES = 1024 * 1024;

const GET_ROOT_FRESH_MS = 3_000;
const GET_ROOT_STALE_MS = 10_000;
const L2_CACHE_ORIGIN = "https://edge-cache.bloodclient.app";
const L2_FETCHED_AT_HEADER = "x-blood-edge-fetched-at";

const ALLOWED_POST_PATHS: ReadonlySet<string> = new Set([
  "/",
  "/rpc",
  "/rpc/",
  "/state/rpc",
  "/state/rpc/",
]);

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

function buildL2CacheUrl(cacheKey: string): string {
  return `${L2_CACHE_ORIGIN}/rpc/${encodeURIComponent(cacheKey)}`;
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

function buildUpstreamHeaders(env?: EdgeEnv, isJsonPost = false): Headers {
  const headers = new Headers();
  if (isJsonPost) {
    headers.set("Content-Type", "application/json");
  }
  headers.set("Accept-Encoding", "zstd, gzip");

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
  classified: ClassifiedRpc,
  nowMs: number,
): { fetchedAt: number; freshMs: number; staleMs: number } {
  const fetchedAtRaw = readOptionalHeader(l2Headers, L2_FETCHED_AT_HEADER);
  if (fetchedAtRaw !== null) {
    const fetchedAt = Number(fetchedAtRaw);
    if (Number.isFinite(fetchedAt) && fetchedAt > 0) {
      const ageMs = Math.max(0, nowMs - fetchedAt);
      const l2RemainingMs = Math.max(0, classified.l2MaxAgeSec * 1_000 - ageMs);
      const freshMs = Math.max(0, Math.min(classified.swrMs - ageMs, l2RemainingMs));
      const staleMs = Math.max(freshMs, classified.staleMs - ageMs);
      return { fetchedAt, freshMs, staleMs };
    }
  }

  const maxAgeSec = parseMaxAgeSeconds(l2Headers.get("cache-control")) ?? classified.l2MaxAgeSec;
  const ageHeader = readOptionalHeader(l2Headers, "age");
  const ageSec = ageHeader !== null && Number.isFinite(Number(ageHeader)) ? Math.max(0, Number(ageHeader)) : 0;
  const l2RemainingMs = Math.max(0, (maxAgeSec - ageSec) * 1_000);
  const freshMs = Math.min(classified.swrMs, l2RemainingMs);
  const staleMs = Math.max(freshMs, Math.min(classified.staleMs, l2RemainingMs));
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

    return {
      body: bodyText,
      status: originRes.status,
      contentType,
      originLatencyMs,
      originSource,
      originRpcCalls,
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
      originMs,
      cacheable,
    };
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
    const pathname = parsePathname(request.url);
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

    const rawBody = bodyRead.text;
    const requestNowMs = now();
    const classified = classifyRpcRequest(rawBody, request.headers, requestNowMs);

    // Non-cacheable path (writes, simulations, bypass headers/cookies, malformed payloads).
    if (classified.tier === "bypass" || classified.cacheKey === null) {
      const originClockStart = now();
      const originPerfStart = monotonicNowMs();

      try {
        const originRes = await fetcher(originUrl, {
          method: "POST",
          headers: buildUpstreamHeaders(env, true),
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

    // Step B: L2 Cloudflare PoP shared cache (`caches.default`).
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
