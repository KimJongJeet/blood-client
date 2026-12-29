// Wildcard CORS configuration and zero-origin OPTIONS preflight handler
// for the Blood RPC Cloudflare Workers Global Anycast Edge.

export const CORS_ALLOW_ORIGIN = "*";
export const CORS_ALLOW_METHODS = "GET, POST, OPTIONS";
export const CORS_ALLOW_HEADERS =
  "Content-Type, Authorization, solana-client, x-blood-bypass-cache, x-blood-after-write";
export const CORS_EXPOSE_HEADERS =
  "x-blood-source, x-blood-latency-ms, x-blood-rpc-calls, x-blood-edge-cache, x-blood-edge-colo, x-blood-origin-ms, x-blood-edge-ms, x-blood-write-ts";
export const CORS_MAX_AGE = "86400";

export const CORS_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Access-Control-Allow-Origin": CORS_ALLOW_ORIGIN,
  "Access-Control-Allow-Methods": CORS_ALLOW_METHODS,
  "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
  "Access-Control-Expose-Headers": CORS_EXPOSE_HEADERS,
  "Access-Control-Max-Age": CORS_MAX_AGE,
});

/**
 * Applies wildcard JSON-RPC CORS headers to an existing Headers instance.
 */
export function applyCorsHeaders(headers: Headers): void {
  headers.set("Access-Control-Allow-Origin", CORS_ALLOW_ORIGIN);
  headers.set("Access-Control-Allow-Methods", CORS_ALLOW_METHODS);
  headers.set("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
  headers.set("Access-Control-Expose-Headers", CORS_EXPOSE_HEADERS);
  headers.set("Access-Control-Max-Age", CORS_MAX_AGE);
}

/**
 * Returns an instant 204 No Content response for CORS preflight requests
 * directly at the Cloudflare PoP without contacting origin.
 */
export function handlePreflight(colo: string): Response {
  const safeColo = colo && colo.trim().length > 0 ? colo.trim() : "LOCAL";
  const headers = new Headers();
  applyCorsHeaders(headers);
  headers.set("x-blood-edge-cache", "PREFLIGHT");
  headers.set("x-blood-edge-colo", safeColo);
  headers.set("x-blood-origin-ms", "0.00");
  headers.set("x-blood-edge-ms", "0.00");
  headers.set("x-blood-rpc-calls", "0");
  return new Response(null, { status: 204, headers });
}
