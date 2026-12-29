export type CacheTier = "slot-hot" | "account-read" | "immutable" | "bypass";

export type JsonRpcId = string | number | null | undefined;

export interface ClassifiedRpc {
  tier: CacheTier;
  cacheKey: string | null;
  method: string;
  isBatch: boolean;
  isWrite: boolean;
  ids: JsonRpcId | JsonRpcId[];
  swrMs: number;
  staleMs: number;
  l2MaxAgeSec: number;
  normalizedBody: string;
}

interface TierPolicy {
  readonly swrMs: number;
  readonly staleMs: number;
  readonly l2MaxAgeSec: number;
  readonly rank: number;
}

const TIER_POLICIES: Record<CacheTier, TierPolicy> = {
  bypass: { swrMs: 0, staleMs: 0, l2MaxAgeSec: 0, rank: 0 },
  "slot-hot": { swrMs: 300, staleMs: 1200, l2MaxAgeSec: 1, rank: 1 },
  "account-read": { swrMs: 350, staleMs: 1500, l2MaxAgeSec: 1, rank: 2 },
  immutable: { swrMs: 60_000, staleMs: 300_000, l2MaxAgeSec: 86_400, rank: 3 },
};

const WRITE_BYPASS_WINDOW_MS = 2_500;
const MAX_BATCH_SIZE = 10;

const WRITE_METHODS: ReadonlySet<string> = new Set([
  "sendTransaction",
  "sendBundle",
  "simulateTransaction",
  "requestAirdrop",
  "sendRawTransaction",
]);

const SLOT_HOT_METHODS: ReadonlySet<string> = new Set([
  "getSlot",
  "getBlockHeight",
  "getLatestBlockhash",
  "getHealth",
  "getVersion",
  "getEpochInfo",
  "getRecentPrioritizationFees",
  "getPriorityFeeEstimate",
  "getTipAccounts",
  "blood_getSchedule",
  "blood_getPriorityFees",
  "blood_getExplorerOverview",
  "getIdentity",
  "getMinimumBalanceForRentExemption",
  "getFeeForMessage",
]);

const ACCOUNT_READ_METHODS: ReadonlySet<string> = new Set([
  "getBalance",
  "getAccountInfo",
  "getMultipleAccounts",
  "getTokenAccountsByOwner",
  "getTokenSupply",
  "getTokenAccountBalance",
  "getTokenLargestAccounts",
  "getSignaturesForAddress",
  "getSignatureStatuses",
  "getAsset",
  "getAssetsByOwner",
  "isBlockhashValid",
  "blood_getFundingAncestry",
  "blood_getTerminalSpoofs",
]);

const IMMUTABLE_METHODS: ReadonlySet<string> = new Set([
  "getBlock",
  "getTransaction",
  "getGenesisHash",
]);

const TEXT_ENCODER = new TextEncoder();
const FNV64_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x100000001b3n;
const FNV64_MASK = 0xffffffffffffffffn;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWithinWriteWindow(rawTimestamp: string, nowMs: number): boolean {
  const trimmed = rawTimestamp.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const ts = Number(trimmed);
  if (!Number.isFinite(ts) || ts <= 0) {
    return false;
  }
  return Math.abs(nowMs - ts) <= WRITE_BYPASS_WINDOW_MS;
}

function classifyMethodTier(method: string): { tier: CacheTier; isWrite: boolean } {
  if (WRITE_METHODS.has(method)) {
    return { tier: "bypass", isWrite: true };
  }
  if (SLOT_HOT_METHODS.has(method)) {
    return { tier: "slot-hot", isWrite: false };
  }
  if (ACCOUNT_READ_METHODS.has(method)) {
    return { tier: "account-read", isWrite: false };
  }
  if (IMMUTABLE_METHODS.has(method)) {
    return { tier: "immutable", isWrite: false };
  }
  return { tier: "bypass", isWrite: false };
}

function extractJsonRpcId(obj: Record<string, unknown>): JsonRpcId {
  if (!Object.prototype.hasOwnProperty.call(obj, "id")) {
    return undefined;
  }
  const id = obj.id;
  if (typeof id === "string" || typeof id === "number" || id === null) {
    return id;
  }
  return undefined;
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const serialized = JSON.stringify(value);
    return serialized === undefined ? "null" : serialized;
  }

  if (Array.isArray(value)) {
    const parts: string[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      parts[i] = item === undefined ? "null" : canonicalStringify(item);
    }
    return `[${parts.join(",")}]`;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries: string[] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const propVal = record[key];
    if (propVal === undefined) {
      continue;
    }
    entries.push(`${JSON.stringify(key)}:${canonicalStringify(propVal)}`);
  }
  return `{${entries.join(",")}}`;
}

function fnv1a64Hex(input: string): string {
  const bytes = TEXT_ENCODER.encode(input);
  let hash = FNV64_OFFSET_BASIS;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= BigInt(bytes[i]);
    hash = (hash * FNV64_PRIME) & FNV64_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

function buildCacheKey(tier: CacheTier, method: string, canonicalPayload: unknown): string | null {
  if (tier === "bypass") {
    return null;
  }
  const canonicalJson = canonicalStringify(canonicalPayload);
  return `v1:${tier}:${method}:${fnv1a64Hex(canonicalJson)}`;
}

function buildBypassResult(
  rawBody: string,
  method: string,
  isBatch: boolean,
  isWrite: boolean,
  ids: JsonRpcId | JsonRpcId[],
): ClassifiedRpc {
  return {
    tier: "bypass",
    cacheKey: null,
    method,
    isBatch,
    isWrite,
    ids,
    swrMs: 0,
    staleMs: 0,
    l2MaxAgeSec: 0,
    normalizedBody: rawBody,
  };
}

export function hasRecentWriteBypass(headers: Headers, nowMs: number = Date.now()): boolean {
  const explicitBypass = headers.get("x-blood-bypass-cache");
  if (explicitBypass !== null) {
    const normalized = explicitBypass.trim().toLowerCase();
    if (normalized === "1" || normalized === "true") {
      return true;
    }
  }

  const cacheControl = headers.get("cache-control");
  if (cacheControl !== null) {
    const directives = cacheControl.split(",");
    for (let i = 0; i < directives.length; i++) {
      const directive = directives[i].trim().toLowerCase();
      const name = directive.split("=", 1)[0].trim();
      if (name === "no-cache" || name === "no-store") {
        return true;
      }
    }
  }

  const afterWrite = headers.get("x-blood-after-write");
  if (afterWrite !== null && isWithinWriteWindow(afterWrite, nowMs)) {
    return true;
  }

  const cookieHeader = headers.get("cookie");
  if (cookieHeader !== null) {
    const pairs = cookieHeader.split(";");
    for (let i = 0; i < pairs.length; i++) {
      const pair = pairs[i].trim();
      const eqIndex = pair.indexOf("=");
      if (eqIndex <= 0) {
        continue;
      }
      const name = pair.slice(0, eqIndex).trim();
      if (name !== "blood_w") {
        continue;
      }
      const value = pair.slice(eqIndex + 1).trim();
      if (isWithinWriteWindow(value, nowMs)) {
        return true;
      }
    }
  }

  return false;
}

export function classifyRpcRequest(
  rawBody: string,
  headers: Headers,
  nowMs: number = Date.now(),
): ClassifiedRpc {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return buildBypassResult(rawBody, "unknown", false, false, undefined);
  }

  if (Array.isArray(parsed)) {
    const ids: JsonRpcId[] = new Array(parsed.length);
    let hasAnyWrite = false;
    let lowestTier: CacheTier = "immutable";
    const canonicalItems: Array<{ method: string; params: unknown }> = [];

    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!isPlainObject(item)) {
        ids[i] = undefined;
        lowestTier = "bypass";
        continue;
      }

      ids[i] = extractJsonRpcId(item);

      if (typeof item.method !== "string" || item.method.length === 0) {
        lowestTier = "bypass";
        continue;
      }

      const classified = classifyMethodTier(item.method);
      if (classified.isWrite) {
        hasAnyWrite = true;
      }
      if (TIER_POLICIES[classified.tier].rank < TIER_POLICIES[lowestTier].rank) {
        lowestTier = classified.tier;
      }

      canonicalItems.push({
        method: item.method,
        params: item.params === undefined ? [] : item.params,
      });
    }

    if (parsed.length === 0 || parsed.length > MAX_BATCH_SIZE) {
      return buildBypassResult(rawBody, "batch", true, hasAnyWrite, ids);
    }

    let finalTier: CacheTier = lowestTier;
    if (
      (finalTier === "account-read" || finalTier === "slot-hot") &&
      hasRecentWriteBypass(headers, nowMs)
    ) {
      finalTier = "bypass";
    }

    if (finalTier === "bypass") {
      return buildBypassResult(rawBody, "batch", true, hasAnyWrite, ids);
    }

    const policy = TIER_POLICIES[finalTier];
    return {
      tier: finalTier,
      cacheKey: buildCacheKey(finalTier, "batch", canonicalItems),
      method: "batch",
      isBatch: true,
      isWrite: hasAnyWrite,
      ids,
      swrMs: policy.swrMs,
      staleMs: policy.staleMs,
      l2MaxAgeSec: policy.l2MaxAgeSec,
      normalizedBody: rawBody,
    };
  }

  if (!isPlainObject(parsed)) {
    return buildBypassResult(rawBody, "unknown", false, false, undefined);
  }

  const id = extractJsonRpcId(parsed);
  if (typeof parsed.method !== "string" || parsed.method.length === 0) {
    return buildBypassResult(rawBody, "unknown", false, false, id);
  }

  const method = parsed.method;
  const classified = classifyMethodTier(method);
  let finalTier: CacheTier = classified.tier;

  if (
    (finalTier === "account-read" || finalTier === "slot-hot") &&
    hasRecentWriteBypass(headers, nowMs)
  ) {
    finalTier = "bypass";
  }

  if (finalTier === "bypass") {
    return buildBypassResult(rawBody, method, false, classified.isWrite, id);
  }

  const policy = TIER_POLICIES[finalTier];
  const canonicalPayload = {
    method,
    params: parsed.params === undefined ? [] : parsed.params,
  };

  return {
    tier: finalTier,
    cacheKey: buildCacheKey(finalTier, method, canonicalPayload),
    method,
    isBatch: false,
    isWrite: classified.isWrite,
    ids: id,
    swrMs: policy.swrMs,
    staleMs: policy.staleMs,
    l2MaxAgeSec: policy.l2MaxAgeSec,
    normalizedBody: rawBody,
  };
}

function applyJsonRpcId(target: Record<string, unknown>, id: JsonRpcId): void {
  if (id === undefined) {
    delete target.id;
  } else {
    target.id = id;
  }
}

export function rewriteJsonRpcIds(
  cachedBody: string,
  ids: JsonRpcId | JsonRpcId[],
  isBatch: boolean,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(cachedBody);
  } catch {
    return cachedBody;
  }

  if (isBatch) {
    if (!Array.isArray(parsed)) {
      return cachedBody;
    }
    const idList = Array.isArray(ids) ? ids : [ids];
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (isPlainObject(item)) {
        applyJsonRpcId(item, idList[i]);
      }
    }
    return JSON.stringify(parsed);
  }

  if (!isPlainObject(parsed)) {
    return cachedBody;
  }

  const targetId: JsonRpcId = Array.isArray(ids) ? ids[0] : ids;
  applyJsonRpcId(parsed, targetId);
  return JSON.stringify(parsed);
}

function inspectSingleResponseItem(item: Record<string, unknown>): {
  hasError: boolean;
  isNullResult: boolean;
  hasResultKey: boolean;
} {
  const hasError =
    Object.prototype.hasOwnProperty.call(item, "error") &&
    item.error !== undefined &&
    item.error !== null;

  const hasResultKey = Object.prototype.hasOwnProperty.call(item, "result");
  const isNullResult =
    !hasError && (!hasResultKey || item.result === null || item.result === undefined);

  return { hasError, isNullResult, hasResultKey };
}

export function inspectRpcResponse(
  bodyText: string,
  tier: CacheTier,
): { cacheable: boolean; hasError: boolean; isNullResult: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { cacheable: false, hasError: false, isNullResult: false };
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return { cacheable: false, hasError: false, isNullResult: false };
    }

    let hasError = false;
    let isNullResult = false;
    let missingResult = false;

    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i];
      if (!isPlainObject(item)) {
        return { cacheable: false, hasError: false, isNullResult: false };
      }
      const inspection = inspectSingleResponseItem(item);
      if (inspection.hasError) {
        hasError = true;
      } else if (!inspection.hasResultKey) {
        missingResult = true;
        isNullResult = true;
      } else if (inspection.isNullResult) {
        isNullResult = true;
      }
    }

    if (tier === "bypass" || hasError || missingResult) {
      return { cacheable: false, hasError, isNullResult };
    }
    if (tier === "immutable" && isNullResult) {
      return { cacheable: false, hasError, isNullResult };
    }
    return { cacheable: true, hasError, isNullResult };
  }

  if (!isPlainObject(parsed)) {
    return { cacheable: false, hasError: false, isNullResult: false };
  }

  const inspection = inspectSingleResponseItem(parsed);
  if (tier === "bypass" || inspection.hasError || !inspection.hasResultKey) {
    return {
      cacheable: false,
      hasError: inspection.hasError,
      isNullResult: inspection.isNullResult,
    };
  }
  if (tier === "immutable" && inspection.isNullResult) {
    return {
      cacheable: false,
      hasError: false,
      isNullResult: true,
    };
  }
  return {
    cacheable: true,
    hasError: false,
    isNullResult: inspection.isNullResult,
  };
}
