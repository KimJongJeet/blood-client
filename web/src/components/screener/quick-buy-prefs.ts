// Pure Quick Buy configuration helpers (safe to test directly in Node without browser globals).

export type QuickBuyFeeTier = "auto" | "fast" | "turbo" | "ultra";

export const QUICK_BUY_FEE_TIERS: readonly QuickBuyFeeTier[] = [
  "auto",
  "fast",
  "turbo",
  "ultra",
] as const;

export interface LiveFeeTiers {
  fast?: number;
  turbo?: number;
  ultra?: number;
}

export interface QuickBuyConfig {
  /** Amount of SOL spent per quick buy click. */
  solAmount: number;
  /** Slippage tolerance in basis points (e.g. 300 = 3%, 500 = 5%). */
  slippageBps: number;
  /** Priority fee tier resolved against the Blood SVM 0-RPC fee oracle. */
  priorityTier: QuickBuyFeeTier;
}

export const QUICK_BUY_KEY = "blood.screener.quickBuy";
export const DEFAULT_QUICK_BUY: QuickBuyConfig = {
  solAmount: 0.5,
  slippageBps: 500,
  priorityTier: "auto",
};
export const QUICK_BUY_PRESETS = [0.1, 0.25, 0.5, 1, 2, 5] as const;
export const QUICK_BUY_SLIPPAGES = [100, 300, 500, 1000, 1500] as const;

export const MIN_QUICK_SOL = 0.001;
export const MAX_QUICK_SOL = 1_000;
export const MIN_SLIPPAGE_BPS = 50;
export const MAX_SLIPPAGE_BPS = 5_000;

function isQuickBuyFeeTier(value: unknown): value is QuickBuyFeeTier {
  return value === "auto" || value === "fast" || value === "turbo" || value === "ultra";
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Parses user-typed SOL amount safely, clamping invalid or out-of-range inputs to null. */
export function parseQuickSol(raw: string): number | null {
  const cleaned = raw.trim().replace(",", ".");
  if (!/^\d*(?:\.\d*)?$/.test(cleaned) || cleaned === "" || cleaned === ".") return null;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n < MIN_QUICK_SOL || n > MAX_QUICK_SOL) return null;
  return Math.round(n * 1_000_000) / 1_000_000;
}

/** Validates a stored JSON payload into a safe QuickBuyConfig. */
export function sanitizeQuickBuyConfig(raw: unknown): QuickBuyConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_QUICK_BUY };
  const record = raw as Record<string, unknown>;
  const sol =
    typeof record.solAmount === "number" &&
    Number.isFinite(record.solAmount) &&
    record.solAmount >= MIN_QUICK_SOL &&
    record.solAmount <= MAX_QUICK_SOL
      ? Math.round(record.solAmount * 1_000_000) / 1_000_000
      : DEFAULT_QUICK_BUY.solAmount;
  const bps =
    typeof record.slippageBps === "number" &&
    Number.isFinite(record.slippageBps) &&
    record.slippageBps >= MIN_SLIPPAGE_BPS &&
    record.slippageBps <= MAX_SLIPPAGE_BPS
      ? Math.round(record.slippageBps)
      : DEFAULT_QUICK_BUY.slippageBps;
  const priorityTier: QuickBuyFeeTier = isQuickBuyFeeTier(record.priorityTier)
    ? record.priorityTier
    : DEFAULT_QUICK_BUY.priorityTier;
  return { solAmount: sol, slippageBps: bps, priorityTier };
}

/** Resolves a Quick Buy fee tier to a clamped microLamports/CU value using live Blood SVM tiers when available. */
export function resolveQuickBuyFeeMicroLamports(
  tier: QuickBuyFeeTier,
  tiers?: LiveFeeTiers | null,
): number {
  switch (tier) {
    case "fast":
      return clamp(Math.max(finiteOr(tiers?.fast, 150_000), 50_000), 1_000, 8_000_000);
    case "turbo":
      return clamp(Math.max(finiteOr(tiers?.turbo, 300_000), 150_000), 1_000, 12_000_000);
    case "ultra":
      return clamp(Math.max(finiteOr(tiers?.ultra, 1_000_000), 500_000), 1_000, 15_000_000);
    case "auto":
    default:
      return clamp(Math.max(finiteOr(tiers?.fast, 100_000), 25_000), 1_000, 5_000_000);
  }
}

/** Compact label for priority fee rates in microLamports/CU (e.g. `2.4k`, `150k`, `1.2M`). */
export function formatFeeMicroLamports(uL: number): string {
  if (!Number.isFinite(uL) || uL <= 0) return "0";
  if (uL < 1_000) return String(Math.round(uL));
  if (uL < 999_500) {
    const k = uL / 1_000;
    const rounded = k >= 100 ? Math.round(k) : Math.round(k * 10) / 10;
    return `${rounded}k`;
  }
  const m = uL / 1_000_000;
  const rounded = m >= 100 ? Math.round(m) : Math.round(m * 10) / 10;
  return `${rounded}M`;
}

/** Formats priority fee cost in SOL for a standard 200,000 CU swap transaction (e.g. `0.00003 SOL`). */
export function formatFeeSol(uL: number): string {
  if (!Number.isFinite(uL) || uL <= 0) return "0 SOL";
  const sol = (uL * 200_000) / 1e15;
  if (sol < 0.000001) return "<0.000001 SOL";
  const digits = sol >= 0.01 ? 4 : sol >= 0.0001 ? 5 : 6;
  const formatted = sol.toFixed(digits).replace(/\.?0+$/, "");
  return `${formatted} SOL`;
}

/** Compact label for Quick Buy buttons (e.g. `0.5`, `0.25`, `1`, `2.5`). */
export function formatQuickSol(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "0";
  if (amount >= 100) return String(Math.round(amount));
  return Number(amount.toPrecision(4)).toString();
}
