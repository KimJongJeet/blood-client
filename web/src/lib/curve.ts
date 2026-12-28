// The formulas of amm/curve.blood, to show a visitor beforehand what the program will do. No Solana library in here:
// a page that only shows figures does not have to load one.

/** Shares of the first deposit that nobody gets. */
export const LOCKED = 1_000n;
/** A fee is counted in hundredths of a percent, 1,000 is the most a pool can take. */
export const FEE_MAX = 1_000;
const WHOLE = 10_000n;
const U64_MAX = (1n << 64n) - 1n;

/** The books of a pool, as far as a formula needs them. */
export interface Books {
  a: { has: bigint };
  b: { has: bigint };
  /** All shares, the locked ones as well. */
  shares: bigint;
}

export interface Trade {
  out: bigint;
  fee: bigint;
}

/** What a swap would pay out, or null if the pool cannot do it. */
export function trade(amount: bigint, hasIn: bigint, hasOut: bigint, fee: number): Trade | null {
  if (amount <= 0n || hasIn === 0n || hasOut === 0n) return null;
  const kept = up(amount * BigInt(fee), WHOLE);
  const paid = amount - kept;
  if (paid <= 0n || hasIn + amount > U64_MAX) return null;
  const out = (hasOut * paid) / (hasIn + paid);
  return out > 0n ? { out, fee: kept } : null;
}

export interface Stake {
  a: bigint;
  b: bigint;
  shares: bigint;
}

/** What a deposit of at most these amounts would take and give. */
export function stake(mostA: bigint, mostB: bigint, pool: Books): Stake | null {
  if (mostA <= 0n || mostB <= 0n) return null;
  if (pool.shares === 0n) {
    const shares = root(mostA * mostB) - LOCKED;
    return shares > 0n ? { a: mostA, b: mostB, shares } : null;
  }
  const [byA, byB] = [(mostA * pool.shares) / pool.a.has, (mostB * pool.shares) / pool.b.has];
  const shares = byA < byB ? byA : byB;
  if (shares <= 0n) return null;
  return { a: up(shares * pool.a.has, pool.shares), b: up(shares * pool.b.has, pool.shares), shares };
}

/** What shares would be paid out as. */
export function worth(shares: bigint, pool: Books): { a: bigint; b: bigint } {
  if (pool.shares === 0n) return { a: 0n, b: 0n };
  return { a: (shares * pool.a.has) / pool.shares, b: (shares * pool.b.has) / pool.shares };
}

const up = (n: bigint, by: bigint) => (n + by - 1n) / by;

/** The whole part of a square root, by Newton's method. */
export function root(n: bigint): bigint {
  if (n < 2n) return n;
  let x = 1n << BigInt((n.toString(2).length + 1) >> 1);
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
}

/** What the program answers when it refuses, in the words of the site. */
export const FAULTS: Record<number, string> = {
  1: "The program did not understand the request.",
  2: "An account is missing.",
  3: "A signature is missing.",
  4: "This is not a pool.",
  5: "One of these tokens cannot be in a pool: it charges on transfers or its owner can take it back.",
  6: "A vault of the pool is not as it should be.",
  7: "The pool's shares are not as they should be.",
  8: "The fee has to be between 0.01% and 10%.",
  9: "An account does not belong to this pool.",
  10: "The amount is too small.",
  11: "The price moved. Try again or allow more slippage.",
  12: "The amount is too large for this pool.",
  13: "The pool does not hold enough.",
  14: "Another program refused.",
};
