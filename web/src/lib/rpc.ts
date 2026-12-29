import "server-only";

// The site's own door to the chain. Browsers never see it, because its address holds a key.

const KEY = process.env.HELIUS_API_KEY;
const DOOR = process.env.RPC_URL ?? (KEY ? `https://mainnet.helius-rpc.com/?api-key=${KEY}` : null);
const IS_LOCAL_DOOR = Boolean(DOOR && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(DOOR));
const PUBLIC_FALLBACKS = [
  "https://solana-rpc.publicnode.com",
  "https://api.mainnet-beta.solana.com",
] as const;
const HISTORY_FALLBACKS = [
  "https://api.mainnet-beta.solana.com",
  "https://solana-rpc.publicnode.com",
] as const;
const HISTORY_METHODS = new Set(["getSignaturesForAddress", "getTransaction", "getBlock"]);
const HELIUS_ONLY_METHODS = new Set(["getTransactionsForAddress", "getProgramAccountsV2", "getAsset", "getAssetsByOwner"]);
const PRIMARY_AUTH_COOLDOWN_MS = 30 * 60_000;
const PRIMARY_RATE_LIMIT_COOLDOWN_MS = 60_000;
const FALLBACK_RATE_LIMIT_COOLDOWN_MS = 30_000;

let primaryBlockedUntil = 0;
const fallbackBlockedUntil = new Map<string, number>();

export class RpcError extends Error {
  readonly data: unknown;
  constructor(message: string, data?: unknown) {
    super(message);
    this.data = data;
  }
}

export function isPrimaryRpcBlocked(): boolean {
  return Date.now() < primaryBlockedUntil;
}

export function markPrimaryRpcBlocked(cooldownMs = PRIMARY_AUTH_COOLDOWN_MS): void {
  primaryBlockedUntil = Math.max(primaryBlockedUntil, Date.now() + cooldownMs);
}

function isFallbackBlocked(endpoint: string): boolean {
  const until = fallbackBlockedUntil.get(endpoint);
  if (until === undefined) return false;
  if (Date.now() < until) return true;
  fallbackBlockedUntil.delete(endpoint);
  return false;
}

function markFallbackBlocked(endpoint: string, cooldownMs = FALLBACK_RATE_LIMIT_COOLDOWN_MS): void {
  const existing = fallbackBlockedUntil.get(endpoint) ?? 0;
  fallbackBlockedUntil.set(endpoint, Math.max(existing, Date.now() + cooldownMs));
}

function isFailoverStatus(status: number): boolean {
  return status === 401 || status === 402 || status === 403 || status === 429 || status >= 500;
}

function isAuthStatus(status: number): boolean {
  return status === 401 || status === 402 || status === 403;
}

function isAuthRpcError(code: unknown, message: string): boolean {
  if (code === -32401 || code === -32403) return true;
  return /api.?key|credit|forbidden|unauthorized|disabled/i.test(message);
}

function isRateLimitRpcError(code: unknown, message: string): boolean {
  if (code === -32429 || code === -32005 || code === 429) return true;
  return /rate.?limit|too many requests/i.test(message);
}

function isEmptyHistoryResult(value: unknown): boolean {
  return value === null || (Array.isArray(value) && value.length === 0);
}

async function callEndpoint<T>(
  endpoint: string,
  method: string,
  params: unknown[],
  isPrimary: boolean,
): Promise<{ ok: true; value: T } | { ok: false; retryable: boolean; error: Error }> {
  try {
    const answer = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });

    if (!answer.ok) {
      if (isPrimary && isAuthStatus(answer.status)) {
        markPrimaryRpcBlocked(PRIMARY_AUTH_COOLDOWN_MS);
      } else if (answer.status === 429) {
        if (isPrimary) markPrimaryRpcBlocked(PRIMARY_RATE_LIMIT_COOLDOWN_MS);
        else markFallbackBlocked(endpoint, FALLBACK_RATE_LIMIT_COOLDOWN_MS);
      }
      return {
        ok: false,
        retryable: isFailoverStatus(answer.status),
        error: new RpcError(`RPC HTTP ${answer.status}`),
      };
    }

    const payload = (await answer.json()) as {
      result?: T;
      error?: { code?: unknown; message?: string; data?: unknown };
    };
    if (payload.error) {
      const msg = payload.error.message || "RPC error";
      const authErr = isAuthRpcError(payload.error.code, msg);
      const rateErr = isRateLimitRpcError(payload.error.code, msg);
      const retryable = authErr || rateErr;
      if (isPrimary) {
        if (authErr) markPrimaryRpcBlocked(PRIMARY_AUTH_COOLDOWN_MS);
        else if (rateErr) markPrimaryRpcBlocked(PRIMARY_RATE_LIMIT_COOLDOWN_MS);
      } else if (rateErr) {
        markFallbackBlocked(endpoint, FALLBACK_RATE_LIMIT_COOLDOWN_MS);
      }
      return {
        ok: false,
        retryable,
        error: new RpcError(msg, payload.error.data),
      };
    }

    return { ok: true, value: payload.result as T };
  } catch (err) {
    return {
      ok: false,
      retryable: true,
      error: err instanceof Error ? err : new RpcError("RPC request failed"),
    };
  }
}

export async function rpc<T>(method: string, ...params: unknown[]): Promise<T> {
  const heliusOnly = HELIUS_ONLY_METHODS.has(method);
  if (!DOOR && heliusOnly) throw new RpcError("There is no door to the chain.");

  const canFailover = !IS_LOCAL_DOOR && !heliusOnly;
  const isHistory = HISTORY_METHODS.has(method);
  const endpoints: { url: string; primary: boolean }[] = [];

  if (DOOR && (!canFailover || !isPrimaryRpcBlocked())) {
    endpoints.push({ url: DOOR, primary: true });
  }
  if (canFailover) {
    const orderedFallbacks = isHistory ? HISTORY_FALLBACKS : PUBLIC_FALLBACKS;
    for (const fallback of orderedFallbacks) {
      if (fallback !== DOOR && !isFallbackBlocked(fallback)) {
        endpoints.push({ url: fallback, primary: false });
      }
    }
  }

  if (endpoints.length === 0) {
    throw new RpcError("All RPC endpoints are temporarily rate-limited.");
  }

  let lastError: Error = new RpcError("RPC request failed");
  let emptyHistoryFallback: { value: T } | null = null;

  for (let i = 0; i < endpoints.length; i++) {
    const target = endpoints[i];
    const res = await callEndpoint<T>(target.url, method, params, target.primary);
    if (res.ok) {
      if (
        isHistory &&
        !target.primary &&
        isEmptyHistoryResult(res.value) &&
        i + 1 < endpoints.length
      ) {
        if (emptyHistoryFallback === null) emptyHistoryFallback = { value: res.value };
        continue;
      }
      return res.value;
    }
    lastError = res.error;
    if (!res.retryable) throw res.error;
  }

  if (emptyHistoryFallback !== null) return emptyHistoryFallback.value;
  throw lastError;
}

/** An account as the chain gives it in base64. */
export interface Account {
  data: [bytes: string, encoding: string];
  owner: string;
}

export const bytesOf = (account: Account) => Buffer.from(account.data[0], "base64");

/** An answer for everybody: the CDN keeps it for `seconds`, and hands it out ten times as long while it asks again. */
export const shared = (body: unknown, seconds: number) =>
  Response.json(body, { headers: { "cache-control": `public, max-age=0, s-maxage=${seconds}, stale-while-revalidate=${seconds * 10}` } });

export const fresh = (body: unknown) => Response.json(body, { headers: { "cache-control": "no-store" } });

export const refuse = (error: string, status: number) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

export const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
