// Native Jito Block Engine JSON-RPC client with optional Amsterdam relay-first routing,
// multi-region round-robin load spreading, 429/5xx/network cooldown failover, x-jito-auth
// support, and sanitized error reporting.
// Kept free of `server-only` so Node unit tests import it directly under `node --test`.

/** Official Solana mainnet Jito Block Engine tip accounts (verified live via getTipAccounts). */
export const JITO_TIP_ACCOUNTS: readonly string[] = Object.freeze([
  "96gYZGLnJYVFmbjzopPSU6QiEV5fGqZNyN9nmNhvrZU5",
  "HFqU5x63VTqvQss8hp11i4wVV8bD44PvwucfZ2bU7gRe",
  "Cw8CFyM9FkoMi7K7Crf6HNQqf4uEMzpKw6QNghXLvLkY",
  "ADaUMid9yfUytqMBgopwjb2DTLSokTSzL1zt6iGPaS49",
  "DfXygSm4jCyNCybVYYK6DwvWqjKee8pbDmJGcLWNDXjh",
  "ADuUkR4vqLUMWXxW9gh6D6L8pMSawimctcNZ5pGwDcEt",
  "DttWaMuVvTiduZRnguLF7jNxTgiMBZ1hyAumKUiL2KRL",
  "3AVi9Tg9Uo68tJfuvoKvqKNWKkC5wPdSSdeBnizKZ6jT",
]);

/** Official Jito mainnet Block Engine regions ordered for lowest RTT from fra1/EU. */
export const JITO_BLOCK_ENGINE_REGIONS: readonly string[] = Object.freeze([
  "https://frankfurt.mainnet.block-engine.jito.wtf",
  "https://amsterdam.mainnet.block-engine.jito.wtf",
  "https://mainnet.block-engine.jito.wtf",
  "https://ny.mainnet.block-engine.jito.wtf",
  "https://tokyo.mainnet.block-engine.jito.wtf",
]);

export type JitoEncoding = "base58" | "base64";

export type JitoRelayFn = (
  path: string,
  body: string,
  timeoutMs?: number,
) => Promise<unknown>;

export interface JitoCallOptions {
  uuid?: string;
  regions?: readonly string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  relay?: JitoRelayFn;
}

export type JitoSendBundleResult =
  | { ok: true; bundleId: string; region: string }
  | { ok: false; code: number; message: string };

export type JitoSendTxResult =
  | { ok: true; signature: string; bundleId?: string; region: string }
  | { ok: false; code: number; message: string };

export type JitoRpcResult<T = unknown> =
  | { ok: true; result: T; region: string }
  | { ok: false; code: number; message: string };

const JITO_BUNDLE_ID_RE = /^[0-9a-fA-F]{64}$/;
const DEFAULT_TIMEOUT_MS = 4_000;
const RATE_LIMIT_COOLDOWN_MS = 15_000;
const ERROR_COOLDOWN_MS = 10_000;
const MAX_BUNDLE_ITEMS = 5;

const JITO_ERR_RATE_LIMITED = -32097;
const JITO_ERR_SERVER = -32000;
/** What Jito says no to for good: whatever was sent with it, it has not taken. */
export const JITO_ERR_INVALID_PARAMS = -32602;

interface RegionCooldownState {
  until: number;
  reason: "rate-limit" | "error";
}

const regionCooldowns = new Map<string, RegionCooldownState>();
let roundRobinCursor = 0;

/** Returns a fresh mutable copy of the 8 official mainnet Jito tip accounts. */
export function getJitoTipAccounts(): string[] {
  return [...JITO_TIP_ACCOUNTS];
}

/** Validates a Jito bundle ID (32-byte SHA-256 hex string, 64 hex characters). */
export function isValidJitoBundleId(id: unknown): id is string {
  return typeof id === "string" && JITO_BUNDLE_ID_RE.test(id);
}

/** Clears all per-region cooldown timers and resets round-robin state for deterministic tests. */
export function resetJitoCooldownsForTest(): void {
  regionCooldowns.clear();
  roundRobinCursor = 0;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sanitizeJitoErrorMessage(
  message: unknown,
  fallback: string,
  secretUuid?: string,
): string {
  if (typeof message !== "string") return fallback;
  if (/<(?:!doctype|html|head|body)\b/i.test(message)) return fallback;
  let cleaned = message;
  if (secretUuid) {
    cleaned = cleaned.replace(new RegExp(escapeRegExp(secretUuid), "gi"), "[redacted]");
  }
  cleaned = cleaned
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted-url]")
    .replace(
      /(api[-_]?key|send[-_]?key|x-jito-auth|authorization|bearer|uuid|token|secret)\s*[:=]\s*[^\s&"'<>,;]+/gi,
      "$1=[redacted]",
    )
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[redacted]")
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.block-engine\.jito\.wtf\b/gi, "[redacted-host]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "[redacted-host]")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
  return cleaned || fallback;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJitoRateLimitError(code: number | null, message: string): boolean {
  if (code === JITO_ERR_RATE_LIMITED || code === -32429 || code === -32005 || code === 429) {
    return true;
  }
  return /rate[\s_-]*limit|too many requests|congested|back[\s_-]*off|throttl/i.test(message);
}

function normalizeRegions(regions?: readonly string[]): string[] {
  const source = regions ?? JITO_BLOCK_ENGINE_REGIONS;
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of source) {
    if (typeof raw !== "string") continue;
    const clean = raw.trim().replace(/\/+$/, "");
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    normalized.push(clean);
  }
  return normalized;
}

function markRegionCooldown(
  region: string,
  durationMs: number,
  reason: "rate-limit" | "error",
): void {
  const until = Date.now() + durationMs;
  const existing = regionCooldowns.get(region);
  if (!existing || until > existing.until) {
    regionCooldowns.set(region, { until, reason });
  }
}

function parseJsonSafe(raw: string): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractRpcError(
  payload: unknown,
): { code: number | null; message: string } | null {
  if (!isPlainObject(payload) || !isPlainObject(payload.error)) return null;
  const rawCode = payload.error.code;
  const code =
    typeof rawCode === "number" && Number.isFinite(rawCode) ? Math.trunc(rawCode) : null;
  const message = typeof payload.error.message === "string" ? payload.error.message : "";
  return { code, message };
}

function resolveTimeoutMs(timeoutMs?: number): number {
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.floor(timeoutMs);
  }
  return DEFAULT_TIMEOUT_MS;
}

async function callJitoJsonRpc<T = unknown>(
  path: string,
  method: string,
  params: unknown[],
  opts?: JitoCallOptions,
): Promise<JitoRpcResult<T>> {
  const regions = normalizeRegions(opts?.regions);
  if (regions.length === 0) {
    return {
      ok: false,
      code: JITO_ERR_SERVER,
      message: "No Jito Block Engine regions configured",
    };
  }

  const startIndex = roundRobinCursor % regions.length;
  roundRobinCursor = (roundRobinCursor + 1) % Number.MAX_SAFE_INTEGER;

  const now = Date.now();
  const candidates: string[] = [];
  let sawRateLimitCooldown = false;

  for (let offset = 0; offset < regions.length; offset++) {
    const region = regions[(startIndex + offset) % regions.length];
    const cooldown = regionCooldowns.get(region);
    if (cooldown && cooldown.until > now) {
      if (cooldown.reason === "rate-limit") sawRateLimitCooldown = true;
      continue;
    }
    if (cooldown) regionCooldowns.delete(region);
    candidates.push(region);
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      code: sawRateLimitCooldown ? JITO_ERR_RATE_LIMITED : JITO_ERR_SERVER,
      message: sawRateLimitCooldown
        ? "All Jito Block Engine regions are temporarily rate-limited"
        : "All Jito Block Engine regions are temporarily unavailable",
    };
  }

  const fetchFn = opts?.fetchImpl ?? fetch;
  const timeoutMs = resolveTimeoutMs(opts?.timeoutMs);
  const authUuid = opts?.uuid?.trim() || undefined;
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (authUuid) {
    headers["x-jito-auth"] = authUuid;
  }

  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method,
    params,
  });

  let lastError: { code: number; message: string } = {
    code: JITO_ERR_SERVER,
    message: "Jito Block Engine request failed",
  };
  // A region that broke off may have taken what it was sent. That another one says no to it changes nothing about that.
  let silent: typeof lastError | null = null;

  for (const region of candidates) {
    try {
      const response = await fetchFn(`${region}${path}`, {
        method: "POST",
        headers,
        body,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });

      const rawText = await response.text().catch(() => "");
      const payload = parseJsonSafe(rawText);
      const rpcError = extractRpcError(payload);

      if (response.status === 429) {
        markRegionCooldown(region, RATE_LIMIT_COOLDOWN_MS, "rate-limit");
        lastError = {
          code: rpcError?.code ?? JITO_ERR_RATE_LIMITED,
          message: sanitizeJitoErrorMessage(
            rpcError?.message || rawText,
            "Jito Block Engine rate limit exceeded",
            authUuid,
          ),
        };
        continue;
      }

      if (response.status >= 500) {
        markRegionCooldown(region, ERROR_COOLDOWN_MS, "error");
        silent ??= {
          code: rpcError?.code ?? JITO_ERR_SERVER,
          message: sanitizeJitoErrorMessage(
            rpcError?.message || rawText,
            `Jito Block Engine unavailable (HTTP ${response.status})`,
            authUuid,
          ),
        };
        continue;
      }

      if (rpcError) {
        const errorCode =
          rpcError.code ??
          (response.status === 400 ? JITO_ERR_INVALID_PARAMS : JITO_ERR_SERVER);
        const sanitized = sanitizeJitoErrorMessage(
          rpcError.message,
          "Jito Block Engine RPC error",
          authUuid,
        );
        if (isJitoRateLimitError(rpcError.code, rpcError.message)) {
          markRegionCooldown(region, RATE_LIMIT_COOLDOWN_MS, "rate-limit");
          lastError = { code: errorCode, message: sanitized };
          continue;
        }
        return { ok: false, ...(silent ?? { code: errorCode, message: sanitized }) };
      }

      if (!response.ok) {
        if (isJitoRateLimitError(null, rawText)) {
          markRegionCooldown(region, RATE_LIMIT_COOLDOWN_MS, "rate-limit");
          lastError = {
            code: JITO_ERR_RATE_LIMITED,
            message: sanitizeJitoErrorMessage(
              rawText,
              "Jito Block Engine rate limit exceeded",
              authUuid,
            ),
          };
          continue;
        }
        const code = response.status === 400 ? JITO_ERR_INVALID_PARAMS : JITO_ERR_SERVER;
        const message = sanitizeJitoErrorMessage(rawText, `Jito Block Engine rejected request (HTTP ${response.status})`, authUuid);
        return { ok: false, ...(silent ?? { code, message }) };
      }

      if (!isPlainObject(payload) || !("result" in payload)) {
        markRegionCooldown(region, ERROR_COOLDOWN_MS, "error");
        silent ??= {
          code: JITO_ERR_SERVER,
          message: "Invalid JSON-RPC response from Jito Block Engine",
        };
        continue;
      }

      return { ok: true, result: payload.result as T, region };
    } catch (err) {
      markRegionCooldown(region, ERROR_COOLDOWN_MS, "error");
      const isTimeout =
        err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      silent ??= {
        code: JITO_ERR_SERVER,
        message: isTimeout
          ? "Jito Block Engine request timed out"
          : sanitizeJitoErrorMessage(
              err instanceof Error ? err.message : undefined,
              "Jito Block Engine network error",
              authUuid,
            ),
      };
    }
  }

  return { ok: false, ...(silent ?? lastError) };
}

function isValidEncoding(encoding: unknown): encoding is JitoEncoding {
  return encoding === "base58" || encoding === "base64";
}

function parseRelayError(
  raw: Record<string, unknown>,
  fallbackMessage: string,
  secretUuid?: string,
): { ok: false; code: number; message: string } | null {
  if (raw.ok !== false) return null;
  const code =
    typeof raw.code === "number" && Number.isFinite(raw.code)
      ? Math.trunc(raw.code)
      : JITO_ERR_SERVER;
  const message = sanitizeJitoErrorMessage(raw.message, fallbackMessage, secretUuid);
  return { ok: false, code, message };
}

/** Parses a structured Amsterdam `/state/jito/bundles` relay response (`null` when offline/unparseable). */
export function parseRelayBundleResponse(
  raw: unknown,
  secretUuid?: string,
): JitoSendBundleResult | null {
  if (!isPlainObject(raw) || typeof raw.ok !== "boolean") return null;
  if (!raw.ok) {
    return parseRelayError(raw, "Jito Block Engine bundle error", secretUuid);
  }
  const bundleId = typeof raw.bundleId === "string" ? raw.bundleId.trim() : "";
  if (!bundleId) return null;
  const region =
    typeof raw.region === "string" && raw.region.trim().length > 0
      ? raw.region.trim()
      : "amsterdam-relay";
  return { ok: true, bundleId, region };
}

/** Parses a structured Amsterdam `/state/jito/transactions` relay response (`null` when offline/unparseable). */
export function parseRelayTxResponse(
  raw: unknown,
  secretUuid?: string,
): JitoSendTxResult | null {
  if (!isPlainObject(raw) || typeof raw.ok !== "boolean") return null;
  if (!raw.ok) {
    return parseRelayError(raw, "Jito Block Engine transaction error", secretUuid);
  }
  const signature = typeof raw.signature === "string" ? raw.signature.trim() : "";
  if (!signature) return null;
  const region =
    typeof raw.region === "string" && raw.region.trim().length > 0
      ? raw.region.trim()
      : "amsterdam-relay";
  const bundleId =
    typeof raw.bundleId === "string" && raw.bundleId.trim().length > 0
      ? raw.bundleId.trim()
      : undefined;
  return bundleId
    ? { ok: true, signature, bundleId, region }
    : { ok: true, signature, region };
}

/** Parses a structured Amsterdam `/state/jito/statuses` or `/state/jito/inflight` relay response (`null` when offline/unparseable). */
export function parseRelayRpcResponse<T = unknown>(
  raw: unknown,
  secretUuid?: string,
): JitoRpcResult<T> | null {
  if (!isPlainObject(raw) || typeof raw.ok !== "boolean") return null;
  if (!raw.ok) {
    return parseRelayError(raw, "Jito Block Engine RPC error", secretUuid);
  }
  if (!("result" in raw)) return null;
  const region =
    typeof raw.region === "string" && raw.region.trim().length > 0
      ? raw.region.trim()
      : "amsterdam-relay";
  return { ok: true, result: raw.result as T, region };
}

/** Submits an atomic bundle of 1-5 signed Solana transactions to Jito Block Engine. */
export async function jitoSendBundle(
  encodedTxs: readonly string[],
  encoding: JitoEncoding,
  opts?: JitoCallOptions,
): Promise<JitoSendBundleResult> {
  if (!Array.isArray(encodedTxs) || encodedTxs.length === 0) {
    return {
      ok: false,
      code: JITO_ERR_INVALID_PARAMS,
      message: "Bundle must contain between 1 and 5 transactions",
    };
  }
  if (encodedTxs.length > MAX_BUNDLE_ITEMS) {
    return {
      ok: false,
      code: JITO_ERR_INVALID_PARAMS,
      message: "Bundle cannot exceed 5 transactions",
    };
  }
  if (!encodedTxs.every((tx) => typeof tx === "string" && tx.trim().length > 0)) {
    return {
      ok: false,
      code: JITO_ERR_INVALID_PARAMS,
      message: "Each bundle transaction must be a non-empty encoded string",
    };
  }
  if (!isValidEncoding(encoding)) {
    return {
      ok: false,
      code: JITO_ERR_INVALID_PARAMS,
      message: 'encoding must be "base58" or "base64"',
    };
  }

  const txs = Array.from(encodedTxs);

  if (typeof opts?.relay === "function") {
    const relayRaw = await opts
      .relay(
        "/state/jito/bundles",
        JSON.stringify({ transactions: txs, encoding }),
        resolveTimeoutMs(opts.timeoutMs),
      )
      .catch(() => null);
    const parsed = parseRelayBundleResponse(relayRaw, opts.uuid?.trim() || undefined);
    if (parsed) return parsed;
  }

  const params: unknown[] = encoding === "base64" ? [txs, { encoding: "base64" }] : [txs];
  const res = await callJitoJsonRpc<unknown>("/api/v1/bundles", "sendBundle", params, opts);
  if (!res.ok) return res;

  if (typeof res.result !== "string" || res.result.trim().length === 0) {
    return {
      ok: false,
      code: JITO_ERR_SERVER,
      message: "Invalid bundle ID returned by Jito Block Engine",
    };
  }

  return { ok: true, bundleId: res.result.trim(), region: res.region };
}

/** Submits a single signed Solana transaction via Jito Block Engine (/api/v1/transactions). */
export async function jitoSendTransaction(
  encodedTx: string,
  encoding: JitoEncoding,
  opts?: JitoCallOptions & { bundleOnly?: boolean },
): Promise<JitoSendTxResult> {
  if (typeof encodedTx !== "string" || encodedTx.trim().length === 0) {
    return {
      ok: false,
      code: JITO_ERR_INVALID_PARAMS,
      message: "Transaction must be a non-empty encoded string",
    };
  }
  if (!isValidEncoding(encoding)) {
    return {
      ok: false,
      code: JITO_ERR_INVALID_PARAMS,
      message: 'encoding must be "base58" or "base64"',
    };
  }

  let late = false;
  if (typeof opts?.relay === "function") {
    const asked = Date.now();
    const relayRaw = await opts
      .relay(
        "/state/jito/transactions",
        JSON.stringify({
          transaction: encodedTx,
          encoding,
          bundleOnly: opts.bundleOnly === true,
        }),
        resolveTimeoutMs(opts.timeoutMs),
      )
      .catch(() => null);
    const parsed = parseRelayTxResponse(relayRaw, opts.uuid?.trim() || undefined);
    if (parsed) return parsed;
    late = Date.now() - asked >= resolveTimeoutMs(opts.timeoutMs);
  }

  const path =
    opts?.bundleOnly === true ? "/api/v1/transactions?bundleOnly=true" : "/api/v1/transactions";
  const res = await callJitoJsonRpc<unknown>(
    path,
    "sendTransaction",
    [encodedTx, { encoding }],
    opts,
  );
  // A relay that ran out of time may have passed it on, whatever is said to it here.
  if (!res.ok) return late ? { ok: false, code: JITO_ERR_SERVER, message: "Jito's relay did not answer in time" } : res;

  if (typeof res.result !== "string" || res.result.trim().length === 0) {
    return {
      ok: false,
      code: JITO_ERR_SERVER,
      message: "Invalid signature returned by Jito Block Engine",
    };
  }

  return { ok: true, signature: res.result.trim(), region: res.region };
}

/** Queries final landing statuses for 1-5 Jito bundle IDs via /api/v1/getBundleStatuses. */
export async function jitoGetBundleStatuses(
  bundleIds: readonly string[],
  opts?: JitoCallOptions,
): Promise<JitoRpcResult> {
  if (!Array.isArray(bundleIds) || bundleIds.length === 0) {
    return {
      ok: false,
      code: JITO_ERR_INVALID_PARAMS,
      message: "bundleIds must contain between 1 and 5 bundle IDs",
    };
  }
  if (bundleIds.length > MAX_BUNDLE_ITEMS) {
    return {
      ok: false,
      code: JITO_ERR_INVALID_PARAMS,
      message: "bundleIds cannot exceed 5 bundle IDs",
    };
  }
  if (!bundleIds.every((id) => typeof id === "string" && id.trim().length > 0)) {
    return {
      ok: false,
      code: JITO_ERR_INVALID_PARAMS,
      message: "Each bundle ID must be a non-empty string",
    };
  }

  const ids = Array.from(bundleIds);

  if (typeof opts?.relay === "function") {
    const relayRaw = await opts
      .relay(
        "/state/jito/statuses",
        JSON.stringify({ bundleIds: ids }),
        resolveTimeoutMs(opts.timeoutMs),
      )
      .catch(() => null);
    const parsed = parseRelayRpcResponse(relayRaw, opts.uuid?.trim() || undefined);
    if (parsed) return parsed;
  }

  return callJitoJsonRpc(
    "/api/v1/getBundleStatuses",
    "getBundleStatuses",
    [ids],
    opts,
  );
}

/** Queries real-time in-flight statuses for 1-5 Jito bundle IDs via /api/v1/getInflightBundleStatuses. */
export async function jitoGetInflightBundleStatuses(
  bundleIds: readonly string[],
  opts?: JitoCallOptions,
): Promise<JitoRpcResult> {
  if (!Array.isArray(bundleIds) || bundleIds.length === 0) {
    return {
      ok: false,
      code: JITO_ERR_INVALID_PARAMS,
      message: "bundleIds must contain between 1 and 5 bundle IDs",
    };
  }
  if (bundleIds.length > MAX_BUNDLE_ITEMS) {
    return {
      ok: false,
      code: JITO_ERR_INVALID_PARAMS,
      message: "bundleIds cannot exceed 5 bundle IDs",
    };
  }
  if (!bundleIds.every((id) => typeof id === "string" && id.trim().length > 0)) {
    return {
      ok: false,
      code: JITO_ERR_INVALID_PARAMS,
      message: "Each bundle ID must be a non-empty string",
    };
  }

  const ids = Array.from(bundleIds);

  if (typeof opts?.relay === "function") {
    const relayRaw = await opts
      .relay(
        "/state/jito/inflight",
        JSON.stringify({ bundleIds: ids }),
        resolveTimeoutMs(opts.timeoutMs),
      )
      .catch(() => null);
    const parsed = parseRelayRpcResponse(relayRaw, opts.uuid?.trim() || undefined);
    if (parsed) return parsed;
  }

  return callJitoJsonRpc(
    "/api/v1/getInflightBundleStatuses",
    "getInflightBundleStatuses",
    [ids],
    opts,
  );
}
