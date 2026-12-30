import { type AddressLookupTableAccount, PublicKey, type TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";

// Two ways to write a transaction down. The newest, version 1, takes 4,096 bytes and names every account in full; the
// library can only read it. Version 0 takes 1,232 bytes and points at a table of addresses on the chain.

/** What a transaction may use, and what it pays on top for its place. */
export interface Budget {
  /** Compute units. */
  units: number;
  /** Lamports, for all of it. */
  tip: bigint;
}

export const V1_BYTES = 4096;
export const V0_BYTES = 1232;
/** A version 1 transaction names no more accounts and holds no more steps than this. */
const V1_MOST = 64;
/** The first byte of one. */
const V1 = 0x81;

const TIP = 0b11;
const UNITS = 0b100;
/** How many bytes of accounts and programs it may load. Without it none, and the most is 64 MiB. */
const LOADS = 0b1000;
const MOST_LOADED = 64 * 1024 * 1024;

/** The accounts in the order a message wants them: who pays, who else signs, what is written, what is read. */
function order(payer: PublicKey, instructions: readonly TransactionInstruction[]) {
  const seen = new Map<string, { key: PublicKey; signs: boolean; writes: boolean }>();
  const see = (key: PublicKey, signs: boolean, writes: boolean) => {
    const at = key.toBase58();
    const one = seen.get(at);
    if (one) [one.signs, one.writes] = [one.signs || signs, one.writes || writes];
    else seen.set(at, { key, signs, writes });
  };
  see(payer, true, true);
  for (const { programId, keys } of instructions) {
    for (const { pubkey, isSigner, isWritable } of keys) see(pubkey, isSigner, isWritable);
    see(programId, false, false);
  }
  const rank = ({ signs, writes }: { signs: boolean; writes: boolean }) => (signs ? 0 : 2) + (writes ? 0 : 1);
  return [...seen.values()].toSorted((a, b) => rank(a) - rank(b));
}

/** A version 1 message: what everybody signs. The signatures go behind it, 64 bytes each, in the order of its first accounts. */
export function messageV1(payer: PublicKey, blockhash: string, instructions: readonly TransactionInstruction[], { units, tip }: Budget): Uint8Array {
  const accounts = order(payer, instructions);
  if (accounts.length > V1_MOST || instructions.length > V1_MOST) throw new RangeError("Too many accounts");
  const index = new Map(accounts.map(({ key }, i) => [key.toBase58(), i]));
  const signers = accounts.filter(({ signs }) => signs);
  const place = (key: PublicKey) => index.get(key.toBase58())!;

  const parts: (Uint8Array | number[])[] = [
    [V1, signers.length, signers.filter(({ writes }) => !writes).length, accounts.filter(({ signs, writes }) => !signs && !writes).length],
    [TIP | UNITS | LOADS, 0, 0, 0],
    new PublicKey(blockhash).toBytes(),
    [instructions.length, accounts.length],
    ...accounts.map(({ key }) => key.toBytes()),
  ];
  const budget = new DataView(new ArrayBuffer(16));
  budget.setBigUint64(0, tip, true);
  budget.setUint32(8, units, true);
  budget.setUint32(12, MOST_LOADED, true);
  parts.push(new Uint8Array(budget.buffer));
  for (const { programId, keys, data } of instructions) parts.push([place(programId), keys.length, data.length & 255, data.length >> 8]);
  for (const { keys, data } of instructions) parts.push(keys.map(({ pubkey }) => place(pubkey)), data);
  return join(parts);
}

/** The whole transaction. `signatures` are in the order of the message's first accounts; where one is missing, zeros stand in. */
export function transactionV1(message: Uint8Array, signatures: readonly (Uint8Array | null)[] = []): Uint8Array {
  return join([message, ...Array.from({ length: message[1] }, (_, i) => signatures[i] ?? new Uint8Array(64))]);
}

/** Whether these are the bytes of a transaction of version 1. */
export const isLarge = (bytes: Uint8Array): boolean => bytes[0] === V1;

/** A transaction out of its bytes, of either version, so that it can be signed like any other. */
export function open(bytes: Uint8Array): VersionedTransaction {
  const made = VersionedTransaction.deserialize(bytes);
  if (!isLarge(bytes)) return made;
  // What everybody signs stands in front of the signatures.
  const message = bytes.slice(0, bytes.length - 64 * made.signatures.length);
  made.message.serialize = () => message;
  return made;
}

/** And back into its bytes. */
export const close = (made: VersionedTransaction): Uint8Array => ((made.version as number | "legacy") === 1 ? transactionV1(made.message.serialize(), made.signatures) : made.serialize());

function join(parts: readonly (Uint8Array | readonly number[])[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

/** A version 0 message. */
export const messageV0 = (payer: PublicKey, blockhash: string, instructions: TransactionInstruction[], tables: AddressLookupTableAccount[]) =>
  new TransactionMessage({ payerKey: payer, recentBlockhash: blockhash, instructions }).compileToV0Message(tables);
