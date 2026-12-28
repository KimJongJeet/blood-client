import type { Market } from "./market.ts";
import { isAddress, list, record, whole } from "./market-read.ts";
import type { Maker } from "./more-read.ts";
import { readCoins } from "./ours-read.ts";

// Pure creator launch-history parsing and merging shared between `/api/maker/[wallet]` and `node --test`.
// Keeps zero server-only or Solana SDK imports so tests can execute this module directly.

/** Maximum number of creator coins returned for creator history cards. */
export const MAKER_COINS_MAX = 8;

/** Pump.fun program address on Solana mainnet. */
export const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";

/** 8-byte Anchor discriminator for pump.fun `BondingCurve` (`sha256("account:BondingCurve")[0..8]`). */
export const PUMP_CURVE_TAG = Uint8Array.from([0x17, 0xb7, 0xf8, 0x37, 0x60, 0xd8, 0xac, 0x60]);

/** Base58 encoding of `PUMP_CURVE_TAG` (`17b7f83760d8ac60`). */
export const PUMP_CURVE_TAG_B58 = "4y6pru6YvC7";

/** 8-byte Anchor instruction discriminators for pump.fun `create` and `create_v2`. */
const CREATE_V1_TAG = Uint8Array.from([0x18, 0x1e, 0xc8, 0x28, 0x05, 0x1c, 0x07, 0x77]);
const CREATE_V2_TAG = Uint8Array.from([0xd6, 0x90, 0x4c, 0xec, 0x5f, 0x8b, 0x31, 0xb4]);

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_MAP = new Map<string, bigint>([...BASE58].map((ch, idx) => [ch, BigInt(idx)]));
const MAX_IX_DATA_CHARS = 2_048;

export type ChainMakerCounts = {
  made: number;
  bonded: number;
  week?: number;
};

export type CreatedMint = {
  mint: string;
  /** Unix timestamp in seconds from `blockTime`, or 0 when unavailable. */
  at: number;
  /** True when discovered via a legacy `create` (v1) instruction whose `user` signer (account 7) matched the wallet. */
  legacyUser: boolean;
};

function cleanCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function dedupeCoins(coins: readonly Market[]): Market[] {
  const seen = new Set<string>();
  const out: Market[] = [];
  for (const coin of coins) {
    if (!coin || !isAddress(coin.mint) || seen.has(coin.mint)) continue;
    seen.add(coin.mint);
    out.push(coin);
  }
  return out;
}

function bytesEqualAt(haystack: Uint8Array, offset: number, needle: Uint8Array): boolean {
  if (offset < 0 || haystack.length < offset + needle.length) return false;
  for (let i = 0; i < needle.length; i++) {
    if (haystack[offset + i] !== needle[i]) return false;
  }
  return true;
}

function isAllZero(bytes: Uint8Array, offset: number, length: number): boolean {
  if (bytes.length < offset + length) return false;
  for (let i = 0; i < length; i++) {
    if (bytes[offset + i] !== 0) return false;
  }
  return true;
}

/** Decodes a base58 string into bytes, returning null on invalid characters or oversized input. */
export function decodeBase58(input: string): Uint8Array | null {
  if (!input || input.length > MAX_IX_DATA_CHARS) return null;
  let value = 0n;
  for (let i = 0; i < input.length; i++) {
    const digit = BASE58_MAP.get(input[i]);
    if (digit === undefined) return null;
    value = value * 58n + digit;
  }
  const bytes: number[] = [];
  while (value > 0n) {
    bytes.push(Number(value & 0xffn));
    value >>= 8n;
  }
  bytes.reverse();
  let leadingZeros = 0;
  while (leadingZeros < input.length && input[leadingZeros] === "1") leadingZeros++;
  const out = new Uint8Array(leadingZeros + bytes.length);
  out.set(bytes, leadingZeros);
  return out;
}

/** Parses Blood node `/market/maker/<wallet>` JSON into a sanitized `Maker` record, reusing `readCoins` for `rows`. */
export function readOurMaker(answer: unknown): Maker | null {
  const parsed = readCoins(answer);
  if (!parsed) return null;
  const raw = record(answer);
  const rawMade = whole(raw.made);
  const rawBonded = whole(raw.bonded);
  const rawWeek = whole(raw.week);
  if (rawMade === null && rawBonded === null && rawWeek === null) return null;

  const unique = dedupeCoins(parsed.coins.map((one) => one.market));
  const made = Math.max(rawMade ?? 0, unique.length);
  const bonded = Math.min(rawBonded ?? 0, made);
  const week = Math.min(rawWeek ?? 0, made);
  return { made, bonded, week, coins: unique.slice(0, MAKER_COINS_MAX) };
}

/** Counts total on-chain `BondingCurve` slices and how many have completed/bonded (`slice[0] !== 0`). */
export function countChainCurves(slices: readonly Uint8Array[]): { made: number; bonded: number } {
  let made = 0;
  let bonded = 0;
  for (const slice of slices) {
    made++;
    if (slice.length >= 1 && slice[0] !== 0) bonded++;
  }
  return { made, bonded };
}

/** Merges Blood node creator history with on-chain lifetime curve counts, enforcing `bonded <= made` and unique coins (up to 8). */
export function mergeMaker(ours: Maker | null, chain: ChainMakerCounts | null): Maker {
  const unique = ours ? dedupeCoins(ours.coins) : [];
  const made = Math.max(cleanCount(ours?.made), cleanCount(chain?.made), unique.length);
  const bonded = Math.min(Math.max(cleanCount(ours?.bonded), cleanCount(chain?.bonded)), made);
  const week = Math.min(Math.max(cleanCount(ours?.week), cleanCount(chain?.week)), made);
  return { made, bonded, week, coins: unique.slice(0, MAKER_COINS_MAX) };
}

/** Extracts unique pump.fun `create` / `create_v2` mints from `getTransactionsForAddress` (`encoding: "jsonParsed"`) entries. */
export function readCreatedMintsFromTxs(txs: unknown, wallet: string, limit = 200): CreatedMint[] {
  const byMint = new Map<string, CreatedMint>();
  for (const item of list(txs)) {
    const tx = record(item);
    const meta = record(tx.meta);
    if (meta.err !== null && meta.err !== undefined) continue;
    const message = record(record(tx.transaction).message);
    const topIxs = list(message.instructions);
    const innerIxs = list(meta.innerInstructions).flatMap((group) => list(record(group).instructions));
    const at = whole(tx.blockTime) ?? 0;

    for (const rawIx of [...topIxs, ...innerIxs]) {
      const ix = record(rawIx);
      if (ix.programId !== PUMP_PROGRAM || typeof ix.data !== "string") continue;
      const decoded = decodeBase58(ix.data);
      if (!decoded || decoded.length < 8) continue;
      const isV1 = bytesEqualAt(decoded, 0, CREATE_V1_TAG);
      const isV2 = !isV1 && bytesEqualAt(decoded, 0, CREATE_V2_TAG);
      if (!isV1 && !isV2) continue;

      const accounts = list(ix.accounts);
      const mint = accounts[0];
      if (!isAddress(mint)) continue;
      const legacyUser = isV1 && accounts[7] === wallet;

      const existing = byMint.get(mint);
      if (!existing) {
        if (byMint.size >= limit) continue;
        byMint.set(mint, { mint, at, legacyUser });
      } else {
        if (at > 0 && (existing.at === 0 || at < existing.at)) existing.at = at;
        if (legacyUser) existing.legacyUser = true;
      }
    }
  }
  return [...byMint.values()];
}

/** Validates an on-chain pump.fun `BondingCurve` account prefix (81+ bytes, or 49 bytes for legacy curves) and returns its 1-byte `complete` slice. */
export function extractCurveCompleteSlice(
  accountBytes: Uint8Array,
  creatorBytes: Uint8Array,
  allowLegacy = false,
): Uint8Array | null {
  if (creatorBytes.length !== 32 || accountBytes.length < 49) return null;
  if (!bytesEqualAt(accountBytes, 0, PUMP_CURVE_TAG)) return null;
  if (accountBytes.length >= 81) {
    const matchesCreator = bytesEqualAt(accountBytes, 49, creatorBytes);
    const legacyZeroCreator = allowLegacy && isAllZero(accountBytes, 49, 32);
    if (!matchesCreator && !legacyZeroCreator) return null;
  } else if (!allowLegacy) {
    return null;
  }
  return accountBytes.subarray(48, 49);
}
