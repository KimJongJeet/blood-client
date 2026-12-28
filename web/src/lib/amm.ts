import { PublicKey, SystemProgram, TransactionInstruction, type AccountMeta } from "@solana/web3.js";

export * from "./curve.ts";

// How to talk to the AMM. The program is written in Blood and lies in amm/; its tests use this file, so what the site
// sends and what the program expects cannot drift apart.

export const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ASSOCIATED = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const WSOL = new PublicKey("So11111111111111111111111111111111111111112");
/** The program, the same on every chain. */
export const PROGRAM = new PublicKey("PLafnwrJGwLXdytfQE37dTrVnjRii9gbGUkt88ioFqm");
/** Whose the quarter of every fee is that does not stay in the pool. */
export const HOUSE = new PublicKey("87Ef24NgfZrKUJRPB7vtTk1wLsnHWumh4Ekx6RbcWPPs");

export const POOL_LEN = 216;
export const MINT_LEN = 82;
const MAGIC = 0x4d4d_414d_5341_4c50n;
export interface Side {
  mint: PublicKey;
  vault: PublicKey;
  has: bigint;
  owes: bigint;
}

export interface Pool {
  address: PublicKey;
  fee: number;
  a: Side;
  b: Side;
  sharesMint: PublicKey;
  /** All shares, the locked ones as well. */
  shares: bigint;
}

/** A mint and the token program it belongs to. */
export interface MintOf {
  mint: PublicKey;
  program: PublicKey;
}

/** Reads a pool out of its account, or null if there is none in it. */
export function readPool(address: PublicKey, data: Uint8Array): Pool | null {
  if (data.length !== POOL_LEN) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const number = (at: number) => view.getBigUint64(at, true);
  const key = (at: number) => new PublicKey(data.subarray(at, at + 32));
  if (number(0) !== MAGIC) return null;
  return {
    address,
    fee: view.getUint16(8, true),
    a: { mint: key(16), vault: key(80), has: number(176), owes: number(192) },
    b: { mint: key(48), vault: key(112), has: number(184), owes: number(200) },
    sharesMint: key(144),
    shares: number(208),
  };
}

/** The address that signs for a pool: it owns the vaults and mints the shares, and only the program can use it. */
export const authorityOf = (pool: PublicKey, program: PublicKey) => PublicKey.findProgramAddressSync([pool.toBytes()], program)[0];

export const accountOf = (owner: PublicKey, { mint, program }: MintOf) =>
  PublicKey.findProgramAddressSync([owner.toBytes(), program.toBytes(), mint.toBytes()], ASSOCIATED)[0];

type Kind = "read" | "write" | "sign" | "pay";
const meta = (pubkey: PublicKey, kind: Kind): AccountMeta => ({
  pubkey,
  isSigner: kind === "sign" || kind === "pay",
  isWritable: kind === "write" || kind === "pay",
});

/** A tag and the numbers behind it, each 64 bits, the low byte first. */
function data(tag: number, ...numbers: bigint[]): Buffer {
  const bytes = Buffer.alloc(1 + numbers.length * 8, tag);
  // The Buffer of browsers does not know how to write 64 bits.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  numbers.forEach((n, i) => view.setBigUint64(1 + i * 8, n, true));
  return bytes;
}

// What the token programs are asked for. Only these few, so no library is needed for them.

/** Makes the token account of an owner if there is none yet. */
export function makeAccount(payer: PublicKey, owner: PublicKey, of: MintOf): TransactionInstruction {
  return new TransactionInstruction({
    programId: ASSOCIATED,
    keys: [
      meta(payer, "pay"),
      meta(accountOf(owner, of), "write"),
      meta(owner, "read"),
      meta(of.mint, "read"),
      meta(SystemProgram.programId, "read"),
      meta(of.program, "read"),
    ],
    data: Buffer.from([1]),
  });
}

export const SOL: MintOf = { mint: WSOL, program: TOKEN };

/** Turns SOL into a token for the length of a transaction. */
export function wrap(user: PublicKey, lamports: bigint): TransactionInstruction[] {
  const account = accountOf(user, SOL);
  return [
    makeAccount(user, user, SOL),
    SystemProgram.transfer({ fromPubkey: user, toPubkey: account, lamports }),
    new TransactionInstruction({ programId: TOKEN, keys: [meta(account, "write")], data: Buffer.from([17]) }),
  ];
}

/** And back: closes the account, everything in it comes back as SOL. */
export function unwrap(user: PublicKey): TransactionInstruction {
  return new TransactionInstruction({
    programId: TOKEN,
    keys: [meta(accountOf(user, SOL), "write"), meta(user, "write"), meta(user, "sign")],
    data: Buffer.from([9]),
  });
}

export interface Opening {
  program: PublicKey;
  payer: PublicKey;
  /** Two fresh keys, which sign as well: the pool's account and the mint of its shares. */
  pool: PublicKey;
  sharesMint: PublicKey;
  a: MintOf;
  b: MintOf;
  fee: number;
  /** What the two new accounts have to hold to stay. */
  rent: { pool: number; mint: number };
}

/** Everything that opens an empty pool. The first deposit sets its price. */
export function openPool({ program, payer, pool, sharesMint, a, b, fee, rent }: Opening): TransactionInstruction[] {
  const authority = authorityOf(pool, program);
  const make = (address: PublicKey, space: number, lamports: number, owner: PublicKey) =>
    SystemProgram.createAccount({ fromPubkey: payer, newAccountPubkey: address, space, lamports, programId: owner });
  const tag = Buffer.alloc(3);
  tag.writeUInt16LE(fee, 1);
  return [
    make(pool, POOL_LEN, rent.pool, program),
    make(sharesMint, MINT_LEN, rent.mint, TOKEN),
    new TransactionInstruction({
      programId: TOKEN,
      keys: [meta(sharesMint, "write")],
      // InitializeMint2: nine decimals, the pool's authority mints, nobody can freeze.
      data: Buffer.concat([Buffer.from([20, 9]), authority.toBuffer(), Buffer.from([0])]),
    }),
    makeAccount(payer, authority, a),
    makeAccount(payer, authority, b),
    new TransactionInstruction({
      programId: program,
      keys: [
        meta(pool, "pay"),
        meta(authority, "read"),
        meta(a.mint, "read"),
        meta(b.mint, "read"),
        meta(accountOf(authority, a), "read"),
        meta(accountOf(authority, b), "read"),
        meta(sharesMint, "read"),
      ],
      data: tag,
    }),
  ];
}

export interface Filling {
  program: PublicKey;
  user: PublicKey;
  pool: Pick<Pool, "address" | "sharesMint"> & { a: Pick<Side, "vault">; b: Pick<Side, "vault"> };
  a: MintOf;
  b: MintOf;
}

const fillingKeys = ({ program, user, pool, a, b }: Filling): AccountMeta[] => [
  meta(pool.address, "write"),
  meta(authorityOf(pool.address, program), "read"),
  meta(user, "sign"),
  meta(accountOf(user, a), "write"),
  meta(accountOf(user, b), "write"),
  meta(accountOf(user, { mint: pool.sharesMint, program: TOKEN }), "write"),
  meta(pool.a.vault, "write"),
  meta(pool.b.vault, "write"),
  meta(a.mint, "read"),
  meta(b.mint, "read"),
  meta(pool.sharesMint, "write"),
  meta(TOKEN, "read"),
  meta(TOKEN_2022, "read"),
];

export const deposit = (of: Filling, mostA: bigint, mostB: bigint, leastShares: bigint) =>
  new TransactionInstruction({ programId: of.program, keys: fillingKeys(of), data: data(1, mostA, mostB, leastShares) });

export const withdraw = (of: Filling, shares: bigint, leastA: bigint, leastB: bigint) =>
  new TransactionInstruction({ programId: of.program, keys: fillingKeys(of), data: data(2, shares, leastA, leastB) });

export interface Swapping {
  program: PublicKey;
  user: PublicKey;
  pool: PublicKey;
  from: MintOf & { vault: PublicKey };
  to: MintOf & { vault: PublicKey };
}

export const swap = ({ program, user, pool, from, to }: Swapping, amount: bigint, least: bigint) =>
  new TransactionInstruction({
    programId: program,
    keys: [
      meta(pool, "write"),
      meta(authorityOf(pool, program), "read"),
      meta(user, "sign"),
      meta(accountOf(user, from), "write"),
      meta(accountOf(user, to), "write"),
      meta(from.vault, "write"),
      meta(to.vault, "write"),
      meta(from.mint, "read"),
      meta(to.mint, "read"),
      meta(from.program, "read"),
      meta(to.program, "read"),
    ],
    data: data(3, amount, least),
  });

/** Sends the house its part. Its token accounts have to exist. */
export const collect = (program: PublicKey, pool: Pool, a: MintOf, b: MintOf) =>
  new TransactionInstruction({
    programId: program,
    keys: [
      meta(pool.address, "write"),
      meta(authorityOf(pool.address, program), "read"),
      meta(accountOf(HOUSE, a), "write"),
      meta(accountOf(HOUSE, b), "write"),
      meta(pool.a.vault, "write"),
      meta(pool.b.vault, "write"),
      meta(a.mint, "read"),
      meta(b.mint, "read"),
      meta(TOKEN, "read"),
      meta(TOKEN_2022, "read"),
    ],
    data: data(4),
  });
