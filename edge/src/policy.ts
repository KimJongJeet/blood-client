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
export const FAST_REWRITE_THRESHOLD_BYTES = 4096;

const MAX_HEAD_SCAN_KEYS = 8;
const MAX_ID_STRING_LEN = 512;
const TAIL_SCAN_WINDOW = 768;

const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/;
const TAIL_TOP_LEVEL_ID_RE =
  /,\s*"id"\s*:\s*("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|null)\s*\}$/;

const WRITE_METHODS: ReadonlySet<string> = new Set([
  "sendTransaction",
  "sendBundle",
  "sendJitoTransaction",
  "simulateTransaction",
  "simulateBundle",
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
  "getTokenAccountsByDelegate",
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

/**
 * Strict read-only method allowlist for HTTP/3 0-RTT `GET /rpc?m=...` requests.
 * Rejects writes, simulations, and arbitrary unknown methods.
 */
export function isReadOnlyRpcMethod(method: string): boolean {
  return (
    SLOT_HOT_METHODS.has(method) ||
    ACCOUNT_READ_METHODS.has(method) ||
    IMMUTABLE_METHODS.has(method)
  );
}

export function isWriteRpcMethod(method: string): boolean {
  return WRITE_METHODS.has(method);
}

/**
 * Only use Cloudflare PoP L2 (`caches.default`) for immutable entries (`>= 60s`).
 * Skipping L2 for `slot-hot` and `account-read` (`<= 1s`) saves 5-8 ms on every L1 miss.
 */
export function shouldUseL2Cache(tier: CacheTier, l2MaxAgeSec: number): boolean {
  return tier === "immutable" && l2MaxAgeSec >= 60;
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

function isAsciiWs(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function skipWsForward(s: string, index: number, limit: number): number {
  let i = index;
  while (i < limit && isAsciiWs(s.charCodeAt(i))) {
    i += 1;
  }
  return i;
}

function skipWsBackward(s: string, index: number, floor: number): number {
  let i = index;
  while (i >= floor && isAsciiWs(s.charCodeAt(i))) {
    i -= 1;
  }
  return i;
}

function findJsonStringEnd(s: string, openQuoteIdx: number, limit: number): number {
  const maxEnd = Math.min(limit, openQuoteIdx + MAX_ID_STRING_LEN + 2);
  let i = openQuoteIdx + 1;
  while (i < maxEnd) {
    const ch = s.charCodeAt(i);
    if (ch < 0x20) {
      return -1;
    }
    if (ch === 0x5c) {
      // Skip escaped character (`\"`, `\\`, `\uXXXX`, etc.).
      i += 2;
      continue;
    }
    if (ch === 0x22) {
      return i;
    }
    i += 1;
  }
  return -1;
}

function scanJsonStringStrict(s: string, openQuoteIdx: number, limit: number): number {
  let i = openQuoteIdx + 1;
  while (i < limit) {
    const ch = s.charCodeAt(i);
    if (ch === 0x22) {
      return i;
    }
    if (ch < 0x20) {
      return -1;
    }
    if (ch === 0x5c) {
      if (i + 1 >= limit) {
        return -1;
      }
      const esc = s.charCodeAt(i + 1);
      if (esc === 0x75) {
        // `\uXXXX`
        if (
          i + 5 >= limit ||
          !isHexDigit(s.charCodeAt(i + 2)) ||
          !isHexDigit(s.charCodeAt(i + 3)) ||
          !isHexDigit(s.charCodeAt(i + 4)) ||
          !isHexDigit(s.charCodeAt(i + 5))
        ) {
          return -1;
        }
        i += 6;
        continue;
      }
      if (
        esc === 0x22 ||
        esc === 0x5c ||
        esc === 0x2f ||
        esc === 0x62 ||
        esc === 0x66 ||
        esc === 0x6e ||
        esc === 0x72 ||
        esc === 0x74
      ) {
        i += 2;
        continue;
      }
      return -1;
    }
    i += 1;
  }
  return -1;
}

function scanJsonNumberStrict(s: string, start: number, limit: number): number {
  let i = start;
  if (i < limit && s.charCodeAt(i) === 0x2d) {
    i += 1;
  }
  if (i >= limit) {
    return -1;
  }
  const first = s.charCodeAt(i);
  if (first === 0x30) {
    i += 1;
  } else if (first >= 0x31 && first <= 0x39) {
    i += 1;
    while (i < limit) {
      const c = s.charCodeAt(i);
      if (c < 0x30 || c > 0x39) {
        break;
      }
      i += 1;
    }
  } else {
    return -1;
  }
  if (i < limit && s.charCodeAt(i) === 0x2e) {
    i += 1;
    if (i >= limit) {
      return -1;
    }
    const fracFirst = s.charCodeAt(i);
    if (fracFirst < 0x30 || fracFirst > 0x39) {
      return -1;
    }
    i += 1;
    while (i < limit) {
      const c = s.charCodeAt(i);
      if (c < 0x30 || c > 0x39) {
        break;
      }
      i += 1;
    }
  }
  if (i < limit) {
    const exp = s.charCodeAt(i);
    if (exp === 0x65 || exp === 0x45) {
      i += 1;
      if (i < limit) {
        const sign = s.charCodeAt(i);
        if (sign === 0x2b || sign === 0x2d) {
          i += 1;
        }
      }
      if (i >= limit) {
        return -1;
      }
      const expFirst = s.charCodeAt(i);
      if (expFirst < 0x30 || expFirst > 0x39) {
        return -1;
      }
      i += 1;
      while (i < limit) {
        const c = s.charCodeAt(i);
        if (c < 0x30 || c > 0x39) {
          break;
        }
        i += 1;
      }
    }
  }
  return i;
}

/**
 * Iterative RFC 8259 JSON value scanner. Advances past one complete JSON value
 * (object, array, string, number, boolean, or null) without ever converting
 * numeric literals to IEEE-754 doubles or allocating parsed JS objects.
 */
function scanJsonValueStrict(s: string, start: number, limit: number): number {
  let pos = skipWsForward(s, start, limit);
  if (pos >= limit) {
    return -1;
  }

  // Container stack: 1 = array, 2 = object.
  const containers: number[] = [];
  let expectValue = true;

  while (true) {
    if (expectValue) {
      pos = skipWsForward(s, pos, limit);
      if (pos >= limit) {
        return -1;
      }
      const ch = s.charCodeAt(pos);
      if (ch === 0x7b) {
        pos = skipWsForward(s, pos + 1, limit);
        if (pos >= limit) {
          return -1;
        }
        if (s.charCodeAt(pos) === 0x7d) {
          pos += 1;
          expectValue = false;
          continue;
        }
        if (s.charCodeAt(pos) !== 0x22) {
          return -1;
        }
        const keyEnd = scanJsonStringStrict(s, pos, limit);
        if (keyEnd === -1) {
          return -1;
        }
        const colonPos = skipWsForward(s, keyEnd + 1, limit);
        if (colonPos >= limit || s.charCodeAt(colonPos) !== 0x3a) {
          return -1;
        }
        containers.push(2);
        pos = colonPos + 1;
        expectValue = true;
        continue;
      }
      if (ch === 0x5b) {
        pos = skipWsForward(s, pos + 1, limit);
        if (pos >= limit) {
          return -1;
        }
        if (s.charCodeAt(pos) === 0x5d) {
          pos += 1;
          expectValue = false;
          continue;
        }
        containers.push(1);
        expectValue = true;
        continue;
      }
      if (ch === 0x22) {
        const strEnd = scanJsonStringStrict(s, pos, limit);
        if (strEnd === -1) {
          return -1;
        }
        pos = strEnd + 1;
        expectValue = false;
        continue;
      }
      if (ch === 0x74) {
        if (!s.startsWith("true", pos)) {
          return -1;
        }
        pos += 4;
        expectValue = false;
        continue;
      }
      if (ch === 0x66) {
        if (!s.startsWith("false", pos)) {
          return -1;
        }
        pos += 5;
        expectValue = false;
        continue;
      }
      if (ch === 0x6e) {
        if (!s.startsWith("null", pos)) {
          return -1;
        }
        pos += 4;
        expectValue = false;
        continue;
      }
      if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
        const numEnd = scanJsonNumberStrict(s, pos, limit);
        if (numEnd === -1) {
          return -1;
        }
        pos = numEnd;
        expectValue = false;
        continue;
      }
      return -1;
    }

    if (containers.length === 0) {
      return pos;
    }
    pos = skipWsForward(s, pos, limit);
    if (pos >= limit) {
      return -1;
    }
    const top = containers[containers.length - 1];
    const ch = s.charCodeAt(pos);
    if (top === 1) {
      if (ch === 0x5d) {
        containers.pop();
        pos += 1;
        continue;
      }
      if (ch === 0x2c) {
        pos += 1;
        expectValue = true;
        continue;
      }
      return -1;
    }
    if (ch === 0x7d) {
      containers.pop();
      pos += 1;
      continue;
    }
    if (ch === 0x2c) {
      pos = skipWsForward(s, pos + 1, limit);
      if (pos >= limit || s.charCodeAt(pos) !== 0x22) {
        return -1;
      }
      const keyEnd = scanJsonStringStrict(s, pos, limit);
      if (keyEnd === -1) {
        return -1;
      }
      const colonPos = skipWsForward(s, keyEnd + 1, limit);
      if (colonPos >= limit || s.charCodeAt(colonPos) !== 0x3a) {
        return -1;
      }
      pos = colonPos + 1;
      expectValue = true;
      continue;
    }
    return -1;
  }
}

function isIdJsonKey(s: string, openQuoteIdx: number, closeQuoteIdx: number): boolean {
  const contentLen = closeQuoteIdx - openQuoteIdx - 1;
  if (contentLen === 2) {
    return (
      s.charCodeAt(openQuoteIdx + 1) === 0x69 &&
      s.charCodeAt(openQuoteIdx + 2) === 0x64
    );
  }
  // Only unicode-escaped forms like `\u0069d` or `\u0069\u0064` can decode to `"id"`.
  if (contentLen < 2 || contentLen > 12) {
    return false;
  }
  let hasEscape = false;
  for (let i = openQuoteIdx + 1; i < closeQuoteIdx; i += 1) {
    if (s.charCodeAt(i) === 0x5c) {
      hasEscape = true;
      break;
    }
  }
  if (!hasEscape) {
    return false;
  }
  let decoded = "";
  let i = openQuoteIdx + 1;
  while (i < closeQuoteIdx) {
    const ch = s.charCodeAt(i);
    if (ch === 0x5c) {
      if (i + 5 >= closeQuoteIdx || s.charCodeAt(i + 1) !== 0x75) {
        return false;
      }
      const cp = parseInt(s.slice(i + 2, i + 6), 16);
      decoded += String.fromCharCode(cp);
      i += 6;
      continue;
    }
    decoded += s[i];
    i += 1;
  }
  return decoded === "id";
}

interface RawObjectMember {
  keyStart: number;
  valStart: number;
  valEnd: number;
  isId: boolean;
  prevCommaIdx: number;
  nextCommaIdx: number;
}

type RawRewriteOutcome =
  | { status: "invalid" }
  | { status: "unchanged" }
  | { status: "rewritten"; text: string };

/**
 * Rewrites ONLY the top-level `"id"` member of the JSON object slice `s[objStart..objEnd)`
 * without parsing or re-serializing any other field. Preserves >53-bit `u64` integers
 * (such as lamports, AMM reserves, and `u64::MAX`) byte-for-byte.
 */
function rewriteJsonObjectSliceRaw(
  s: string,
  objStart: number,
  objEnd: number,
  targetId: JsonRpcId,
): RawRewriteOutcome {
  const closeBrace = objEnd - 1;
  if (
    objStart >= closeBrace ||
    s.charCodeAt(objStart) !== 0x7b ||
    s.charCodeAt(closeBrace) !== 0x7d
  ) {
    return { status: "invalid" };
  }

  let pos = skipWsForward(s, objStart + 1, closeBrace);
  if (pos === closeBrace) {
    if (targetId === undefined) {
      return { status: "unchanged" };
    }
    return { status: "rewritten", text: `{"id":${JSON.stringify(targetId)}}` };
  }

  const members: RawObjectMember[] = [];
  const idIndices: number[] = [];
  let prevCommaIdx = -1;

  while (pos < closeBrace) {
    if (s.charCodeAt(pos) !== 0x22) {
      return { status: "invalid" };
    }
    const keyStart = pos;
    const keyEnd = scanJsonStringStrict(s, keyStart, closeBrace);
    if (keyEnd === -1) {
      return { status: "invalid" };
    }
    const colonPos = skipWsForward(s, keyEnd + 1, closeBrace);
    if (colonPos >= closeBrace || s.charCodeAt(colonPos) !== 0x3a) {
      return { status: "invalid" };
    }
    const valStart = skipWsForward(s, colonPos + 1, closeBrace);
    const valEnd = scanJsonValueStrict(s, valStart, closeBrace);
    if (valEnd === -1) {
      return { status: "invalid" };
    }
    const afterVal = skipWsForward(s, valEnd, objEnd);
    const isId = isIdJsonKey(s, keyStart, keyEnd);

    if (afterVal === closeBrace) {
      if (isId) {
        idIndices.push(members.length);
      }
      members.push({
        keyStart,
        valStart,
        valEnd,
        isId,
        prevCommaIdx,
        nextCommaIdx: -1,
      });
      pos = closeBrace;
      break;
    }

    if (afterVal < closeBrace && s.charCodeAt(afterVal) === 0x2c) {
      if (isId) {
        idIndices.push(members.length);
      }
      members.push({
        keyStart,
        valStart,
        valEnd,
        isId,
        prevCommaIdx,
        nextCommaIdx: afterVal,
      });
      prevCommaIdx = afterVal;
      pos = skipWsForward(s, afterVal + 1, closeBrace);
      if (pos === closeBrace) {
        // Trailing comma is invalid JSON.
        return { status: "invalid" };
      }
      continue;
    }

    return { status: "invalid" };
  }

  if (targetId === undefined) {
    if (idIndices.length === 0) {
      return { status: "unchanged" };
    }
    if (idIndices.length === 1) {
      const m = members[idIndices[0]];
      if (m.prevCommaIdx !== -1) {
        return {
          status: "rewritten",
          text: s.slice(objStart, m.prevCommaIdx) + s.slice(m.valEnd, objEnd),
        };
      }
      if (m.nextCommaIdx !== -1) {
        return {
          status: "rewritten",
          text: s.slice(objStart, m.keyStart) + s.slice(m.nextCommaIdx + 1, objEnd),
        };
      }
      return { status: "rewritten", text: "{}" };
    }
    const kept: string[] = [];
    for (let i = 0; i < members.length; i += 1) {
      if (!members[i].isId) {
        kept.push(s.slice(members[i].keyStart, members[i].valEnd));
      }
    }
    return { status: "rewritten", text: `{${kept.join(",")}}` };
  }

  const serializedId = JSON.stringify(targetId);

  if (idIndices.length === 0) {
    const last = members[members.length - 1];
    return {
      status: "rewritten",
      text: `${s.slice(objStart, last.valEnd)},"id":${serializedId}${s.slice(last.valEnd, objEnd)}`,
    };
  }

  if (idIndices.length === 1) {
    const m = members[idIndices[0]];
    if (
      m.valEnd - m.valStart === serializedId.length &&
      s.startsWith(serializedId, m.valStart)
    ) {
      return { status: "unchanged" };
    }
    return {
      status: "rewritten",
      text: s.slice(objStart, m.valStart) + serializedId + s.slice(m.valEnd, objEnd),
    };
  }

  const parts: string[] = [];
  for (let i = 0; i < members.length; i += 1) {
    if (!members[i].isId) {
      parts.push(s.slice(members[i].keyStart, members[i].valEnd));
    }
  }
  parts.push(`"id":${serializedId}`);
  return { status: "rewritten", text: `{${parts.join(",")}}` };
}

function rewriteBatchJsonRpcIdsRaw(cachedBody: string, idList: JsonRpcId[]): string {
  const len = cachedBody.length;
  const start = skipWsForward(cachedBody, 0, len);
  const endInclusive = skipWsBackward(cachedBody, len - 1, start);
  if (
    start >= endInclusive ||
    cachedBody.charCodeAt(start) !== 0x5b || // '['
    cachedBody.charCodeAt(endInclusive) !== 0x5d // ']'
  ) {
    return cachedBody;
  }

  let pos = skipWsForward(cachedBody, start + 1, endInclusive);
  if (pos === endInclusive) {
    return cachedBody;
  }

  const elements: Array<{ elemStart: number; elemEnd: number }> = [];
  while (pos < endInclusive) {
    const elemStart = pos;
    const elemEnd = scanJsonValueStrict(cachedBody, elemStart, endInclusive);
    if (elemEnd === -1) {
      return cachedBody;
    }
    elements.push({ elemStart, elemEnd });
    const afterElem = skipWsForward(cachedBody, elemEnd, endInclusive + 1);
    if (afterElem === endInclusive) {
      break;
    }
    if (afterElem < endInclusive && cachedBody.charCodeAt(afterElem) === 0x2c) {
      pos = skipWsForward(cachedBody, afterElem + 1, endInclusive);
      if (pos === endInclusive) {
        return cachedBody;
      }
      continue;
    }
    return cachedBody;
  }

  let changed = false;
  const chunks: string[] = [];
  let cursor = 0;

  for (let i = 0; i < elements.length; i += 1) {
    const { elemStart, elemEnd } = elements[i];
    if (cachedBody.charCodeAt(elemStart) !== 0x7b) {
      continue;
    }
    const outcome = rewriteJsonObjectSliceRaw(cachedBody, elemStart, elemEnd, idList[i]);
    if (outcome.status === "invalid") {
      return cachedBody;
    }
    if (outcome.status === "rewritten") {
      if (!changed) {
        changed = true;
      }
      chunks.push(cachedBody.slice(cursor, elemStart), outcome.text);
      cursor = elemEnd;
    }
  }

  if (!changed) {
    return cachedBody;
  }
  chunks.push(cachedBody.slice(cursor));
  return chunks.join("");
}

function findJsonScalarValueEnd(
  s: string,
  valStart: number,
  limit: number,
  allowBooleans: boolean,
): number {
  if (valStart >= limit) {
    return -1;
  }
  const ch = s.charCodeAt(valStart);
  if (ch === 0x22) {
    const closeQuote = findJsonStringEnd(s, valStart, limit);
    return closeQuote === -1 ? -1 : closeQuote + 1;
  }
  if (ch === 0x6e && s.startsWith("null", valStart)) {
    return valStart + 4;
  }
  if (allowBooleans) {
    if (ch === 0x74 && s.startsWith("true", valStart)) {
      return valStart + 4;
    }
    if (ch === 0x66 && s.startsWith("false", valStart)) {
      return valStart + 5;
    }
  }
  if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
    const slice = s.slice(valStart, Math.min(limit, valStart + 64));
    const numMatch = JSON_NUMBER_RE.exec(slice);
    return numMatch ? valStart + numMatch[0].length : -1;
  }
  return -1;
}

/**
 * O(1) top-level `"id"` splice for large single JSON-RPC 2.0 responses (>4 KiB).
 * Inspects only the leading top-level fields before `"result"` and the trailing
 * `,"id":<scalar>}` member so large payloads (e.g. 264 KB `getTokenAccountsByOwner`)
 * avoid scanning the entire response tree on every hit/miss.
 * Returns `null` on non-standard shapes so callers fall back to `rewriteJsonObjectSliceRaw`
 * (never `JSON.parse`).
 */
function tryFastRewriteSingleId(cachedBody: string, targetId: JsonRpcId): string | null {
  const len = cachedBody.length;
  const start = skipWsForward(cachedBody, 0, len);
  const endInclusive = skipWsBackward(cachedBody, len - 1, start);
  if (
    start >= endInclusive ||
    cachedBody.charCodeAt(start) !== 0x7b || // '{'
    cachedBody.charCodeAt(endInclusive) !== 0x7d // '}'
  ) {
    return null;
  }

  const end = endInclusive + 1;
  const serializedId = targetId === undefined ? null : JSON.stringify(targetId);

  // 1. Head scan: walk top-level properties until `"id"` is found or a composite value starts.
  let pos = skipWsForward(cachedBody, start + 1, endInclusive);
  let prevCommaIdx = -1;

  for (let keyIndex = 0; keyIndex < MAX_HEAD_SCAN_KEYS && pos < endInclusive; keyIndex += 1) {
    if (cachedBody.charCodeAt(pos) !== 0x22) {
      break;
    }
    const keyStart = pos;
    const keyEnd = findJsonStringEnd(cachedBody, keyStart, endInclusive);
    if (keyEnd === -1) {
      return null;
    }
    const rawKey = cachedBody.slice(keyStart + 1, keyEnd);
    if (rawKey.includes("\\")) {
      return null;
    }

    const colonIdx = skipWsForward(cachedBody, keyEnd + 1, endInclusive);
    if (colonIdx >= endInclusive || cachedBody.charCodeAt(colonIdx) !== 0x3a) {
      return null;
    }

    const valStart = skipWsForward(cachedBody, colonIdx + 1, endInclusive);
    if (valStart >= endInclusive) {
      return null;
    }

    if (rawKey === "id") {
      const valEnd = findJsonScalarValueEnd(cachedBody, valStart, endInclusive, false);
      if (valEnd === -1) {
        return null;
      }
      const afterVal = skipWsForward(cachedBody, valEnd, end);
      const nextCode = afterVal < end ? cachedBody.charCodeAt(afterVal) : -1;
      if (nextCode !== 0x2c && afterVal !== endInclusive) {
        return null;
      }

      // Guard against malformed/duplicate trailing `"id"` keys.
      const tailWindowStart = Math.max(start, end - TAIL_SCAN_WINDOW);
      if (TAIL_TOP_LEVEL_ID_RE.test(cachedBody.slice(tailWindowStart, end))) {
        return null;
      }

      if (serializedId === null) {
        if (prevCommaIdx !== -1) {
          return cachedBody.slice(0, prevCommaIdx) + cachedBody.slice(valEnd);
        }
        if (nextCode === 0x2c) {
          return cachedBody.slice(0, keyStart) + cachedBody.slice(afterVal + 1);
        }
        return "{}";
      }

      if (
        valEnd - valStart === serializedId.length &&
        cachedBody.startsWith(serializedId, valStart)
      ) {
        return cachedBody;
      }
      return cachedBody.slice(0, valStart) + serializedId + cachedBody.slice(valEnd);
    }

    // Non-"id" top-level property: stop head scan as soon as we hit a composite value (`{` or `[`).
    const valChar = cachedBody.charCodeAt(valStart);
    if (valChar === 0x7b || valChar === 0x5b) {
      break;
    }

    const valEnd = findJsonScalarValueEnd(cachedBody, valStart, endInclusive, true);
    if (valEnd === -1) {
      break;
    }

    const afterVal = skipWsForward(cachedBody, valEnd, endInclusive);
    if (afterVal >= endInclusive || cachedBody.charCodeAt(afterVal) !== 0x2c) {
      break;
    }

    prevCommaIdx = afterVal;
    pos = skipWsForward(cachedBody, afterVal + 1, endInclusive);
  }

  // 2. Tail scan: top-level `,"id":<scalar>}` right before the closing root `}`.
  const tailWindowStart = Math.max(start, end - TAIL_SCAN_WINDOW);
  const tail = cachedBody.slice(tailWindowStart, end);
  const tailMatch = TAIL_TOP_LEVEL_ID_RE.exec(tail);
  if (tailMatch && tailMatch.index !== undefined) {
    const commaIdx = tailWindowStart + tailMatch.index;
    const colonRel = tailMatch[0].indexOf(":");
    if (colonRel !== -1) {
      const valStart = skipWsForward(cachedBody, commaIdx + colonRel + 1, endInclusive);
      const rawVal = tailMatch[1];
      const valEnd = valStart + rawVal.length;

      if (valEnd <= endInclusive && cachedBody.startsWith(rawVal, valStart)) {
        if (serializedId === null) {
          return cachedBody.slice(0, commaIdx) + cachedBody.slice(valEnd);
        }
        if (rawVal === serializedId) {
          return cachedBody;
        }
        return cachedBody.slice(0, valStart) + serializedId + cachedBody.slice(valEnd);
      }
    }
  }

  return null;
}

/**
 * Rewrites top-level JSON-RPC `"id"` field(s) across both single responses (all sizes)
 * and batch response arrays purely on the raw JSON text.
 * Never calls `JSON.parse`/`JSON.stringify` on response values, so >53-bit `u64` integers
 * (lamports, AMM reserves, `u64::MAX`) and nested `"id"` keys inside `"result"` remain
 * untouched byte-for-byte.
 */
export function rewriteJsonRpcIds(
  cachedBody: string,
  ids: JsonRpcId | JsonRpcId[],
  isBatch: boolean,
): string {
  if (isBatch) {
    const idList = Array.isArray(ids) ? ids : [ids];
    return rewriteBatchJsonRpcIdsRaw(cachedBody, idList);
  }

  const targetId: JsonRpcId = Array.isArray(ids) ? ids[0] : ids;

  // O(1) fast path for large standard single responses (>4 KiB).
  if (cachedBody.length > FAST_REWRITE_THRESHOLD_BYTES) {
    const fast = tryFastRewriteSingleId(cachedBody, targetId);
    if (fast !== null) {
      return fast;
    }
  }

  const len = cachedBody.length;
  const start = skipWsForward(cachedBody, 0, len);
  const endInclusive = skipWsBackward(cachedBody, len - 1, start);
  if (start >= endInclusive) {
    return cachedBody;
  }

  const outcome = rewriteJsonObjectSliceRaw(cachedBody, start, endInclusive + 1, targetId);
  if (outcome.status !== "rewritten") {
    return cachedBody;
  }
  if (start === 0 && endInclusive + 1 === len) {
    return outcome.text;
  }
  return cachedBody.slice(0, start) + outcome.text + cachedBody.slice(endInclusive + 1);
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

/**
 * Inspects a REST `/v1/*` JSON response before caching in L1/L2.
 * Never caches error responses or null/not-found immutable `/v1/tx/*` & `/v1/block/*` payloads.
 */
export function inspectRestV1Response(
  bodyText: string,
  tier: CacheTier,
): { cacheable: boolean; hasError: boolean; isNullResult: boolean } {
  if (tier === "bypass" || bodyText.trim().length === 0) {
    return { cacheable: false, hasError: false, isNullResult: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { cacheable: false, hasError: false, isNullResult: false };
  }

  if (parsed === null || parsed === undefined) {
    return { cacheable: false, hasError: false, isNullResult: true };
  }

  if (isPlainObject(parsed)) {
    const hasExplicitError =
      parsed.ok === false ||
      (Object.prototype.hasOwnProperty.call(parsed, "error") &&
        parsed.error !== null &&
        parsed.error !== undefined);
    if (hasExplicitError) {
      return { cacheable: false, hasError: true, isNullResult: false };
    }

    const isNullWrapper =
      parsed.found === false ||
      (Object.prototype.hasOwnProperty.call(parsed, "result") &&
        (parsed.result === null || parsed.result === undefined)) ||
      (Object.prototype.hasOwnProperty.call(parsed, "tx") && parsed.tx === null) ||
      (Object.prototype.hasOwnProperty.call(parsed, "transaction") &&
        parsed.transaction === null) ||
      (Object.prototype.hasOwnProperty.call(parsed, "block") && parsed.block === null) ||
      (Object.prototype.hasOwnProperty.call(parsed, "value") && parsed.value === null);

    if (tier === "immutable" && isNullWrapper) {
      return { cacheable: false, hasError: false, isNullResult: true };
    }
    return { cacheable: true, hasError: false, isNullResult: isNullWrapper };
  }

  return { cacheable: true, hasError: false, isNullResult: false };
}
