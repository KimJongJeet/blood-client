// Pure Blood RPC vs Public RPC live speed-test benchmark engine.
// Free of Next.js, React, `server-only`, and path aliases so both Client Components
// and Node unit tests (`node --test`) import it directly.

import { atNode } from "./door.ts";

export type CompetitorPreset = "publicnode" | "solana" | "custom";
export type BenchmarkSide = "blood" | "competitor";
export type BenchmarkPhase = "warmup" | "racing";
export type BenchmarkWinner = "blood" | "peer" | "tie" | null;

export interface BenchmarkCase {
  id: string;
  label: string;
  method: string;
  bloodParams: unknown[];
  competitorMethod?: string;
  competitorParams?: unknown[];
  detail: string;
}

export interface BenchmarkSideResult {
  ok: boolean;
  ms: number;
  httpStatus: number | null;
  error: string | null;
  bloodSource?: string | null;
  bloodRpcCalls?: number | null;
  serverLatencyMs?: number | null;
  edgeCache?: string | null;
  edgeColo?: string | null;
  originLatencyMs?: number | null;
  summary?: string | null;
}

export interface BenchmarkRowResult {
  id: string;
  label: string;
  method: string;
  detail: string;
  blood: BenchmarkSideResult;
  competitor: BenchmarkSideResult;
  speedup: number | null;
}

export interface BenchmarkPartialRow {
  id: string;
  label: string;
  method: string;
  detail: string;
  blood: BenchmarkSideResult | null;
  competitor: BenchmarkSideResult | null;
  speedup: number | null;
}

export interface BenchmarkSummary {
  /** Fair Blood average RTT (ms) over shared rows where both endpoints succeeded (falls back to overall Blood avg only when sharedCount === 0). */
  bloodAvgMs: number | null;
  /** Fair competitor average RTT (ms) over shared rows where both endpoints succeeded (falls back to overall peer avg only when sharedCount === 0). */
  competitorAvgMs: number | null;
  /** Alias for competitorAvgMs (strictly shared rows when sharedCount > 0). */
  peerAvgMs: number | null;
  /** Blood average RTT (ms) strictly across shared rows (null when sharedCount === 0). */
  bloodSharedAvgMs: number | null;
  /** Peer average RTT (ms) strictly across shared rows (null when sharedCount === 0). */
  peerSharedAvgMs: number | null;
  /** Blood overall average RTT (ms) across all successful Blood rows. */
  bloodAllAvgMs: number | null;
  /** Peer overall average RTT (ms) across all successful peer rows. */
  peerAllAvgMs: number | null;
  bloodSuccesses: number;
  competitorSuccesses: number;
  bloodOkCount: number;
  peerOkCount: number;
  sharedCount: number;
  totalCount: number;
  bloodTotalExternalRpcCalls: number;
  /** Shared-row speedup ratio (peer / blood) rounded to 1 decimal place. */
  avgSpeedup: number | null;
  /** Shared-row speedup ratio (peer / blood) rounded to 2 decimal places (e.g. 1.25). */
  speedupRatio: number | null;
  /** Shared-row average latency delta in ms (peerSharedAvgMs - bloodSharedAvgMs; positive = Blood faster). */
  deltaMs: number | null;
  /** Fair speed winner strictly over shared rows ("blood" | "peer" | "tie" | null). */
  winner: BenchmarkWinner;
}

export const COMPETITOR_PRESETS = {
  publicnode: {
    label: "PublicNode RPC",
    url: "https://solana-rpc.publicnode.com",
  },
  solana: {
    label: "Solana Mainnet RPC",
    url: "https://api.mainnet-beta.solana.com",
  },
} as const;

export const BENCHMARK_CASES: readonly BenchmarkCase[] = [
  {
    id: "getSlot",
    label: "getSlot",
    method: "getSlot",
    bloodParams: [{ commitment: "confirmed" }],
    detail: "Verified chain head slot",
  },
  {
    id: "getLatestBlockhash",
    label: "getLatestBlockhash",
    method: "getLatestBlockhash",
    bloodParams: [{ commitment: "confirmed" }],
    detail: "Direct Blood Node blockhash",
  },
  {
    id: "getBalance",
    label: "getBalance",
    method: "getBalance",
    bloodParams: [
      "86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY",
      { commitment: "confirmed" },
    ],
    detail: "Cold whale wallet (NVMe 1.25B accts)",
  },
  {
    id: "getTokenAccountsByOwner",
    label: "getTokenAccountsByOwner",
    method: "getTokenAccountsByOwner",
    bloodParams: [
      "86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY",
      { programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" },
      { encoding: "jsonParsed" },
    ],
    detail: "Full SPL holdings (NVMe 771M index)",
  },
  {
    id: "getPriorityFeeEstimate",
    label: "getPriorityFeeEstimate",
    method: "getPriorityFeeEstimate",
    bloodParams: [{ options: { includeAllPriorityFeeLevels: true } }],
    competitorMethod: "getRecentPrioritizationFees",
    competitorParams: [],
    detail: "Live 20-slot SVM priority fee oracle",
  },
  {
    id: "getAccountInfo",
    label: "getAccountInfo",
    method: "getAccountInfo",
    bloodParams: [
      "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump",
      { encoding: "base64", commitment: "confirmed" },
    ],
    detail: "$BLOOD mint state (Base64)",
  },
];

export const DIRECT_BLOOD_RPC_ENDPOINT =
  (typeof process !== "undefined" && process.env.NEXT_PUBLIC_RPC_URL?.trim()) ||
  "https://rpc.bloodclient.app";
export const FALLBACK_BLOOD_RPC_ENDPOINT = "/api/rpc";
export const BENCHMARK_WARMUP_METHOD = "getHealth";

/** What is measured: the node itself, not the CDN in front of it. */
export const MEASURED_BLOOD_ENDPOINT = atNode(DIRECT_BLOOD_RPC_ENDPOINT);
const CALL_TIMEOUT_MS = 8_000;
const WARMUP_TIMEOUT_MS = 4_000;
const MAX_CUSTOM_URL_LEN = 260;
const MAX_RPC_ERROR_LEN = 110;
const LAMPORTS_PER_SOL = 1_000_000_000;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatInt(value: number): string {
  const safe = Math.round(value);
  return String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function formatDecimal(value: number, fractionDigits: number): string {
  const fixed = value.toFixed(fractionDigits);
  const [intPart, fracPart] = fixed.split(".");
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fracPart !== undefined ? `${grouped}.${fracPart}` : grouped;
}

function sanitizeText(raw: string, maxLen = MAX_RPC_ERROR_LEN): string {
  const cleaned = raw
    .replace(/https?:\/\/[^\s"'<>)]+/gi, (match) => {
      try {
        return new URL(match).hostname;
      } catch {
        return "[redacted-url]";
      }
    })
    .replace(/(api[-_]?key|auth|token|secret|key|password)\s*[:=]\s*[^\s&"'<>)]+/gi, "$1=[redacted]")
    .replace(/\?[^\s"'<>)]+/g, "")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 3).trimEnd()}...`;
}

function sanitizeCompetitorLabel(label: string): string {
  if (typeof label !== "string") return "Custom RPC";
  const trimmed = label.trim();
  if (!trimmed) return "Custom RPC";

  // If the entire label is a URL (with or without scheme), reduce it to its safe hostname
  // so path-embedded API keys, query strings, and credentials are never leaked.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return parsed.hostname || "Custom RPC";
    } catch {
      return "Custom RPC";
    }
  }
  if (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?[/?#]/i.test(trimmed)) {
    try {
      const parsed = new URL(`https://${trimmed}`);
      return parsed.hostname || "Custom RPC";
    } catch {
      return "Custom RPC";
    }
  }

  const sanitized = sanitizeText(trimmed, 80);
  return sanitized || "Custom RPC";
}

function isDisallowedIpv4(host: string): boolean {
  const match = IPV4_RE.exec(host);
  if (!match) return false;
  const octets = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
  ];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 shared/CGNAT
  if (a >= 224) return true; // multicast / reserved / broadcast
  return false;
}

export function validateCustomRpcUrl(
  raw: string,
): { ok: true; url: string } | { ok: false; reason: string } {
  if (typeof raw !== "string") {
    return { ok: false, reason: "Enter an HTTPS RPC URL." };
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Enter an HTTPS RPC URL." };
  }
  if (trimmed.length > MAX_CUSTOM_URL_LEN) {
    return {
      ok: false,
      reason: `RPC URL must be ${MAX_CUSTOM_URL_LEN} characters or fewer.`,
    };
  }
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return { ok: false, reason: "RPC URL must not contain whitespace or control characters." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Enter a valid HTTPS URL." };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Only HTTPS RPC URLs are allowed." };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: "URLs with embedded credentials are not allowed." };
  }

  const rawHost = parsed.hostname.toLowerCase();
  if (rawHost.startsWith("[") || rawHost.endsWith("]") || rawHost.includes(":")) {
    return { ok: false, reason: "IPv6 literal hosts are not allowed." };
  }

  const host = rawHost.replace(/\.+$/, "");
  if (!host) {
    return { ok: false, reason: "RPC URL must include a valid hostname." };
  }

  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "local" ||
    host.endsWith(".local")
  ) {
    return { ok: false, reason: "Localhost and .local hosts are not allowed." };
  }

  if (isDisallowedIpv4(host)) {
    return {
      ok: false,
      reason: "Private, loopback, and link-local IP addresses are not allowed.",
    };
  }

  return { ok: true, url: parsed.href };
}

export function computeBenchmarkSummary(
  rows: readonly BenchmarkRowResult[],
): BenchmarkSummary {
  let bloodAllMsSum = 0;
  let bloodOkCount = 0;
  let peerAllMsSum = 0;
  let peerOkCount = 0;
  let sharedBloodMsSum = 0;
  let sharedPeerMsSum = 0;
  let sharedCount = 0;
  let bloodTotalExternalRpcCalls = 0;

  for (const row of rows) {
    const rpcCalls = row.blood.bloodRpcCalls;
    if (typeof rpcCalls === "number" && Number.isFinite(rpcCalls) && rpcCalls >= 0) {
      bloodTotalExternalRpcCalls += rpcCalls;
    }

    const bloodValid =
      row.blood.ok && Number.isFinite(row.blood.ms) && row.blood.ms >= 0;
    const peerValid =
      row.competitor.ok && Number.isFinite(row.competitor.ms) && row.competitor.ms >= 0;

    if (bloodValid) {
      bloodAllMsSum += row.blood.ms;
      bloodOkCount += 1;
    }

    if (peerValid) {
      peerAllMsSum += row.competitor.ms;
      peerOkCount += 1;
    }

    if (bloodValid && peerValid) {
      sharedBloodMsSum += row.blood.ms;
      sharedPeerMsSum += row.competitor.ms;
      sharedCount += 1;
    }
  }

  const totalCount = rows.length;
  const bloodAllAvgMs =
    bloodOkCount > 0 ? Math.round(bloodAllMsSum / bloodOkCount) : null;
  const peerAllAvgMs =
    peerOkCount > 0 ? Math.round(peerAllMsSum / peerOkCount) : null;

  const bloodSharedAvgMs =
    sharedCount > 0 ? Math.round(sharedBloodMsSum / sharedCount) : null;
  const peerSharedAvgMs =
    sharedCount > 0 ? Math.round(sharedPeerMsSum / sharedCount) : null;

  const bloodAvgMs = sharedCount > 0 ? bloodSharedAvgMs : bloodAllAvgMs;
  const competitorAvgMs = sharedCount > 0 ? peerSharedAvgMs : peerAllAvgMs;

  const rawSharedRatio =
    sharedCount > 0 && sharedBloodMsSum > 0 && sharedPeerMsSum > 0
      ? sharedPeerMsSum / sharedBloodMsSum
      : null;

  const speedupRatio =
    rawSharedRatio !== null ? Math.round(rawSharedRatio * 100) / 100 : null;
  const avgSpeedup =
    rawSharedRatio !== null ? Math.round(rawSharedRatio * 10) / 10 : null;

  const deltaMs =
    bloodSharedAvgMs !== null && peerSharedAvgMs !== null
      ? peerSharedAvgMs - bloodSharedAvgMs
      : null;

  let winner: BenchmarkWinner = null;
  if (speedupRatio !== null) {
    if (speedupRatio >= 1.05) {
      winner = "blood";
    } else if (speedupRatio < 0.95) {
      winner = "peer";
    } else {
      winner = "tie";
    }
  }

  return {
    bloodAvgMs,
    competitorAvgMs,
    peerAvgMs: competitorAvgMs,
    bloodSharedAvgMs,
    peerSharedAvgMs,
    bloodAllAvgMs,
    peerAllAvgMs,
    bloodSuccesses: bloodOkCount,
    competitorSuccesses: peerOkCount,
    bloodOkCount,
    peerOkCount,
    sharedCount,
    totalCount,
    bloodTotalExternalRpcCalls,
    avgSpeedup,
    speedupRatio,
    deltaMs,
    winner,
  };
}

export function formatBenchmarkProof(
  rows: readonly BenchmarkRowResult[],
  competitorLabel: string,
): string {
  const safeCompetitor = sanitizeCompetitorLabel(competitorLabel);
  const summary = computeBenchmarkSummary(rows);
  const lines: string[] = [
    `Blood RPC vs ${safeCompetitor} (Solana Mainnet)`,
  ];

  if (rows.length === 0) {
    lines.push("No benchmark results recorded.");
  } else {
    for (const row of rows) {
      const bloodRpcCount =
        typeof row.blood.bloodRpcCalls === "number" && Number.isFinite(row.blood.bloodRpcCalls)
          ? Math.max(0, Math.round(row.blood.bloodRpcCalls))
          : 0;
      const bloodSource = row.blood.bloodSource?.trim() || "blood-rpc";
      const safeEdgeColo = row.blood.edgeColo ? sanitizeText(row.blood.edgeColo, 16) : "";
      const edgePart = safeEdgeColo ? `, ${safeEdgeColo} edge` : "";
      const bloodText = row.blood.ok
        ? `${Math.round(row.blood.ms)}ms (${bloodSource}${edgePart}, ${bloodRpcCount} RPC)`
        : `${sanitizeText(row.blood.error || "Failed", 60)} (${Math.round(row.blood.ms)}ms)`;

      const compText = row.competitor.ok
        ? `${Math.round(row.competitor.ms)}ms`
        : sanitizeText(row.competitor.error || "Failed", 60);

      const speedupSuffix =
        row.speedup !== null && Number.isFinite(row.speedup) ? ` [${row.speedup}x]` : "";

      lines.push(
        `- ${row.method}: Blood ${bloodText} vs ${safeCompetitor} ${compText}${speedupSuffix}`,
      );
    }

    const total = rows.length;
    const sharedTag =
      summary.sharedCount > 0 && summary.sharedCount < total
        ? ` (${summary.sharedCount} shared)`
        : "";
    const bloodSummary =
      summary.bloodAvgMs !== null
        ? `Blood avg ${summary.bloodAvgMs}ms (${summary.bloodOkCount}/${total} ok, ${summary.bloodTotalExternalRpcCalls} RPC)`
        : `Blood ${summary.bloodOkCount}/${total} ok (${summary.bloodTotalExternalRpcCalls} RPC)`;

    const compSummary =
      summary.competitorAvgMs !== null
        ? `${safeCompetitor} avg ${summary.competitorAvgMs}ms (${summary.peerOkCount}/${total} ok)`
        : `${safeCompetitor} ${summary.peerOkCount}/${total} ok`;

    const speedupPart =
      summary.speedupRatio !== null ? ` | Avg speedup: ${summary.speedupRatio}x` : "";

    lines.push(`Summary${sharedTag}: ${bloodSummary} vs ${compSummary}${speedupPart}`);
  }

  lines.push(`Endpoint: ${MEASURED_BLOOD_ENDPOINT} | Live test: https://bloodclient.app/rpc`);
  return lines.join("\n");
}

function estimateBase64Bytes(b64: string): number {
  const clean = b64.replace(/\s+/g, "");
  if (!clean) return 0;
  let padding = 0;
  if (clean.endsWith("==")) padding = 2;
  else if (clean.endsWith("=")) padding = 1;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

function formatSolBalance(lamports: number): string {
  const sol = lamports / LAMPORTS_PER_SOL;
  if (sol <= 0) return "0 SOL";
  if (sol >= 1_000) return `${formatDecimal(sol, 1)} SOL`;
  if (sol >= 1) return `${formatDecimal(sol, 2)} SOL`;
  if (sol >= 0.0001) return `${sol.toFixed(4)} SOL`;
  return "<0.0001 SOL";
}

function summarizeRpcResult(method: string, result: unknown): string | null {
  switch (method) {
    case "getSlot": {
      if (typeof result === "number" && Number.isFinite(result) && result >= 0) {
        return `Slot ${formatInt(Math.floor(result))}`;
      }
      return null;
    }

    case "getLatestBlockhash": {
      const val = isPlainObject(result) && isPlainObject(result.value) ? result.value : result;
      if (isPlainObject(val) && typeof val.blockhash === "string" && val.blockhash.length > 0) {
        const hash = val.blockhash;
        return hash.length > 12 ? `${hash.slice(0, 6)}...${hash.slice(-4)}` : hash;
      }
      return null;
    }

    case "getBalance": {
      const lamports =
        typeof result === "number"
          ? result
          : isPlainObject(result) && typeof result.value === "number"
            ? result.value
            : null;
      if (lamports !== null && Number.isFinite(lamports) && lamports >= 0) {
        return formatSolBalance(lamports);
      }
      return null;
    }

    case "getTokenAccountsByOwner": {
      const items = Array.isArray(result)
        ? result
        : isPlainObject(result) && Array.isArray(result.value)
          ? result.value
          : null;
      if (items !== null) {
        return `${formatInt(items.length)} ${items.length === 1 ? "token acct" : "token accts"}`;
      }
      return null;
    }

    case "getPriorityFeeEstimate": {
      if (!isPlainObject(result)) return null;
      const levels = isPlainObject(result.priorityFeeLevels) ? result.priorityFeeLevels : null;
      const fee =
        typeof levels?.medium === "number" && Number.isFinite(levels.medium)
          ? levels.medium
          : typeof result.priorityFeeEstimate === "number" &&
              Number.isFinite(result.priorityFeeEstimate)
            ? result.priorityFeeEstimate
            : null;
      if (fee !== null && fee >= 0) {
        return `${formatInt(Math.round(fee))} µL/CU`;
      }
      return null;
    }

    case "getRecentPrioritizationFees": {
      if (!Array.isArray(result)) return null;
      const fees: number[] = [];
      for (const item of result) {
        if (
          isPlainObject(item) &&
          typeof item.prioritizationFee === "number" &&
          Number.isFinite(item.prioritizationFee) &&
          item.prioritizationFee >= 0
        ) {
          fees.push(item.prioritizationFee);
        }
      }
      if (fees.length === 0) {
        return `${formatInt(result.length)} ${result.length === 1 ? "slot" : "slots"}`;
      }
      fees.sort((a, b) => a - b);
      const median = fees[Math.floor((fees.length - 1) / 2)];
      return `${formatInt(Math.round(median))} µL/CU (${formatInt(result.length)} slots)`;
    }

    case "getAccountInfo": {
      if (!isPlainObject(result) || !("value" in result)) return null;
      if (result.value === null) return "Account not found";
      if (!isPlainObject(result.value)) return null;
      const space =
        typeof result.value.space === "number" &&
        Number.isFinite(result.value.space) &&
        result.value.space >= 0
          ? Math.floor(result.value.space)
          : Array.isArray(result.value.data) && typeof result.value.data[0] === "string"
            ? estimateBase64Bytes(result.value.data[0])
            : null;
      if (space !== null) {
        return `${formatInt(space)} bytes`;
      }
      if (typeof result.value.lamports === "number" && Number.isFinite(result.value.lamports)) {
        return formatSolBalance(result.value.lamports);
      }
      return null;
    }

    default:
      return null;
  }
}

function parseHeaderString(headers: Headers | undefined, name: string): string | null {
  if (!headers || typeof headers.get !== "function") return null;
  const raw = headers.get(name);
  if (raw === null) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseHeaderInt(headers: Headers | undefined, name: string): number | null {
  const raw = parseHeaderString(headers, name);
  if (raw === null) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

export function parseHeaderFloat(headers: Headers | undefined, name: string): number | null {
  const raw = parseHeaderString(headers, name);
  if (raw === null) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100) / 100;
}

function formatJsonRpcError(rawError: unknown): string {
  if (typeof rawError === "string") {
    return sanitizeText(rawError) || "RPC error";
  }
  if (isPlainObject(rawError)) {
    const msg = typeof rawError.message === "string" ? sanitizeText(rawError.message) : "";
    if (msg) return msg;
    if (typeof rawError.code === "number" && Number.isFinite(rawError.code)) {
      return `RPC error ${rawError.code}`;
    }
  }
  return "RPC error";
}

async function readJsonPayload(
  res: Response,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  try {
    if (typeof res.text === "function") {
      const rawText = await res.text();
      if (!rawText.trim()) {
        return { ok: false, error: "Empty response body" };
      }
      try {
        return { ok: true, data: JSON.parse(rawText) };
      } catch {
        return { ok: false, error: "Invalid JSON response" };
      }
    }
    if (typeof res.json === "function") {
      return { ok: true, data: await res.json() };
    }
    return { ok: false, error: "Unreadable response body" };
  } catch {
    return { ok: false, error: "Failed to read response" };
  }
}

async function drainResponseQuietly(res: Response): Promise<void> {
  try {
    if (typeof res.text === "function") {
      await res.text();
    } else if (res.body && typeof res.body.cancel === "function") {
      await res.body.cancel();
    }
  } catch {
    // Ignore body drain errors on non-2xx responses.
  }
}

function createMergedAbortController(
  timeoutMs: number,
  outerSignal?: AbortSignal,
): {
  signal: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;

  const onOuterAbort = () => {
    controller.abort(outerSignal?.reason);
  };

  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason);
    } else {
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error("Request timed out"));
  }, timeoutMs);

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (outerSignal) {
        outerSignal.removeEventListener("abort", onOuterAbort);
      }
    },
  };
}

export async function executeRpcCall(opts: {
  url: string;
  method: string;
  params: unknown[];
  requestId: number;
  isBlood: boolean;
  outerSignal?: AbortSignal;
  timeoutMs?: number;
}): Promise<BenchmarkSideResult> {
  const startedAt = performance.now();
  const merged = createMergedAbortController(opts.timeoutMs ?? CALL_TIMEOUT_MS, opts.outerSignal);

  const bloodDefaults = opts.isBlood
    ? {
        bloodSource: null,
        bloodRpcCalls: null,
        serverLatencyMs: null,
        edgeCache: null,
        edgeColo: null,
        originLatencyMs: null,
      }
    : {};

  try {
    const res = await fetch(opts.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: opts.requestId,
        method: opts.method,
        params: opts.params,
      }),
      cache: "no-store",
      signal: merged.signal,
    });

    const bloodHeaders = opts.isBlood
      ? {
          bloodSource: parseHeaderString(res.headers, "x-blood-source"),
          bloodRpcCalls: parseHeaderInt(res.headers, "x-blood-rpc-calls"),
          serverLatencyMs: parseHeaderFloat(res.headers, "x-blood-latency-ms"),
          edgeCache: parseHeaderString(res.headers, "x-blood-edge-cache"),
          edgeColo: parseHeaderString(res.headers, "x-blood-edge-colo"),
          originLatencyMs: parseHeaderFloat(res.headers, "x-blood-origin-ms"),
        }
      : {};

    if (res.status === 429) {
      await drainResponseQuietly(res);
      return {
        ok: false,
        ms: Math.max(1, Math.round(performance.now() - startedAt)),
        httpStatus: 429,
        error: "429 Rate Limited",
        ...bloodHeaders,
        summary: null,
      };
    }

    if (res.status === 401 || res.status === 403) {
      await drainResponseQuietly(res);
      return {
        ok: false,
        ms: Math.max(1, Math.round(performance.now() - startedAt)),
        httpStatus: res.status,
        error: "403 Blocked / Key Required",
        ...bloodHeaders,
        summary: null,
      };
    }

    const parsed = await readJsonPayload(res);
    const elapsedMs = Math.max(1, Math.round(performance.now() - startedAt));

    if (!res.ok) {
      let rpcMsg = "";
      if (parsed.ok && isPlainObject(parsed.data) && parsed.data.error != null) {
        rpcMsg = formatJsonRpcError(parsed.data.error);
      }
      const error = rpcMsg ? `HTTP ${res.status}: ${rpcMsg}` : `HTTP ${res.status}`;
      return {
        ok: false,
        ms: elapsedMs,
        httpStatus: res.status,
        error,
        ...bloodHeaders,
        summary: null,
      };
    }

    if (!parsed.ok) {
      return {
        ok: false,
        ms: elapsedMs,
        httpStatus: res.status,
        error: parsed.error,
        ...bloodHeaders,
        summary: null,
      };
    }

    if (!isPlainObject(parsed.data)) {
      return {
        ok: false,
        ms: elapsedMs,
        httpStatus: res.status,
        error: "Invalid JSON-RPC response",
        ...bloodHeaders,
        summary: null,
      };
    }

    if (parsed.data.error != null) {
      return {
        ok: false,
        ms: elapsedMs,
        httpStatus: res.status,
        error: formatJsonRpcError(parsed.data.error),
        ...bloodHeaders,
        summary: null,
      };
    }

    if (!("result" in parsed.data)) {
      return {
        ok: false,
        ms: elapsedMs,
        httpStatus: res.status,
        error: "Missing JSON-RPC result",
        ...bloodHeaders,
        summary: null,
      };
    }

    return {
      ok: true,
      ms: elapsedMs,
      httpStatus: res.status,
      error: null,
      ...bloodHeaders,
      summary: summarizeRpcResult(opts.method, parsed.data.result),
    };
  } catch (err) {
    const elapsedMs = Math.max(1, Math.round(performance.now() - startedAt));

    if (merged.didTimeout()) {
      return {
        ok: false,
        ms: elapsedMs,
        httpStatus: null,
        error: "Timeout (8s)",
        ...bloodDefaults,
        summary: null,
      };
    }

    if (opts.outerSignal?.aborted) {
      return {
        ok: false,
        ms: elapsedMs,
        httpStatus: null,
        error: "Aborted",
        ...bloodDefaults,
        summary: null,
      };
    }

    const error =
      err instanceof TypeError || !opts.isBlood
        ? "CORS / Unreachable"
        : sanitizeText(err instanceof Error ? err.message : "Network error") || "CORS / Unreachable";

    return {
      ok: false,
      ms: elapsedMs,
      httpStatus: null,
      error,
      ...bloodDefaults,
      summary: null,
    };
  } finally {
    merged.cleanup();
  }
}

export async function runRpcBenchmark(opts: {
  competitorUrl: string;
  bloodEndpoint?: string;
  signal?: AbortSignal;
  onPhase?: (phase: BenchmarkPhase) => void;
  onSide?: (
    side: BenchmarkSide,
    result: BenchmarkSideResult,
    partialRow: BenchmarkPartialRow,
    index: number,
    total: number,
  ) => void;
  onRow?: (row: BenchmarkRowResult, index: number, total: number) => void;
}): Promise<BenchmarkRowResult[]> {
  const customBloodEndpoint =
    typeof opts.bloodEndpoint === "string" && opts.bloodEndpoint.trim().length > 0
      ? opts.bloodEndpoint.trim()
      : null;
  let activeBloodEndpoint = customBloodEndpoint ?? MEASURED_BLOOD_ENDPOINT;
  const allowFallback =
    customBloodEndpoint === null && activeBloodEndpoint !== FALLBACK_BLOOD_RPC_ENDPOINT;
  const total = BENCHMARK_CASES.length;
  const results: BenchmarkRowResult[] = [];

  if (opts.signal?.aborted) {
    return results;
  }

  // Symmetric 1-ping keep-alive warm-up so both endpoints are measured equally on warm sockets.
  opts.onPhase?.("warmup");
  const [bloodWarmup] = await Promise.all([
    executeRpcCall({
      url: activeBloodEndpoint,
      method: BENCHMARK_WARMUP_METHOD,
      params: [],
      requestId: 0,
      isBlood: true,
      outerSignal: opts.signal,
      timeoutMs: WARMUP_TIMEOUT_MS,
    }),
    executeRpcCall({
      url: opts.competitorUrl,
      method: BENCHMARK_WARMUP_METHOD,
      params: [],
      requestId: 0,
      isBlood: false,
      outerSignal: opts.signal,
      timeoutMs: WARMUP_TIMEOUT_MS,
    }),
  ]);

  if (opts.signal?.aborted) {
    return results;
  }

  if (
    allowFallback &&
    !bloodWarmup.ok &&
    bloodWarmup.httpStatus === null &&
    bloodWarmup.error !== "Aborted" &&
    !opts.signal?.aborted
  ) {
    activeBloodEndpoint = FALLBACK_BLOOD_RPC_ENDPOINT;
  }

  opts.onPhase?.("racing");

  for (let i = 0; i < total; i++) {
    if (opts.signal?.aborted) break;

    const item = BENCHMARK_CASES[i];
    const compMethod = item.competitorMethod ?? item.method;
    const compParams = item.competitorParams ?? item.bloodParams;

    let bloodResult: BenchmarkSideResult | null = null;
    let competitorResult: BenchmarkSideResult | null = null;

    const buildPartialRow = (): BenchmarkPartialRow => ({
      id: item.id,
      label: item.label,
      method: item.method,
      detail: item.detail,
      blood: bloodResult,
      competitor: competitorResult,
      speedup:
        bloodResult &&
        competitorResult &&
        bloodResult.ok &&
        competitorResult.ok &&
        bloodResult.ms > 0
          ? Math.round((competitorResult.ms / bloodResult.ms) * 10) / 10
          : null,
    });

    const bloodTask = (async (): Promise<BenchmarkSideResult> => {
      let res = await executeRpcCall({
        url: activeBloodEndpoint,
        method: item.method,
        params: item.bloodParams,
        requestId: i * 2 + 1,
        isBlood: true,
        outerSignal: opts.signal,
      });

      if (
        allowFallback &&
        activeBloodEndpoint !== FALLBACK_BLOOD_RPC_ENDPOINT &&
        i === 0 &&
        !res.ok &&
        res.httpStatus === null &&
        res.error !== "Aborted" &&
        !opts.signal?.aborted
      ) {
        activeBloodEndpoint = FALLBACK_BLOOD_RPC_ENDPOINT;
        res = await executeRpcCall({
          url: activeBloodEndpoint,
          method: item.method,
          params: item.bloodParams,
          requestId: i * 2 + 1,
          isBlood: true,
          outerSignal: opts.signal,
        });
      }

      if (!opts.signal?.aborted) {
        bloodResult = res;
        opts.onSide?.("blood", res, buildPartialRow(), i, total);
      }
      return res;
    })();

    const competitorTask = (async (): Promise<BenchmarkSideResult> => {
      const res = await executeRpcCall({
        url: opts.competitorUrl,
        method: compMethod,
        params: compParams,
        requestId: i * 2 + 2,
        isBlood: false,
        outerSignal: opts.signal,
      });

      if (!opts.signal?.aborted) {
        competitorResult = res;
        opts.onSide?.("competitor", res, buildPartialRow(), i, total);
      }
      return res;
    })();

    const [blood, competitor] = await Promise.all([bloodTask, competitorTask]);

    if (opts.signal?.aborted) break;

    const speedup =
      blood.ok && competitor.ok && blood.ms > 0
        ? Math.round((competitor.ms / blood.ms) * 10) / 10
        : null;

    const row: BenchmarkRowResult = {
      id: item.id,
      label: item.label,
      method: item.method,
      detail: item.detail,
      blood,
      competitor,
      speedup,
    };

    results.push(row);
    opts.onRow?.(row, i, total);
  }

  return results;
}
