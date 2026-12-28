import amm from "./amm.json";

// The pool in the docs: SOL and USDC at a fee of 1%, before and after one swap of 10 SOL. `amm/amm.sh figures` runs the
// built program to make it.

export const FEE = 100;
export const SOL = { symbol: "SOL", decimals: 9, has: amm.pool.before.a };
export const USDC = { symbol: "USDC", decimals: 6, has: amm.pool.before.b };
/** The books after the swap, as the formulas take them. */
export const BOOKS = { a: { has: BigInt(amm.pool.after.a) }, b: { has: BigInt(amm.pool.after.b) }, shares: BigInt(amm.pool.after.shares) };

/** A whole number with commas, however long. */
export const whole = (n: bigint | string | number) => BigInt(n).toLocaleString("en-US");

/** The smallest units of a token as an amount, all its digits. */
export function amount(n: bigint | string, decimals: number): string {
  const unit = 10n ** BigInt(decimals);
  const [value, rest] = [BigInt(n) / unit, BigInt(n) % unit];
  const digits = String(rest).padStart(decimals, "0").replace(/0+$/, "");
  return whole(value) + (digits && `.${digits}`);
}
