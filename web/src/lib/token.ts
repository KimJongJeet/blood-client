// Tokens, pools and amounts, as the pages show them.

export interface Token {
  mint: string;
  symbol: string;
  name: string;
  /** Where its picture is, at this site and nowhere else. The pages have it by the mint. */
  image: string | null;
  decimals: number;
  /** Whether it belongs to Token-2022, the newer of the two token programs. */
  newer: boolean;
  /** In dollars. */
  price: number | null;
}

/** A token and how much of it a wallet has, in the token's smallest units. */
export interface Held extends Token {
  amount: string;
  /** The pool that this is a share of, if it is one. */
  pool?: string;
}

export interface PoolSide extends Token {
  vault: string;
  has: string;
}

export interface PoolView {
  address: string;
  /** Set where this is what the pool had up to a minute ago: good enough to look at, but no price to swap at. */
  old?: true;
  /** In hundredths of a percent. */
  fee: number;
  a: PoolSide;
  b: PoolSide;
  sharesMint: string;
  shares: string;
}

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** "1.25" with 9 decimals is 1,250,000,000 units. What is no number is nothing. */
export function toUnits(text: string, decimals: number): bigint {
  const [, whole, part = ""] = /^(\d*)\.?(\d*)$/.exec(text.trim()) ?? [];
  if (whole === undefined) return 0n;
  return BigInt((whole || "0") + part.slice(0, decimals).padEnd(decimals, "0"));
}

/** Every digit of an amount, without the zeros nobody needs. */
export function fromUnits(units: bigint, decimals: number): string {
  const digits = units.toString().padStart(decimals + 1, "0");
  const at = digits.length - decimals;
  const part = digits.slice(at).replace(/0+$/, "");
  return digits.slice(0, at) + (part && `.${part}`);
}

export const toNumber = (units: bigint | string, decimals: number) => Number(units) / 10 ** decimals;

const SMALL = "₀₁₂₃₄₅₆₇₈₉";

/** An amount as short as it can still be read: 1,234.57, 0.0042, 0.0₅42. */
export function nice(n: number): string {
  if (!Number.isFinite(n)) return "…";
  const size = Math.abs(n);
  if (size === 0) return "0";
  if (size >= 1e9) return n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 2 });
  if (size >= 1) return n.toLocaleString("en-US", { maximumFractionDigits: size >= 10_000 ? 0 : size >= 100 ? 2 : 4 });
  const zeros = Math.floor(-Math.log10(size));
  if (zeros < 4) return n.toLocaleString("en-US", { maximumSignificantDigits: 4 });
  const rest = Math.round(size * 10 ** (zeros + 4)).toString().replace(/0+$/, "");
  return `0.0${[...String(zeros)].map((d) => SMALL[Number(d)]).join("")}${rest}`;
}

/** The same where room is short: 163.3M. */
export const brief = (n: number) => (n >= 1e5 ? n.toLocaleString("en-US", { notation: "compact", maximumSignificantDigits: 4 }) : nice(n));

export function dollars(n: number): string {
  if (n > 0 && n < 0.01) return "<$0.01";
  return `$${n.toLocaleString("en-US", n >= 1e6 ? { notation: "compact", maximumFractionDigits: 2 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export const percent = (share: number) => `${(share * 100).toLocaleString("en-US", { maximumFractionDigits: share < 0.001 ? 3 : 2 })}%`;

/** The dollars in a pool. One known price is enough: both sides are worth the same. */
export function worthOf({ a, b }: PoolView): number | null {
  const [inA, inB] = [a, b].map((side) => (side.price === null ? null : side.price * toNumber(side.has, side.decimals)));
  if (inA !== null && inB !== null) return inA + inB;
  const known = inA ?? inB;
  return known === null ? null : known * 2;
}
