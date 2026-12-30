import { type AddressLookupTableAccount, ComputeBudgetProgram, PublicKey, SystemProgram, TransactionInstruction, VersionedTransaction } from "@solana/web3.js";
import { ASSOCIATED, makeAccount, type MintOf, TOKEN, TOKEN_2022, WSOL } from "../amm.ts";
import type { PumpCoin } from "../pump.ts";
import { emptiedBy } from "../pump-way.ts";
import { hopsIn, hopsOf, multiHop, pumpCore, read, wayCore, wrapsSol, write as writes } from "../pump-trade.ts";
import { messageV0, messageV1, transactionV1, V0_BYTES, V1_BYTES } from "./message.ts";
import type { Born } from "./pair-read.ts";
import { create, openSplit, type Pair, setSplit, type Share, splitOf, sweep, vaultOf } from "./pump.ts";
import { HOUSE, OUR_SHARE, WHOLE } from "./terms.ts";

// A whole launch: the coin, the split of its fees, and the first buy. If the wallet signs the newest kind of transaction, all of
// it is one, and either everything happens or nothing. If not, it takes as few as it can, all signed at once, and the split
// goes with the coin wherever there is room.

const MEMO = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

/** Steps that stay together. */
export interface Piece {
  steps: TransactionInstruction[];
  /** How many instructions run for them at the most, with all that the programs call themselves. */
  calls: number;
  /** How many token accounts of the wallet they change. */
  mine: number;
}

export interface Coin {
  mint: PublicKey;
  user: PublicKey;
  name: string;
  symbol: string;
  uri: string;
  born: Born;
  /** Who gets what is not ours of the fees. */
  rest: PublicKey;
}

/** A first buy. The way has the new coin first, and whatever it is paid with last. */
export interface FirstBuy {
  way: readonly PumpCoin[];
  amount: bigint;
  out: bigint;
  /** How many hundredths of a percent fewer coins may come: next to the coin, and on its own, when others can be faster. */
  slips: { beside: number; alone: number };
  /** What has to be done before to have something to pay with. One transaction each. */
  swaps: TransactionInstruction[][];
}

const tokenOf = ({ mint, newer }: { mint: string; newer: boolean }): MintOf => ({ mint: new PublicKey(mint), program: newer ? TOKEN_2022 : TOKEN });

/** Ours first, and all the rest to one address. */
export function sharesOf(rest: PublicKey): Share[] {
  const house = new PublicKey(HOUSE);
  return rest.equals(house) ? [{ to: house, share: WHOLE }] : [{ to: house, share: OUR_SHARE }, { to: rest, share: WHOLE - OUR_SHARE }];
}

/** The pair as pump.fun wants it when the coin is made. */
export const pairOf = ({ coin, named }: Born): Pair => ({ ...tokenOf(coin.quote), hops: hopsOf((coin.under ?? []).slice(0, named)) });

/** The coin, the split of its fees, and what the split needs in front if the coin is there already. */
function coinPieces({ mint, user, name, symbol, uri, born, rest }: Coin): Record<"made" | "split" | "late", Piece> {
  const pair = pairOf(born);
  const sol = pair.mint.equals(WSOL);
  return {
    made: { steps: [create({ mint, user, name, symbol, uri, fee: born.fee, pair }), openSplit(mint, user)], calls: sol ? 22 : 27, mine: 0 },
    split: { steps: [...(sol ? [] : [makeAccount(user, vaultOf(splitOf(mint)), pair)]), setSplit(mint, user, pair, sharesOf(rest))], calls: sol ? 4 : 14, mine: sol ? 0 : 1 },
    // Somebody may have traded in the meantime, and nothing can be split while something still waits on the curve.
    late: { steps: [sweep(user, mint, pair)], calls: 3, mine: 0 },
  };
}

/** What a token account keeps so that it may exist. All of it comes back when the account is closed. */
const KEEPS = 2_039_280n;

/** An account for SOL that is only there for one transaction, so that nobody's own is touched. */
async function purse(user: PublicKey, mint: PublicKey, lamports: bigint): Promise<{ address: PublicKey; open: TransactionInstruction[]; close: TransactionInstruction }> {
  const seed = mint.toBase58().slice(0, 32);
  const address = await PublicKey.createWithSeed(user, seed, TOKEN);
  return {
    address,
    open: [
      SystemProgram.createAccountWithSeed({ fromPubkey: user, basePubkey: user, seed, newAccountPubkey: address, lamports: Number(KEEPS + lamports), space: 165, programId: TOKEN }),
      new TransactionInstruction({ programId: TOKEN, keys: [writes(address), read(WSOL)], data: Buffer.concat([Buffer.from([18]), user.toBuffer()]) }),
    ],
    close: new TransactionInstruction({ programId: TOKEN, keys: [writes(address), writes(user), { pubkey: user, isSigner: true, isWritable: false }], data: Buffer.from([9]) }),
  };
}

/** The first buy itself, for no fewer coins than that. */
async function buyPiece(user: PublicKey, mint: PublicKey, { way, amount, out }: FirstBuy, slip: number): Promise<Piece> {
  const least = (out * BigInt(WHOLE - slip)) / BigInt(WHOLE) || 1n;
  const last = way[way.length - 1];
  const sol = last.quote.mint === WSOL.toBase58();
  // One for whoever has never traded there, and two for each curve that is sold out.
  const more = 1 + 2 * emptiedBy(way, amount);
  if (way.length === 1) return { steps: pumpCore(user, { coin: way[0], buys: true, amount, out, least }), calls: (sol ? 9 : 16) + more, mine: sol ? 1 : 2 };
  const through = 4 + 2 * way.length + more;
  if (!sol) return { steps: wayCore(user, way, { buys: true, amount, least }), calls: 10 + through, mine: 2 };
  // A pool takes SOL out of a token account, a curve out of the wallet itself, and wants to see such an account all the same.
  const { address, open, close } = await purse(user, mint, wrapsSol(way) ? amount : 0n);
  const order = { hops: hopsOf(way), buys: true, amount, least, sliceTo: new PublicKey(last.sliceTo), purse: address };
  return { steps: [makeAccount(user, user, { mint, program: TOKEN_2022 }), ...open, multiHop(user, order), close], calls: 5 + 2 + through + (wrapsSol(way) ? 0 : 1) + 1, mine: 1 };
}

const OWN = [SystemProgram.programId, TOKEN, TOKEN_2022, MEMO, ComputeBudgetProgram.programId];
/** One of somebody else's steps: a new token account takes five instructions, a swap through several coins two for each and two
 *  more for each that it sells out, and no other exchange takes more than ten. */
const callsOf = (step: TransactionInstruction): number =>
  step.programId.equals(ASSOCIATED) ? 5 : OWN.some((own) => own.equals(step.programId)) ? 1 : hopsIn(step) ? 5 + 4 * hopsIn(step) : 10;
const swapPiece = (steps: TransactionInstruction[]): Piece => ({ steps, calls: steps.reduce((sum, step) => sum + callsOf(step), 0), mine: 1 });

/** Says beside the coin what becomes of its fees, for everybody to read. */
const memoPiece = (words: string): Piece => ({ steps: [new TransactionInstruction({ programId: MEMO, keys: [], data: Buffer.from(words) })], calls: 1, mine: 0 });

/** How the transactions are written. */
export interface Paper {
  user: PublicKey;
  /** Whether the wallet signs version 1, the long one. */
  large: boolean;
  /** Whether it may add checks of its own. */
  adds: boolean;
  /** Our addresses on the chain, for the short one. */
  tables: AddressLookupTableAccount[];
  /** What is paid for each compute unit, in millionths of a lamport. */
  price: number;
}

/** What the chain lets one transaction use, and what is left to a wallet for its own checks. */
export const [UNITS, ROOM] = [1_400_000, 200_000];
/** So many instructions run in one transaction at the most, with those that the programs call themselves. */
const CALLS = 64;
/** A wallet checks itself and each of its token accounts that change: one short instruction each, all of one program. */
const CHECK = { program: 32, each: 31 };
/** Stands in as long as only the length counts. */
const NO_HASH = PublicKey.default.toBase58();

/** A transaction with no signature in it yet, or null if it would be too long. */
export function writeDown({ user, large, tables, price }: Paper, steps: TransactionInstruction[], units = UNITS, blockhash = NO_HASH): Uint8Array | null {
  try {
    if (large) return transactionV1(messageV1(user, blockhash, steps, { units, tip: (BigInt(units) * BigInt(price) + 999_999n) / 1_000_000n }));
    const budget = [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price })];
    return new VersionedTransaction(messageV0(user, blockhash, [...budget, ...steps], tables)).serialize();
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

function fits(paper: Paper, pieces: readonly Piece[]): boolean {
  const checks = paper.adds ? 1 + pieces.reduce((sum, { mine }) => sum + mine, 0) : 0;
  const calls = pieces.reduce((sum, { calls }) => sum + calls, 0) + checks + (paper.large ? 0 : 2);
  const length = writeDown(paper, stepsOf(pieces))?.length ?? Infinity;
  return calls <= CALLS && length + (checks && CHECK.program + checks * CHECK.each) <= (paper.large ? V1_BYTES : V0_BYTES);
}
const stepsOf = (pieces: readonly Piece[]) => pieces.flatMap(({ steps }) => steps);

/** The transactions of a launch, in their order, and which one makes the coin, sets the split and buys first. */
export interface Launch {
  steps: TransactionInstruction[][];
  coin: number;
  split: number;
  /** Null without a first buy. */
  buy: number | null;
}

/** Puts a launch together. `memo` says what becomes of the fees, if that has to be said. Null if this wallet cannot sign it. */
export async function put(paper: Paper, coin: Coin, first: FirstBuy | null, memo: string | null): Promise<Launch | null> {
  const { made, split, late } = coinPieces(coin);
  const [beside, alone] = first ? await Promise.all([first.slips.beside, first.slips.alone].map((slip) => buyPiece(coin.user, coin.mint, first, slip))) : [];
  const swaps = (first?.swaps ?? []).map(swapPiece);
  const each = swaps.map((swap) => [swap]);
  const buys = alone ? [[[...swaps, alone]], [...each, [alone]]] : [[]];
  const ways: Piece[][][] = [
    // Nobody can buy before whoever launches.
    [...each, [made, split, ...(beside ? [beside] : [])]],
    ...buys.map((buy) => [[made, split], ...buy]),
    ...buys.map((buy) => [[made], [late, split], ...buy]),
  ];
  const way = ways.find((all) => all.every((pieces) => fits(paper, pieces)));
  if (!way) return null;
  const where = (...ones: (Piece | undefined)[]) => way.findIndex((pieces) => pieces.some((piece) => ones.includes(piece)));
  const at = { coin: where(made), split: where(split), buy: first ? where(beside, alone) : null };
  const note = memo && memoPiece(memo);
  const room = note ? way.findIndex((pieces, i) => i >= at.split && fits(paper, [...pieces, note])) : -1;
  return { steps: way.map((pieces, i) => stepsOf(note && i === room ? [...pieces, note] : pieces)), ...at };
}
