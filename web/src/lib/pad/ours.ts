import { book, type Raw } from "../book.ts";
import { FEES } from "../pump-trade.ts";
import { HOUSE, OUR_SHARE } from "./terms.ts";

// What makes a coin one of ours: the account that splits its creator's fee gives our wallet its part, and nobody can change that
// any more. The chain says so itself, there is no list of ours that somebody would have to believe.

/** Where the account of a split has what. Each who shares takes 34 bytes: a wallet, and then its part. */
const AT = { mint: 11, opener: 43, locked: 75, count: 76, first: 80, part: 32, each: 34 };
const KIND = "d84a0900388c5d4b";

export interface Split {
  mint: string;
  /** Who has made the coin and opened its split. */
  opener: string;
  /** Pump.fun lets nobody change it any more. */
  locked: boolean;
  /** In hundredths of a percent. */
  shares: { to: string; share: number }[];
}

/** Null for an account that is no split. */
export function readSplit(raw: Raw | null | undefined): Split | null {
  if (raw?.owner !== FEES.toBase58()) return null;
  const { kind, size, flag, key, u16, u32 } = book(raw);
  const count = u32(AT.count);
  if (kind !== KIND || size < AT.first + count * AT.each) return null;
  const shares = Array.from({ length: count }, (_, i) => AT.first + i * AT.each).map((at) => ({ to: key(at).toBase58(), share: u16(at + AT.part) }));
  return { mint: key(AT.mint).toBase58(), opener: key(AT.opener).toBase58(), locked: flag(AT.locked), shares };
}

/** Whether a coin is ours: its split is there for good, and our wallet stands first in it with at least its part. */
export const isOurs = (split: Split | null): split is Split => Boolean(split?.locked && split.shares[0]?.to === HOUSE && split.shares[0].share >= OUR_SHARE);

/** Finds the splits that name our wallet first and are locked, among all that there are. "2" is how base58 writes a one. */
export const FINDS_OURS = [{ memcmp: { offset: AT.first, bytes: HOUSE } }, { memcmp: { offset: AT.locked, bytes: "2" } }];
