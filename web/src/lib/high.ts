import { age } from "./money.ts";

/** The most that all of a coin has been worth, in dollars, and for how many seconds back anybody knows it. Null is from its first trade on. */
export type High = { cap: number; back: number | null };

/** What it is called: the top of two days is no all-time high. */
export const nameOf = (high: High | null) => (high?.back ? `${age(high.back)} high` : "ATH");

/** The same while the coin is worth more than ever before. */
export const highNow = (high: High | null | undefined, cap: number | null | undefined): High | null => (high ? { ...high, cap: Math.max(high.cap, cap ?? 0) } : null);
