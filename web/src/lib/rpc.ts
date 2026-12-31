import "server-only";
import { rpcDoors } from "./door";
import { twice } from "./patience";

// The site's way to our own RPC: at the node's address (`STATE_URL`, `NODE_URL`), not through the CDN in front of
// https://rpc.bloodclient.app. No RPC of anybody else is ever asked, not as a fallback either.

const DEFAULT_BLOOD_RPC_URL = "https://rpc.bloodclient.app";
const HOME = (process.env.STATE_URL?.trim() || process.env.NODE_URL?.trim() || "").replace(/\/+$/, "");
const DOORS = rpcDoors(HOME, process.env.BLOOD_RPC_URL ?? process.env.NEXT_PUBLIC_RPC_URL, DEFAULT_BLOOD_RPC_URL);
const SEND_KEY = (process.env.SEND_KEY ?? "").trim();
/** Our own server lets this site ask as often as it has to. Nobody else is told the key. */
const headersFor = (door: string) => ({ "content-type": "application/json", ...(SEND_KEY && HOME && door === `${HOME}/state/rpc` ? { "x-send-key": SEND_KEY } : {}) });

const [RPC_TIMEOUT_MS, RPC_SLOW_MS] = [8_000, 30_000];
/** Without an answer after this long, a question goes out once more. */
const RPC_LATE_MS = 1_200;
/** These do something, so nobody may ask for them twice. */
const DEEDS = ["sendTransaction", "requestAirdrop"];
const PRIMARY_AUTH_COOLDOWN_MS = 60_000;
const PRIMARY_RATE_LIMIT_COOLDOWN_MS = 10_000;

let primaryBlockedUntil = 0;

export class RpcError extends Error {
  readonly data: unknown;
  /** The number of the refusal, if our RPC has answered with one. Null says that nobody has answered. */
  readonly code: number | null;
  constructor(message: string, data?: unknown, code: number | null = null) {
    super(message);
    this.data = data;
    this.code = code;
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
  timeoutMs: number,
): Promise<{ ok: true; value: T } | { ok: false; error: Error; unheard?: boolean; refused?: boolean }> {
  try {
    const answer = await fetch(endpoint, {
      method: "POST",
      headers: headersFor(endpoint),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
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
        unheard: true,
        refused: answer.status < 500,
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
        error: new RpcError(msg, payload.error.data, typeof payload.error.code === "number" ? payload.error.code : null),
      };
    }

    return { ok: true, value: payload.result as T };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err : new RpcError("Blood RPC request failed"),
      unheard: true,
    };
  }
}

/** Asks our RPC. Only where nobody has heard the question, the next address is tried: an answer that says no is an answer. */
export const rpc = <T>(method: string, ...params: unknown[]) => ask<T>(method, params, RPC_TIMEOUT_MS, !DEEDS.includes(method));

/** For what takes our RPC long, because it goes through all accounts of a program. It gets the time, and nobody makes it do that twice. */
export const rpcSlowly = <T>(method: string, ...params: unknown[]) => ask<T>(method, params, RPC_SLOW_MS, false);

/** Asks our RPC the same about many things in one go. What it had no answer for is null. */
export async function rpcEach<T>(method: string, each: readonly unknown[][]): Promise<(T | null)[]> {
  if (!each.length) return [];
  const body = JSON.stringify(each.map((params, id) => ({ jsonrpc: "2.0", id, method, params })));
  const answer = await fetch(DOORS[0], { method: "POST", headers: headersFor(DOORS[0]), body, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(RPC_TIMEOUT_MS) });
  if (!answer.ok) throw new RpcError(`Blood RPC HTTP ${answer.status}`);
  const told = new Map(((await answer.json()) as { id: number; result?: T }[]).map(({ id, result }) => [id, result ?? null]));
  return each.map((_, id) => told.get(id) ?? null);
}

async function ask<T>(method: string, params: unknown[], timeLimitMs: number, again: boolean): Promise<T> {
  let error: Error = new RpcError("Blood RPC endpoint is not configured.");
  const until = Date.now() + timeLimitMs;
  for (const door of DOORS) {
    const call = async (timeoutMs: number) => {
      const res = await callBloodEndpoint<T>(door, method, params, timeoutMs);
      if (!res.ok) error = res.error;
      return res.ok || !res.unheard || res.refused ? res : undefined;
    };
    const res = await (again ? twice(call, until - Date.now(), RPC_LATE_MS) : call(until - Date.now()));
    if (res?.ok) return res.value;
    if (res && !res.unheard) throw res.error;
    if (Date.now() >= until) break;
  }
  throw error;
}

/** An account as the chain gives it in base64. */
export interface Account {
  data: [bytes: string, encoding: string];
  owner: string;
}

export const bytesOf = (account: Account) => Buffer.from(account.data[0], "base64");

/** An answer for everybody: the CDN keeps it for `seconds`, and hands it out ten times as long while it asks again. */
export const shared = (body: unknown, seconds: number) =>
  Response.json(body, { headers: { "cache-control": `public, max-age=0, s-maxage=${seconds}, stale-while-revalidate=${seconds * 10}, stale-if-error=60` } });

export const fresh = (body: unknown) => Response.json(body, { headers: { "cache-control": "no-store" } });

export const refuse = (error: string, status: number) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

export const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
