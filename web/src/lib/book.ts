import { PublicKey } from "@solana/web3.js";
import { TOKEN_2022 } from "./amm.ts";
import type { Tax } from "./pump.ts";

// Reads numbers and keys out of the accounts of programs, at the places that their own descriptions name.

/** An account as it comes from the chain. */
export interface Raw {
  owner: string;
  data: Uint8Array;
}

/**
 * Asks for many accounts at once, so that they are all of the same moment. Of those in `still`, which hardly ever change,
 * an older one will do. Null is an account that is not there, and undefined one that nobody can read right now.
 */
export type Get = (keys: PublicKey[], still?: PublicKey[]) => Promise<(Raw | null | undefined)[]>;

/** Thrown where an account that cannot be read right now would have to be known. It says nothing about what is there. */
export const unread = () => new Error("The accounts cannot be read right now");

/** An older account is shorter: what it lacks counts as zero, as it does for the programs. */
export function book({ data }: Pick<Raw, "data">) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const has = (to: number) => to <= data.length;
  const u64 = (at: number) => (has(at + 8) ? view.getBigUint64(at, true) : 0n);
  const u128 = (at: number) => u64(at) + (u64(at + 8) << 64n);
  const key = (at: number) => (has(at + 32) ? new PublicKey(data.subarray(at, at + 32)) : PublicKey.default);
  return {
    kind: Buffer.from(data.subarray(0, 8)).toString("hex"),
    size: data.length,
    u8: (at: number) => data[at] ?? 0,
    u16: (at: number) => (has(at + 2) ? view.getUint16(at, true) : 0),
    u32: (at: number) => (has(at + 4) ? view.getUint32(at, true) : 0),
    /** With a sign, as is the longer one below. */
    i32: (at: number) => (has(at + 4) ? view.getInt32(at, true) : 0),
    u64,
    u128,
    i128: (at: number) => BigInt.asIntN(128, u128(at)),
    flag: (at: number) => data[at] === 1,
    key,
    /** All that are set, of so many in a row. */
    keys: (at: number, count: number) => Array.from({ length: count }, (_, i) => key(at + i * 32)).filter((one) => !one.equals(PublicKey.default)),
  };
}

export type Book = ReturnType<typeof book>;

/** What a token of the newer program keeps of a transfer: its first extension that says so, with the rate of this epoch. */
export function taxOf(mint: Raw, epoch: bigint): Tax | null {
  if (mint.owner !== TOKEN_2022.toBase58()) return null;
  const { u16, u64, size } = book(mint);
  for (let at = 166; at + 4 <= size && u16(at) !== 0; at += 4 + u16(at + 2)) {
    if (u16(at) !== 1) continue;
    // Two keys and what was kept so far, then the old rate and the new one, each with the epoch it starts in.
    const old = at + 4 + 72;
    const now = epoch >= u64(old + 18) ? old + 18 : old;
    return u16(now + 16) ? { rate: u16(now + 16), most: String(u64(now + 8)) } : null;
  }
  return null;
}
