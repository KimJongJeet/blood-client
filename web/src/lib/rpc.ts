import "server-only";

// The site's own Blood RPC door to our node (`BLOOD_RPC_URL` -> `https://rpc.bloodclient.app`).
// Strictly zero outside RPC providers, never falling back to Helius or third-party endpoints.

const DEFAULT_BLOOD_RPC_URL = "https://rpc.bloodclient.app";
const DOOR = (
  process.env.BLOOD_RPC_URL ??
  process.env.NEXT_PUBLIC_RPC_URL ??
  DEFAULT_BLOOD_RPC_URL
)
  .trim()
  .replace(/\/+$/, "");

const PRIMARY_AUTH_COOLDOWN_MS = 60_000;
const PRIMARY_RATE_LIMIT_COOLDOWN_MS = 10_000;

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

export function markPrimaryRpcBlocked(cooldownMs = PRIMARY_AUTH_COOLDOWN_MS): void {
  primaryBlockedUntil = Math.max(primaryBlockedUntil, Date.now() + cooldownMs);
}

function isAuthStatus(status: number): boolean {
  return status === 401 || status === 402 || status === 403;
}

function isAuthRpcError(code: unknown, message: string): boolean {
  if (code === -32401 || code === -32403) return true;
  return /forbidden|unauthorized|disabled/i.test(message);
}

function isRateLimitRpcError(code: unknown, message: string): boolean {
  if (code === -32429 || code === -32005 || code === 429) return true;
  return /rate.?limit|too many requests/i.test(message);
}

async function callBloodEndpoint<T>(
  endpoint: string,
  method: string,
  params: unknown[],
): Promise<{ ok: true; value: T } | { ok: false; error: Error }> {
  try {
    const answer = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });

    if (!answer.ok) {
      if (isAuthStatus(answer.status)) {
        markPrimaryRpcBlocked(PRIMARY_AUTH_COOLDOWN_MS);
      } else if (answer.status === 429) {
        markPrimaryRpcBlocked(PRIMARY_RATE_LIMIT_COOLDOWN_MS);
      }
      return {
        ok: false,
        error: new RpcError(`Blood RPC HTTP ${answer.status}`),
      };
    }

    const payload = (await answer.json()) as {
      result?: T;
      error?: { code?: unknown; message?: string; data?: unknown };
    };
    if (payload.error) {
      const msg = payload.error.message || "Blood RPC error";
      if (isAuthRpcError(payload.error.code, msg)) {
        markPrimaryRpcBlocked(PRIMARY_AUTH_COOLDOWN_MS);
      } else if (isRateLimitRpcError(payload.error.code, msg)) {
        markPrimaryRpcBlocked(PRIMARY_RATE_LIMIT_COOLDOWN_MS);
      }
      return {
        ok: false,
        error: new RpcError(msg, payload.error.data),
      };
    }

    return { ok: true, value: payload.result as T };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err : new RpcError("Blood RPC request failed"),
    };
  }
}

export async function rpc<T>(method: string, ...params: unknown[]): Promise<T> {
  if (!DOOR) {
    throw new RpcError("Blood RPC endpoint is not configured.");
  }
  const res = await callBloodEndpoint<T>(DOOR, method, params);
  if (res.ok) return res.value;
  throw res.error;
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
