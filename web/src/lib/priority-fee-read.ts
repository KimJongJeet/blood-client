// Pure priority-fee oracle types, tier resolution, clamping, and SOL math.
// Kept free of `server-only`, browser globals, and `@solana/web3.js` so Node tests and client/server code import it directly.

export type PriorityFeeTier = "auto" | "fast" | "turbo" | "ultra";

export const PRIORITY_FEE_TIERS: readonly PriorityFeeTier[] = [
  "auto",
  "fast",
  "turbo",
  "ultra",
] as const;

export const DEFAULT_PRIORITY_TIER: PriorityFeeTier = "auto";
export const MIN_PRIORITY_FEE_UL = 1_000;
export const MAX_PRIORITY_FEE_UL = 15_000_000;
export const DEFAULT_PRIORITY_FEE_UL = 100_000;
export const DEFAULT_COMPUTE_UNITS = 200_000;
export const PRIORITY_FEE_KEY = "blood.priorityFee.v1";

export interface PriorityFeeTierRule {
  readonly floor: number;
  readonly cap: number;
  readonly fallback: number;
  readonly oracleField: "fast" | "turbo" | "ultra";
  readonly percentile: "p75" | "p90" | "p99";
  readonly label: string;
}

/**
 * Per-tier priority fee floors and caps (microLamports per CU).
 * Floors ensure swaps land reliably even during quiet mainnet slots.
 */
export const PRIORITY_FEE_TIER_RULES: Readonly<Record<PriorityFeeTier, PriorityFeeTierRule>> = {
  auto: {
    floor: 25_000,
    cap: 5_000_000,
    fallback: DEFAULT_PRIORITY_FEE_UL,
    oracleField: "fast",
    percentile: "p75",
    label: "Auto",
  },
  fast: {
    floor: 50_000,
    cap: 8_000_000,
    fallback: DEFAULT_PRIORITY_FEE_UL,
    oracleField: "fast",
    percentile: "p75",
    label: "Fast",
  },
  turbo: {
    floor: 150_000,
    cap: 12_000_000,
    fallback: 150_000,
    oracleField: "turbo",
    percentile: "p90",
    label: "Turbo",
  },
  ultra: {
    floor: 500_000,
    cap: 15_000_000,
    fallback: 500_000,
    oracleField: "ultra",
    percentile: "p99",
    label: "Ultra",
  },
} as const;

export interface PriorityFeeOracle {
  at: number | null;
  slot: number;
  window: number;
  samples: number;
  source: "blood-svm" | "rpc-fallback";
  min: number;
  economy: number;
  standard: number;
  fast: number;
  turbo: number;
  ultra: number;
  max: number;
}

export type PriorityFeeOracleLike = Partial<
  Pick<PriorityFeeOracle, "economy" | "standard" | "fast" | "turbo" | "ultra">
>;

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonNegInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) ? rounded : null;
}

function toUnixMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value > 1e12 ? Math.round(value) : Math.round(value * 1_000);
}

function readTierQuote(entry: unknown): number | null {
  const direct = asNonNegInt(entry);
  if (direct !== null) return direct;
  if (isRecord(entry)) {
    return asNonNegInt(entry.microLamportsPerCu);
  }
  return null;
}

/** Validates any unknown value into a safe `PriorityFeeTier`, defaulting to `"auto"`. */
export function sanitizePriorityTier(raw: unknown): PriorityFeeTier {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (
      normalized === "auto" ||
      normalized === "fast" ||
      normalized === "turbo" ||
      normalized === "ultra"
    ) {
      return normalized;
    }
  }
  return DEFAULT_PRIORITY_TIER;
}

/** Parses a persisted localStorage value (plain tier string or JSON `{ tier }`) safely. */
export function parseStoredPriorityFeeTier(raw: string | null | undefined): PriorityFeeTier {
  if (typeof raw !== "string") return DEFAULT_PRIORITY_TIER;
  const trimmed = raw.trim();
  if (!trimmed) return DEFAULT_PRIORITY_TIER;
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isRecord(parsed)) return sanitizePriorityTier(parsed.tier);
    } catch {
      return DEFAULT_PRIORITY_TIER;
    }
  }
  return sanitizePriorityTier(trimmed);
}

/** Clamps a priority fee in microLamports/CU strictly into `[1_000, 15_000_000]`, falling back on non-finite input. */
export function clampPriorityFee(raw: unknown, fallback: number = DEFAULT_PRIORITY_FEE_UL): number {
  const safeFallback =
    typeof fallback === "number" && Number.isFinite(fallback)
      ? Math.min(MAX_PRIORITY_FEE_UL, Math.max(MIN_PRIORITY_FEE_UL, Math.round(fallback)))
      : DEFAULT_PRIORITY_FEE_UL;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return safeFallback;
  }
  return Math.min(MAX_PRIORITY_FEE_UL, Math.max(MIN_PRIORITY_FEE_UL, Math.round(raw)));
}

/**
 * Resolves the effective microLamports/CU for a priority fee tier using the live oracle snapshot.
 * Applies tier-specific floors for quiet slots and caps against spam spikes.
 */
export function resolveTierMicroLamports(
  tier: PriorityFeeTier,
  oracle?: PriorityFeeOracleLike | null,
): number {
  const safeTier = sanitizePriorityTier(tier);
  const rule = PRIORITY_FEE_TIER_RULES[safeTier];
  const raw = oracle ? oracle[rule.oracleField] : undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return clampPriorityFee(Math.min(rule.cap, Math.max(rule.floor, rule.fallback)));
  }
  return clampPriorityFee(Math.min(rule.cap, Math.max(rule.floor, Math.round(raw))));
}

/** Resolves effective microLamports/CU for all four tiers at once. */
export function resolveAllTierMicroLamports(
  oracle?: PriorityFeeOracleLike | null,
): Record<PriorityFeeTier, number> {
  return {
    auto: resolveTierMicroLamports("auto", oracle),
    fast: resolveTierMicroLamports("fast", oracle),
    turbo: resolveTierMicroLamports("turbo", oracle),
    ultra: resolveTierMicroLamports("ultra", oracle),
  };
}

/**
 * Converts microLamports per compute unit into total SOL for `units` compute units (default 200,000 CU).
 * 1 SOL = 1e9 lamports = 1e15 microLamports.
 */
export function microLamportsToSol(uL: number, units: number = DEFAULT_COMPUTE_UNITS): number {
  if (!Number.isFinite(uL) || uL <= 0 || !Number.isFinite(units) || units <= 0) return 0;
  return Number(((uL * units) / 1e15).toPrecision(12));
}

/** Formats a priority fee in microLamports/CU compactly (e.g. `2.4k`, `150k`, `1.2M`). */
export function formatFeeCompact(uL: number): string {
  if (!Number.isFinite(uL) || uL <= 0) return "0";
  if (uL >= 999_500) {
    const m = uL / 1_000_000;
    return `${Number(m.toFixed(1))}M`;
  }
  if (uL >= 1_000) {
    const k = uL / 1_000;
    if (k >= 100) return `${Math.round(k)}k`;
    return `${Number(k.toFixed(1))}k`;
  }
  return String(Math.round(uL));
}

/** Formats estimated priority fee in SOL compactly for UI labels (e.g. `0.00002 SOL`). */
export function formatFeeSol(uL: number, units: number = DEFAULT_COMPUTE_UNITS): string {
  const sol = microLamportsToSol(uL, units);
  if (sol <= 0) return "0 SOL";
  if (sol >= 0.01) return `${Number(sol.toFixed(4))} SOL`;
  if (sol >= 0.0001) return `${Number(sol.toFixed(5))} SOL`;
  return `${sol.toFixed(6).replace(/0+$/, "").replace(/\.$/, "")} SOL`;
}

/**
 * Parses a live response from `GET /api/fees` (`FeesOracleResponse`) or raw Blood SVM tiers into `PriorityFeeOracle`.
 * Returns `null` for malformed or error payloads so cached live data is never overwritten.
 */
export function parsePriorityFeeOracle(raw: unknown): PriorityFeeOracle | null {
  if (!isRecord(raw)) return null;

  const tiersObj = isRecord(raw.tiers) ? raw.tiers : raw;
  const standard = readTierQuote(tiersObj.standard);
  const fast = readTierQuote(tiersObj.fast);
  const turbo = readTierQuote(tiersObj.turbo);
  const ultra = readTierQuote(tiersObj.ultra);

  if (standard === null && fast === null && turbo === null && ultra === null) {
    return null;
  }

  const resolvedStandard = standard ?? fast ?? 0;
  const resolvedFast = fast ?? resolvedStandard;
  const resolvedTurbo = turbo ?? resolvedFast;
  const resolvedUltra = ultra ?? resolvedTurbo;
  const resolvedEconomy = readTierQuote(tiersObj.economy) ?? resolvedStandard;
  const resolvedMin = readTierQuote(tiersObj.min) ?? resolvedEconomy;
  const resolvedMax = readTierQuote(tiersObj.max) ?? resolvedUltra;

  return {
    at: toUnixMs(raw.at),
    slot: asNonNegInt(raw.slot) ?? 0,
    window: asNonNegInt(raw.window) ?? 0,
    samples: asNonNegInt(raw.samples) ?? 0,
    source: raw.source === "rpc-fallback" ? "rpc-fallback" : "blood-svm",
    min: resolvedMin,
    economy: resolvedEconomy,
    standard: resolvedStandard,
    fast: resolvedFast,
    turbo: resolvedTurbo,
    ultra: resolvedUltra,
    max: resolvedMax,
  };
}
