// Edge diagnostic response header builders and post-write consistency helpers
// for the Blood RPC Cloudflare Workers Global Anycast Edge.

import { applyCorsHeaders } from "./cors.ts";

export type EdgeCacheStatus =
  | "HIT-L1"
  | "STALE-L1"
  | "HIT-L2"
  | "MISS"
  | "BYPASS"
  | "STALE-ON-ERROR"
  | "PREFLIGHT";

export interface EdgeHeaderOptions {
  cacheStatus: EdgeCacheStatus;
  colo: string;
  edgeMs: number;
  originMs: number;
  originLatencyMs?: string | null;
  originSource?: string | null;
  originRpcCalls?: string | null;
  contentType?: string | null;
  cacheControl?: string | null;
}

export const POST_WRITE_COOKIE_NAME = "blood_w";
export const POST_WRITE_MAX_AGE_SEC = 3;

const CACHE_HIT_STATUSES: ReadonlySet<EdgeCacheStatus> = new Set([
  "HIT-L1",
  "STALE-L1",
  "HIT-L2",
  "STALE-ON-ERROR",
]);

/**
 * Extracts the Cloudflare PoP 3-letter IATA colo code from `request.cf.colo`,
 * falling back to `"LOCAL"` in local tests and non-Cloudflare runtimes.
 */
export function extractEdgeColo(request: Request): string {
  const cf = (request as { cf?: { colo?: unknown } }).cf;
  if (cf && typeof cf.colo === "string") {
    const trimmed = cf.colo.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return "LOCAL";
}

/**
 * Formats a millisecond timing value to 2 decimal places, clamping invalid or
 * negative values to `"0.00"`.
 */
export function formatTimingMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "0.00";
  }
  return ms.toFixed(2);
}

/**
 * Reads a trimmed, non-empty string header value, returning `null` when absent.
 */
export function readOptionalHeader(headers: Headers, name: string): string | null {
  const raw = headers.get(name);
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Applies Blood Edge diagnostic headers, browser `Cache-Control: no-store`,
 * and wildcard CORS headers onto an existing `Headers` instance.
 */
export function applyEdgeHeaders(headers: Headers, options: EdgeHeaderOptions): void {
  const safeColo = options.colo && options.colo.trim().length > 0 ? options.colo.trim() : "LOCAL";
  const isCacheHit = CACHE_HIT_STATUSES.has(options.cacheStatus);
  const originMsValue = isCacheHit ? 0 : options.originMs;

  if (options.contentType && options.contentType.trim().length > 0) {
    headers.set("Content-Type", options.contentType.trim());
  }

  headers.set("x-blood-edge-cache", options.cacheStatus);
  headers.set("x-blood-edge-colo", safeColo);
  headers.set("x-blood-edge-ms", formatTimingMs(options.edgeMs));
  headers.set("x-blood-origin-ms", formatTimingMs(originMsValue));

  const trimmedLatency = options.originLatencyMs?.trim() ?? "";
  if (trimmedLatency.length > 0) {
    headers.set("x-blood-latency-ms", trimmedLatency);
  } else if (isCacheHit) {
    headers.set("x-blood-latency-ms", "0.01");
  }

  const trimmedSource = options.originSource?.trim() ?? "";
  if (trimmedSource.length > 0) {
    headers.set("x-blood-source", trimmedSource);
  }

  const trimmedRpcCalls = options.originRpcCalls?.trim() ?? "";
  headers.set("x-blood-rpc-calls", trimmedRpcCalls.length > 0 ? trimmedRpcCalls : "0");

  headers.set("Cache-Control", options.cacheControl ?? "no-store");
  applyCorsHeaders(headers);
}

/**
 * Builds a clean `Headers` object containing Blood Edge diagnostic headers,
 * `Cache-Control: no-store`, and wildcard CORS headers.
 */
export function buildEdgeHeaders(options: EdgeHeaderOptions): Headers {
  const headers = new Headers();
  applyEdgeHeaders(headers, options);
  return headers;
}

/**
 * Attaches read-your-own-writes consistency headers after a successful write
 * (`sendTransaction`, `sendBundle`, `sendJitoTransaction`) without a JSON-RPC
 * error so subsequent reads from the same client bypass edge caches for 3s.
 */
export function applyPostWriteHeaders(headers: Headers, nowMs: number): void {
  const safeTs = Number.isFinite(nowMs) && nowMs > 0 ? Math.floor(nowMs) : Date.now();
  const ts = String(safeTs);
  headers.set("x-blood-write-ts", ts);
  headers.append(
    "Set-Cookie",
    `${POST_WRITE_COOKIE_NAME}=${ts}; Max-Age=${POST_WRITE_MAX_AGE_SEC}; Path=/; SameSite=None; Secure`,
  );
}
