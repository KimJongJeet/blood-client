import { type AccountMeta, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { accountOf, makeAccount, type MintOf, TOKEN, TOKEN_2022, unwrap, WSOL, wrap } from "./amm.ts";
import type { Kind, Venue, VenueSide } from "./venue.ts";

// How to swap in a pool of Raydium, Meteora or Orca: one instruction to the program that the pool belongs to.

export const RAYDIUM = new PublicKey("675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8");
export const CPMM = new PublicKey("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
export const CLMM = new PublicKey("CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK");
export const DAMM = new PublicKey("cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG");
export const DLMM = new PublicKey("LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo");
export const ORCA = new PublicKey("whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc");
const MEMO = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
/** The addresses that sign for all pools of a program. What is in these pools belongs to them. In the others it is the pool itself. */
export const SIGNS = {
  raydium: new PublicKey("5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1"),
  cpmm: new PublicKey("GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL"),
  damm: new PublicKey("HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC"),
};
const [DAMM_EVENTS, DLMM_EVENTS] = [DAMM, DLMM].map((program) => PublicKey.findProgramAddressSync([Buffer.from("__event_authority")], program)[0]);

const read = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
const write = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
const sign = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: true, isWritable: false });

/** The bytes an instruction is known by and two amounts of 64 bits, the low byte first, then what else it wants to be told. */
function data(tag: string, amount: bigint, least: bigint, rest: string): Buffer {
  const bytes = Buffer.concat([Buffer.from(tag, "hex"), Buffer.alloc(16), Buffer.from(rest, "hex")]);
  // The Buffer of browsers does not know how to write 64 bits.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setBigUint64(tag.length / 2, amount, true);
  view.setBigUint64(tag.length / 2 + 8, least, true);
  return bytes;
}

/** Everything that an instruction is made of. `a` and `b` stand in the pool's order, `into` and `outOf` in that of the swap. */
interface Parts {
  user: PublicKey;
  pool: PublicKey;
  a: Place;
  b: Place;
  into: Place;
  outOf: Place;
  more: PublicKey[];
  steps: PublicKey[];
}

interface Place extends MintOf {
  vault: PublicKey;
  /** The account that the user has for it. */
  mine: PublicKey;
}

const CALLS: Record<Kind, { program: PublicKey; tag: string; rest?: string | ((forward: boolean) => string); keys: (parts: Parts) => AccountMeta[] }> = {
  raydium: {
    program: RAYDIUM,
    tag: "10",
    keys: ({ user, pool, a, b, into, outOf }) => [read(TOKEN), write(pool), read(SIGNS.raydium), write(a.vault), write(b.vault), write(into.mine), write(outOf.mine), sign(user)],
  },
  cpmm: {
    program: CPMM,
    tag: "8fbe5adac41e33de",
    keys: ({ user, pool, into, outOf, more: [settings, prices] }) => [
      sign(user),
      read(SIGNS.cpmm),
      read(settings),
      write(pool),
      write(into.mine),
      write(outOf.mine),
      write(into.vault),
      write(outOf.vault),
      read(into.program),
      read(outOf.program),
      read(into.mint),
      read(outOf.mint),
      write(prices),
    ],
  },
  clmm: {
    program: CLMM,
    tag: "2b04ed0b1ac91e62",
    // The price may go anywhere, and the amount is that of what comes in.
    rest: `${"00".repeat(16)}01`,
    keys: ({ user, pool, into, outOf, more: [settings, prices], steps }) => [
      sign(user),
      read(settings),
      write(pool),
      write(into.mine),
      write(outOf.mine),
      write(into.vault),
      write(outOf.vault),
      write(prices),
      read(TOKEN),
      read(TOKEN_2022),
      read(MEMO),
      read(into.mint),
      read(outOf.mint),
      ...steps.map(write),
    ],
  },
  damm: {
    program: DAMM,
    tag: "f8c69e91e17587c8",
    keys: ({ user, pool, a, b, into, outOf }) => [
      read(SIGNS.damm),
      write(pool),
      write(into.mine),
      write(outOf.mine),
      write(a.vault),
      write(b.vault),
      read(a.mint),
      read(b.mint),
      sign(user),
      read(a.program),
      read(b.program),
      // Nobody brought the swap here, which is said with the program's own address.
      read(DAMM),
      read(DAMM_EVENTS),
      read(DAMM),
    ],
  },
  dlmm: {
    program: DLMM,
    tag: "414b3f4ceb5b5b88",
    // Its tokens need nobody else for a transfer.
    rest: "00000000",
    keys: ({ user, pool, a, b, into, outOf, more: [prices], steps }) => [
      write(pool),
      // The program's own address stands for what is not there: a second map of the bins, and here again somebody who brought the swap.
      read(DLMM),
      write(a.vault),
      write(b.vault),
      write(into.mine),
      write(outOf.mine),
      read(a.mint),
      read(b.mint),
      write(prices),
      read(DLMM),
      sign(user),
      read(a.program),
      read(b.program),
      read(MEMO),
      read(DLMM_EVENTS),
      read(DLMM),
      ...steps.map(write),
    ],
  },
  orca: {
    program: ORCA,
    tag: "2b04ed0b1ac91e62",
    // The price may go anywhere, the amount is that of what comes in, then which way it goes, and that no other accounts follow.
    rest: (forward) => `${"00".repeat(16)}01${forward ? "01" : "00"}00`,
    keys: ({ user, pool, a, b, more: [fees], steps }) => [
      read(a.program),
      read(b.program),
      read(MEMO),
      sign(user),
      write(pool),
      read(a.mint),
      read(b.mint),
      write(a.mine),
      write(a.vault),
      write(b.mine),
      write(b.vault),
      // It wants three parts in any case. At the very end of the prices the last one stands for those that there cannot be.
      ...[0, 1, 2].map((i) => write(steps[Math.min(i, steps.length - 1)])),
      write(fees),
      read(ORCA),
    ],
  },
};

/** The most work that a swap needs which goes through so many turns: on mainnet 27 of them took 301,081 units at Raydium, and
 *  40 of them 260,425 at Meteora. */
export const workOf = (turns: number) => 80_000 + 10_000 * turns;

export interface VenueOrder {
  venue: Venue;
  /** Whether it swaps a into b. */
  forward: boolean;
  amount: bigint;
  least: bigint;
}

function venueSides(user: PublicKey, venue: Venue, forward: boolean): { a: Place; b: Place; into: Place; outOf: Place } {
  const place = ({ mint, newer, vault }: VenueSide): Place => {
    const of = { mint: new PublicKey(mint), program: newer ? TOKEN_2022 : TOKEN };
    return { ...of, vault: new PublicKey(vault), mine: accountOf(user, of) };
  };
  const [a, b] = [place(venue.a), place(venue.b)];
  const [into, outOf] = forward ? [a, b] : [b, a];
  return { a, b, into, outOf };
}

/** The output account creation and swap instruction for a venue pool, without WSOL wrap or unwrap. */
export function venueCore(user: PublicKey, { venue, forward, amount, least }: VenueOrder): TransactionInstruction[] {
  const { a, b, into, outOf } = venueSides(user, venue, forward);
  const { program, tag, rest = "", keys } = CALLS[venue.kind];
  const [more, steps] = [venue.more, venue.steps[forward ? 0 : 1]].map((list) => list.map((one) => new PublicKey(one)));
  const swap = new TransactionInstruction({
    programId: program,
    keys: keys({ user, pool: new PublicKey(venue.address), a, b, into, outOf, more, steps }),
    data: data(tag, amount, least, typeof rest === "string" ? rest : rest(forward)),
  });
  return [makeAccount(user, user, outOf), swap];
}

/** Everything that swaps in a pool, from the token accounts that it needs to the SOL that comes back. */
export function venueSwap(user: PublicKey, order: VenueOrder): TransactionInstruction[] {
  const { into, outOf } = venueSides(user, order.venue, order.forward);
  return [
    ...(into.mint.equals(WSOL) ? wrap(user, order.amount) : []),
    ...venueCore(user, order),
    ...(into.mint.equals(WSOL) || outOf.mint.equals(WSOL) ? [unwrap(user)] : []),
  ];
}
