import { type AccountMeta, PublicKey, SystemProgram, TransactionInstruction } from "@solana/web3.js";
import { accountOf, ASSOCIATED, makeAccount, type MintOf, SOL, TOKEN, TOKEN_2022, unwrap, WSOL, wrap } from "./amm.ts";
import type { PumpCoin } from "./pump.ts";

// How to talk to pump.fun: to the program with the curves and to PumpSwap, which has the pools behind them. Both keep
// several generations of the same instructions. The newest one is the shortest and does for every coin but those with
// cashback, which only the older ones know how to pay out.

export const PUMP = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
export const PUMP_SWAP = new PublicKey("pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA");
export const FEES = new PublicKey("pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ");

/** The address that a program keeps something at. */
export const at = (program: PublicKey, ...words: (string | PublicKey)[]) =>
  PublicKey.findProgramAddressSync(words.map((word) => (typeof word === "string" ? Buffer.from(word) : word.toBytes())), program)[0];

/** What holds for every coin: each program's settings, and its fees. */
export const SETTINGS = {
  curve: at(PUMP, "global"),
  curveFees: at(FEES, "fee_config", PUMP),
  pool: at(PUMP_SWAP, "global_config"),
  poolFees: at(FEES, "fee_config", PUMP_SWAP),
};
export const CURVE_EVENTS = at(PUMP, "__event_authority");
export const POOL_EVENTS = at(PUMP_SWAP, "__event_authority");

export const curveOf = (mint: PublicKey) => at(PUMP, "bonding-curve", mint);
/** Who opens the pool of a coin whose curve is sold out. Anybody can open another one, but not with this name. */
export const openerOf = (mint: PublicKey) => at(PUMP, "pool-authority", mint);
export const poolOf = (mint: PublicKey, quote: PublicKey) => at(PUMP_SWAP, "pool", "\0\0", openerOf(mint), mint, quote);

export const read = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: false });
export const write = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: false, isWritable: true });
export const pay = (pubkey: PublicKey): AccountMeta => ({ pubkey, isSigner: true, isWritable: true });

/** The eight bytes an instruction is known by, two amounts of 64 bits with the low byte first, and answers to yes-or-no questions. */
function data(tag: string, first: bigint, second: bigint, ...flags: number[]): Buffer {
  const bytes = Buffer.concat([Buffer.from(tag, "hex"), Buffer.alloc(16), Buffer.from(flags)]);
  // The Buffer of browsers does not know how to write 64 bits.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  view.setBigUint64(8, first, true);
  view.setBigUint64(16, second, true);
  return bytes;
}

/** `spend`: buy for this much. `take`: buy this many and pay no more than that. `sell`: sell this many. */
export type Way = "spend" | "take" | "sell";

/** The names of the instructions, for whoever looks for them, and what they are known by. */
export const TAGS = {
  curve: {
    spend: ["buy_exact_quote_in_v3", "e1f7501ed5b38488"],
    take: ["buy_v3", "07051dc4f5176550"],
    sell: ["sell_v3", "1c92de7726c469d5"],
  },
  /** Cashback, paid in SOL. */
  curveInSol: {
    spend: ["buy_exact_sol_in", "38fc74089edfcd5f"],
    take: ["buy", "66063d1201daebea"],
    sell: ["sell", "33e685a4017f83ad"],
  },
  /** Cashback, paid in another token. */
  curveInTokens: {
    spend: ["buy_exact_quote_in_v2", "c2ab1c46684d5b2f"],
    take: ["buy_v2", "b817ee6167c5d33d"],
    sell: ["sell_v2", "5df6823ce7e940b2"],
  },
  pool: {
    spend: ["buy_exact_quote_in_v2", "c2ab1c46684d5b2f"],
    take: ["buy_v2", "b817ee6167c5d33d"],
    sell: ["sell_v2", "5df6823ce7e940b2"],
  },
  /** Cashback. */
  poolBefore: {
    spend: ["buy_exact_quote_in", "c62e1552b4d9e870"],
    take: ["buy", "66063d1201daebea"],
    sell: ["sell", "33e685a4017f83ad"],
  },
} as const;

const YES = 1;
const NO = 0;

interface Swap {
  coin: PumpCoin;
  user: PublicKey;
  base: MintOf;
  quote: MintOf;
  way: Way;
  first: bigint;
  second: bigint;
}

/** Whether a buy may bring fewer coins than it asks for when there are not that many. It may not: it fails instead. */
const PARTLY = NO;

function onCurve({ coin, user, base, quote, way, first, second }: Swap): TransactionInstruction {
  const curve = curveOf(base.mint);
  const mine = at(PUMP, "user_volume_accumulator", user);
  const sliceTo = new PublicKey(coin.sliceTo);
  const buys = way !== "sell";
  const instruction = (tag: string, flags: number[], keys: AccountMeta[]) => new TransactionInstruction({ programId: PUMP, keys, data: data(tag, first, second, ...flags) });

  if (!coin.cashback) {
    return instruction(TAGS.curve[way][1], buys ? [PARTLY] : [], [
      read(SETTINGS.curve),
      read(base.mint),
      read(quote.mint),
      read(base.program),
      read(quote.program),
      write(curve),
      write(accountOf(curve, base)),
      write(accountOf(curve, quote)),
      pay(user),
      write(accountOf(user, base)),
      write(accountOf(user, quote)),
      write(mine),
      read(SETTINGS.curveFees),
      // SOL goes to the wallet itself, everything else to its token account.
      write(quote.mint.equals(WSOL) ? sliceTo : accountOf(sliceTo, quote)),
      read(SystemProgram.programId),
      read(CURVE_EVENTS),
      read(PUMP),
    ]);
  }

  const houseTo = new PublicKey(coin.cashback.houseTo);
  const creators = at(PUMP, "creator-vault", new PublicKey(coin.cashback.creator));
  const everybody = read(at(PUMP, "global_volume_accumulator"));
  if (quote.mint.equals(WSOL)) {
    return instruction(TAGS.curveInSol[way][1], buys ? [YES, PARTLY] : [], [
      read(SETTINGS.curve),
      write(houseTo),
      read(base.mint),
      write(curve),
      write(accountOf(curve, base)),
      write(accountOf(user, base)),
      pay(user),
      read(SystemProgram.programId),
      ...(buys ? [read(base.program), write(creators)] : [write(creators), read(base.program)]),
      read(CURVE_EVENTS),
      read(PUMP),
      ...(buys ? [everybody, write(mine)] : []),
      read(SETTINGS.curveFees),
      read(FEES),
      // What came later stands behind the rest.
      ...(buys ? [] : [write(mine)]),
      read(at(PUMP, "bonding-curve-v2", base.mint)),
      write(sliceTo),
    ]);
  }
  return instruction(TAGS.curveInTokens[way][1], buys ? [PARTLY] : [], [
    read(SETTINGS.curve),
    read(base.mint),
    read(quote.mint),
    read(base.program),
    read(quote.program),
    read(ASSOCIATED),
    write(houseTo),
    write(accountOf(houseTo, quote)),
    write(sliceTo),
    write(accountOf(sliceTo, quote)),
    write(curve),
    write(accountOf(curve, base)),
    write(accountOf(curve, quote)),
    pay(user),
    write(accountOf(user, base)),
    write(accountOf(user, quote)),
    write(creators),
    write(accountOf(creators, quote)),
    read(at(FEES, "sharing-config", base.mint)),
    ...(buys ? [everybody] : []),
    write(mine),
    write(accountOf(mine, quote)),
    read(SETTINGS.curveFees),
    read(FEES),
    read(SystemProgram.programId),
    read(CURVE_EVENTS),
    read(PUMP),
  ]);
}

function inPool({ coin, user, base, quote, way, first, second }: Swap): TransactionInstruction[] {
  const pool = poolOf(base.mint, quote.mint);
  const mine = at(PUMP_SWAP, "user_volume_accumulator", user);
  const sliceTo = new PublicKey(coin.sliceTo);
  const buys = way !== "sell";
  const both = [
    write(pool),
    pay(user),
    read(SETTINGS.pool),
    read(base.mint),
    read(quote.mint),
    write(accountOf(user, base)),
    write(accountOf(user, quote)),
    write(accountOf(pool, base)),
    write(accountOf(pool, quote)),
  ];
  const instruction = (tag: string, flags: number[], keys: AccountMeta[]) => new TransactionInstruction({ programId: PUMP_SWAP, keys, data: data(tag, first, second, ...flags) });

  if (!coin.cashback) {
    return [
      instruction(TAGS.pool[way][1], [], [
        ...both,
        read(base.program),
        read(quote.program),
        read(SystemProgram.programId),
        write(mine),
        read(SETTINGS.poolFees),
        write(accountOf(sliceTo, quote)),
        read(POOL_EVENTS),
        read(PUMP_SWAP),
      ]),
    ];
  }

  const houseTo = new PublicKey(coin.cashback.houseTo);
  const creators = at(PUMP_SWAP, "creator_vault", new PublicKey(coin.cashback.creator));
  const swap = instruction(TAGS.poolBefore[way][1], buys ? [YES] : [], [
    ...both,
    read(houseTo),
    write(accountOf(houseTo, quote)),
    read(base.program),
    read(quote.program),
    read(SystemProgram.programId),
    read(ASSOCIATED),
    read(POOL_EVENTS),
    read(PUMP_SWAP),
    write(accountOf(creators, quote)),
    read(creators),
    ...(buys ? [read(at(PUMP_SWAP, "global_volume_accumulator")), write(mine)] : []),
    read(SETTINGS.poolFees),
    read(FEES),
    // What came later stands behind the rest.
    write(accountOf(mine, quote)),
    ...(buys ? [] : [write(mine)]),
    ...(coin.cashback.creator === NOBODY ? [] : [read(at(PUMP_SWAP, "pool-v2", base.mint))]),
    read(sliceTo),
    write(accountOf(sliceTo, quote)),
  ]);
  const grow = new TransactionInstruction({
    programId: PUMP_SWAP,
    keys: [write(pool), pay(user), read(SystemProgram.programId), read(POOL_EVENTS), read(PUMP_SWAP)],
    data: Buffer.from("ea66c2cb96483ee5", "hex"),
  });
  return coin.pool?.small ? [grow, swap] : [swap];
}

/** The key made of zeros stands for nobody. */
const NOBODY = PublicKey.default.toBase58();

export interface PumpOrder {
  coin: PumpCoin;
  buys: boolean;
  /** What is paid, what was promised for it, and the least that is accepted. */
  amount: bigint;
  out: bigint;
  least: bigint;
}

/** The token accounts and swap instructions for pump.fun or PumpSwap, without WSOL wrap or unwrap. */
export function pumpCore(user: PublicKey, { coin, buys, amount, out, least }: PumpOrder): TransactionInstruction[] {
  const of = (token: { mint: string; newer: boolean }): MintOf => ({ mint: new PublicKey(token.mint), program: token.newer ? TOKEN_2022 : TOKEN });
  const [base, quote] = [of(coin), of(coin.quote)];
  const sol = quote.mint.equals(WSOL);
  // Such a curve refuses whoever wants more than it has. Its last coins are asked for by their number.
  const last = buys && (coin.mayhem || coin.cashback) && out === BigInt(coin.curve?.left ?? -1);
  const swap: Swap = { coin, user, base, quote, way: buys ? (last ? "take" : "spend") : "sell", first: last ? out : amount, second: last ? amount : least };
  return [
    // PumpSwap pays SOL into the WSOL account; curves take and pay native SOL directly.
    ...(buys ? [makeAccount(user, user, base)] : sol ? (coin.pool ? [makeAccount(user, user, SOL)] : []) : [makeAccount(user, user, quote)]),
    // Pump.fun's wallets have accounts for SOL. For another token this can be the first swap that pays them something.
    ...(sol ? [] : [makeAccount(user, new PublicKey(coin.sliceTo), quote)]),
    ...(coin.pool ? inPool(swap) : [onCurve(swap)]),
  ];
}

/** One step of a way through several coins: a coin, what it is paired with, and the curve or pool in between. */
export interface Hop {
  base: MintOf;
  quote: MintOf;
  at: "curve" | "pool";
}

const tokenOf = ({ mint, newer }: { mint: string; newer: boolean }): MintOf => ({ mint: new PublicKey(mint), program: newer ? TOKEN_2022 : TOKEN });
/** The steps between a coin and the money at the end of its way, the coin first. */
export const hopsOf = (way: readonly PumpCoin[]): Hop[] => way.map((coin) => ({ base: tokenOf(coin), quote: tokenOf(coin.quote), at: coin.pool ? "pool" : "curve" }));

export interface WayOrder {
  /** The coin first, and the one that is paired with the money last. */
  hops: readonly Hop[];
  buys: boolean;
  amount: bigint;
  /** What has to arrive at the end of the way. */
  least: bigint;
  /** The wallet of pump.fun that gets a part of its fee. */
  sliceTo: PublicKey;
  /** The user's account for the money, if it is another than the usual one. */
  purse?: PublicKey;
}

/** How the instruction for it begins, how many accounts it always names, and how many more for each coin. */
const [THROUGH, FIXED, PER_HOP] = ["2b644913e9f66f94", 16, 5];
/** How many coins an instruction goes through, or 0 if it is another one. */
export const hopsIn = ({ programId, keys, data }: TransactionInstruction): number =>
  programId.equals(PUMP_SWAP) && data.subarray(0, 8).toString("hex") === THROUGH ? (keys.length - FIXED) / PER_HOP : 0;

/** Swaps through several coins at once: from the money up to the coin, or from the coin down to the money. The least that has
 *  to arrive holds for the end of the way, not for each step. Both token accounts of the user have to be there. */
export function multiHop(user: PublicKey, { hops, buys, amount, least, sliceTo, purse }: WayOrder): TransactionInstruction {
  const way = buys ? hops.toReversed() : hops;
  const [coin, money] = [hops[0].base, hops[hops.length - 1].quote];
  const [mine, spent] = [accountOf(user, coin), purse ?? accountOf(user, money)];
  return new TransactionInstruction({
    programId: PUMP_SWAP,
    keys: [
      pay(user),
      write(buys ? spent : mine),
      write(buys ? mine : spent),
      read(SETTINGS.pool),
      read(SETTINGS.poolFees),
      write(at(PUMP_SWAP, "user_volume_accumulator", user)),
      write(accountOf(sliceTo, money)),
      read(TOKEN),
      read(TOKEN_2022),
      read(SystemProgram.programId),
      read(POOL_EVENTS),
      read(PUMP_SWAP),
      read(PUMP),
      read(SETTINGS.curve),
      read(SETTINGS.curveFees),
      read(CURVE_EVENTS),
      ...way.flatMap((hop): AccountMeta[] => {
        const venue = hop.at === "curve" ? curveOf(hop.base.mint) : poolOf(hop.base.mint, hop.quote.mint);
        return [read(hop.base.mint), read(hop.quote.mint), write(venue), write(accountOf(venue, hop.base)), write(accountOf(venue, hop.quote))];
      }),
    ],
    data: data(THROUGH, amount, least),
  });
}

/** Whether SOL has to lie in a token account for such a way. A curve takes it out of the wallet itself, a pool does not. */
export const wrapsSol = (way: readonly PumpCoin[]) => way[way.length - 1].pool !== null;

/** What a swap through several coins needs, without the SOL's token account: that one has to be there in any case. */
export function wayCore(user: PublicKey, way: readonly PumpCoin[], order: Pick<WayOrder, "buys" | "amount" | "least">): TransactionInstruction[] {
  const last = way[way.length - 1];
  const [coin, money, sliceTo] = [tokenOf(way[0]), tokenOf(last.quote), new PublicKey(last.sliceTo)];
  const sol = money.mint.equals(WSOL);
  return [
    ...(order.buys ? [makeAccount(user, user, coin)] : sol ? [] : [makeAccount(user, user, money)]),
    // Pump.fun's wallets have accounts for SOL. For another token this can be the first swap that pays them something.
    ...(sol ? [] : [makeAccount(user, sliceTo, money)]),
    multiHop(user, { ...order, hops: hopsOf(way), sliceTo }),
  ];
}

/** Everything that swaps through several coins, from the token accounts that it needs to the SOL that comes back. */
export function waySwap(user: PublicKey, way: readonly PumpCoin[], order: Pick<WayOrder, "buys" | "amount" | "least">): TransactionInstruction[] {
  const sol = way[way.length - 1].quote.mint === WSOL.toBase58();
  return [
    ...(!sol ? [] : order.buys && wrapsSol(way) ? wrap(user, order.amount) : [makeAccount(user, user, SOL)]),
    ...wayCore(user, way, order),
    ...(sol ? [unwrap(user)] : []),
  ];
}

/** Everything that swaps a coin of pump.fun, from the token accounts that it needs to the SOL that comes back. */
export function pumpSwap(user: PublicKey, order: PumpOrder): TransactionInstruction[] {
  const wrapped = order.coin.quote.mint === WSOL.toBase58() && order.coin.pool !== null;
  return [
    ...(wrapped && order.buys ? wrap(user, order.amount) : []),
    ...pumpCore(user, order),
    ...(wrapped ? [unwrap(user)] : []),
  ];
}
