// Pure Quick Buy configuration helpers (safe to test directly in Node without browser globals).

export interface QuickBuyConfig {
  /** Amount of SOL spent per quick buy click. */
  solAmount: number;
  /** Slippage tolerance in basis points (e.g. 300 = 3%, 500 = 5%). */
  slippageBps: number;
}

export const QUICK_BUY_KEY = "blood.screener.quickBuy";
export const DEFAULT_QUICK_BUY: QuickBuyConfig = { solAmount: 0.5, slippageBps: 500 };
export const QUICK_BUY_PRESETS = [0.1, 0.25, 0.5, 1, 2, 5] as const;
export const QUICK_BUY_SLIPPAGES = [100, 300, 500, 1000, 1500] as const;

export const MIN_QUICK_SOL = 0.001;
export const MAX_QUICK_SOL = 1_000;
export const MIN_SLIPPAGE_BPS = 50;
export const MAX_SLIPPAGE_BPS = 5_000;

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
  return { solAmount: sol, slippageBps: bps };
}

/** Compact label for Quick Buy buttons (e.g. `0.5`, `0.25`, `1`, `2.5`). */
export function formatQuickSol(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "0";
  if (amount >= 100) return String(Math.round(amount));
  return Number(amount.toPrecision(4)).toString();
}
