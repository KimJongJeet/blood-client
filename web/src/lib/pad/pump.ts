import { type AccountMeta, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { accountOf, ASSOCIATED, type MintOf, TOKEN_2022, WSOL } from "../amm.ts";
import { at, CURVE_EVENTS, curveOf, FEES, type Hop, pay, POOL_EVENTS, poolOf, PUMP, PUMP_SWAP, read, SETTINGS, write } from "../pump-trade.ts";

// What pump.fun is asked for when a coin is made: the coin itself, paired with SOL or another token, and the account that
// splits its creator fee. Written by hand like the trades, and held against pump.fun's own library in the tests.

export const MAYHEM = new PublicKey("MAyhSmzXzV1pTf7LsNkrNwkWKTo4ougAJ1PPg47MD4e");
export const FEE_EVENTS = at(FEES, "__event_authority");
/** Pump.fun's list of tokens that a coin can be paired with, besides SOL, USDC and its own coins. */
export const QUOTES = at(PUMP, "quote-control");

/** The account that holds who gets how much of a coin's creator fee. */
export const splitOf = (mint: PublicKey) => at(FEES, "sharing-config", mint);
/** Where a creator's fees wait: those of the curves, and those of the pools. */
export const vaultOf = (creator: PublicKey) => at(PUMP, "creator-vault", creator);
export const poolVaultOf = (creator: PublicKey) => at(PUMP_SWAP, "creator_vault", creator);

/** What a coin is paired with. */
export interface Pair extends MintOf {
  /** For a coin of pump.fun that is not on its list: the coin itself, then what that one is paired with, and so on, down to the
   *  one that is paired with SOL or a token of the list. Pump.fun reads the price at each of them. */
  hops?: readonly Hop[];
}

const text = (value: string): Buffer => {
  const bytes = Buffer.from(value, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  return Buffer.concat([length, bytes]);
};

function number(value: number): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeUInt32LE(value);
  return bytes;
}

export interface Birth {
  mint: PublicKey;
  user: PublicKey;
  name: string;
  symbol: string;
  uri: string;
  /** What the creator gets of every trade, in hundredths of a percent. */
  fee: number;
  pair: Pair;
}

/** Where pump.fun reads what a coin costs: on its curve, and once that is sold out in its pool. */
function pricedAt({ base, quote, at: where }: Hop): AccountMeta[] {
  const pool = poolOf(base.mint, quote.mint);
  return [read(curveOf(base.mint)), ...(where === "pool" ? [read(pool), read(accountOf(pool, base)), read(accountOf(pool, quote))] : [])];
}

/** The mint and its curve. All coins are on the curve afterwards, and whoever pays is the creator. */
export function create({ mint, user, name, symbol, uri, fee, pair }: Birth): TransactionInstruction {
  const curve = curveOf(mint);
  const coin: MintOf = { mint, program: TOKEN_2022 };
  const agent = at(MAYHEM, "sol-vault");
  return new TransactionInstruction({
    programId: PUMP,
    keys: [
      pay(mint),
      read(at(PUMP, "mint-authority")),
      write(curve),
      write(accountOf(curve, coin)),
      read(SETTINGS.curve),
      pay(user),
      read(SystemProgram.programId),
      read(TOKEN_2022),
      read(ASSOCIATED),
      write(MAYHEM),
      read(at(MAYHEM, "global-params")),
      write(agent),
      write(at(MAYHEM, "mayhem-state", mint)),
      write(accountOf(agent, coin)),
      read(CURVE_EVENTS),
      read(PUMP),
      // The pair, the list that it may stand on, and where else its price is read: that decides what the new curve starts with.
      ...(pair.mint.equals(WSOL) ? [] : [read(pair.mint), write(accountOf(curve, pair)), read(pair.program), read(QUOTES), ...(pair.hops ?? []).flatMap(pricedAt)]),
    ],
    // Behind the fee and in front of it: no agent that trades along, no fees back to the traders, none to the holders.
    data: Buffer.concat([Buffer.from("d6904cec5f8b31b4", "hex"), text(name), text(symbol), text(uri), user.toBuffer(), Buffer.from([0, 0]), number(fee), Buffer.from([0])]),
  });
}

/** Opens the account of the split. From here on it is the coin's creator, and all of the fee belongs to who opened it. */
export const openSplit = (mint: PublicKey, creator: PublicKey): TransactionInstruction =>
  new TransactionInstruction({
    programId: FEES,
    keys: [
      read(FEE_EVENTS),
      read(FEES),
      pay(creator),
      read(SETTINGS.curve),
      read(mint),
      write(splitOf(mint)),
      read(SystemProgram.programId),
      write(curveOf(mint)),
      read(PUMP),
      read(CURVE_EVENTS),
      // Its pool: there is none yet, and this is how to say so.
      read(FEES),
      read(PUMP_SWAP),
      read(POOL_EVENTS),
    ],
    data: Buffer.from("c34e564c6f34fbd5", "hex"),
  });

/** Moves what the curve's trades have brought its creator so far to where it is split. Nobody has to be asked for that. The split
 *  cannot be set while something still waits on the curve. */
export function sweep(payer: PublicKey, mint: PublicKey, pair: MintOf): TransactionInstruction {
  const [curve, vault] = [curveOf(mint), vaultOf(splitOf(mint))];
  return new TransactionInstruction({
    programId: PUMP,
    keys: [
      pay(payer),
      read(SETTINGS.curve),
      read(mint),
      read(pair.mint),
      read(pair.program),
      read(ASSOCIATED),
      read(SystemProgram.programId),
      write(curve),
      write(accountOf(curve, pair)),
      write(vault),
      write(accountOf(vault, pair)),
      read(CURVE_EVENTS),
      read(PUMP),
    ],
    data: Buffer.from("20f6bf3408c949ba", "hex"),
  });
}

export interface Share {
  to: PublicKey;
  /** In hundredths of a percent. All of them together are 10,000. */
  share: number;
}

/** Sets the split, once and for all: pump.fun lets nobody change it a second time. */
export function setSplit(mint: PublicKey, creator: PublicKey, pair: MintOf, shares: readonly Share[]): TransactionInstruction {
  const split = splitOf(mint);
  const vault = vaultOf(split);
  const poolVault = poolVaultOf(split);
  const count = Buffer.alloc(4);
  count.writeUInt32LE(shares.length);
  const each = shares.map(({ to, share }) => {
    const bytes = Buffer.alloc(34);
    bytes.set(to.toBytes());
    bytes.writeUInt16LE(share, 32);
    return bytes;
  });
  return new TransactionInstruction({
    programId: FEES,
    keys: [
      read(FEE_EVENTS),
      read(FEES),
      pay(creator),
      read(SETTINGS.curve),
      read(mint),
      write(split),
      read(curveOf(mint)),
      write(vault),
      write(accountOf(vault, pair)),
      read(SystemProgram.programId),
      read(PUMP),
      read(CURVE_EVENTS),
      read(PUMP_SWAP),
      read(POOL_EVENTS),
      read(pair.mint),
      read(pair.program),
      read(ASSOCIATED),
      write(poolVault),
      write(accountOf(poolVault, pair)),
      // Who has shared in it so far, and where that one is paid: SOL goes to the wallet itself.
      write(creator),
      ...(pair.mint.equals(WSOL) ? [] : [write(accountOf(creator, pair))]),
    ],
    data: Buffer.concat([Buffer.from("6ffb31064e4e6a12", "hex"), count, ...each]),
  });
}
