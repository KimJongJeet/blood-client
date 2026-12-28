import type { Bank } from "@/lib/bank-types";

/** Digits behind the point that an amount deserves. */
export const digits = (n: number) => (n >= 1000 ? 0 : n >= 100 ? 1 : n >= 1 ? 2 : 3);

export const amount = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: digits(n) });

/** For a column: amounts of one size all get the same number of digits. */
export const listed = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: digits(n), maximumFractionDigits: digits(n) });

export const COMPACT = { notation: "compact", maximumFractionDigits: 2 } as const;

export const coins = (n: number) => n.toLocaleString("en-US", COMPACT);

export const dollars = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: n >= 100 ? 0 : 2 });

/** The name of the pair's coin behind an amount. Nothing before the launch: a zero needs no unit. */
export const unit = (bank: Bank | null) => (bank?.coin ? ` ${bank.coin.quote}` : "");

/** The coin's symbol the way traders write it. */
export const ticker = (bank: Bank | null) => (bank?.coin ? `$${bank.coin.symbol}` : "");

/** A day of the ledger, counted from 1970 in UTC. */
export const dayName = (day: number, long = false) =>
  new Date(day * 86_400_000).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", ...(long && { weekday: "long" }) });
