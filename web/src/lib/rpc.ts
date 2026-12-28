import "server-only";

// The site's own door to the chain. Browsers never see it, because its address holds a key.

const KEY = process.env.HELIUS_API_KEY;
const DOOR = process.env.RPC_URL ?? (KEY ? `https://mainnet.helius-rpc.com/?api-key=${KEY}` : null);
const IS_LOCAL_DOOR = Boolean(DOOR && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(DOOR));
const PUBLIC_FALLBACKS = [
  "https://solana-rpc.publicnode.com",
  "https://api.mainnet-beta.solana.com",
] as const;
const HELIUS_ONLY_METHODS = new Set(["getTransactionsForAddress", "getProgramAccountsV2", "getAsset", "getAssetsByOwner"]);
const PRIMARY_COOLDOWN_MS = 60_000;

let primaryBlockedUntil = 0;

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

export function markPrimaryRpcBlocked(): void {
  primaryBlockedUntil = Date.now() + PRIMARY_COOLDOWN_MS;
}

function isFailoverStatus(status: number): boolean {
  return status === 401 || status === 402 || status === 403 || status === 429 || status >= 500;
}

function isPrimaryCooldownStatus(status: number): boolean {
  return status === 401 || status === 402 || status === 403 || status === 429;
}

function isFailoverRpcError(code: unknown, message: string): boolean {
  if (code === -32401 || code === -32403 || code === -32429 || code === -32005 || code === 429) {
    return true;
  }
  return /api.?key|credit|rate.?limit|too many requests|forbidden|unauthorized|disabled/i.test(message);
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
      if (isPrimary && isPrimaryCooldownStatus(answer.status)) markPrimaryRpcBlocked();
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
      const retryable = isFailoverRpcError(payload.error.code, msg);
      if (isPrimary && retryable) markPrimaryRpcBlocked();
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
  if (!DOOR) throw new RpcError("There is no door to the chain.");

  const canFailover = !IS_LOCAL_DOOR && !HELIUS_ONLY_METHODS.has(method);
  const endpoints: { url: string; primary: boolean }[] = [];

  if (!canFailover || !isPrimaryRpcBlocked()) {
    endpoints.push({ url: DOOR, primary: true });
  }
  if (canFailover) {
    for (const fallback of PUBLIC_FALLBACKS) {
      if (fallback !== DOOR) endpoints.push({ url: fallback, primary: false });
    }
  }

  let lastError: Error = new RpcError("RPC request failed");
  for (const target of endpoints) {
    const res = await callEndpoint<T>(target.url, method, params, target.primary);
    if (res.ok) return res.value;
    lastError = res.error;
    if (!res.retryable) throw res.error;
  }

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
