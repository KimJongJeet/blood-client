import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { accountOf, type MintOf, TOKEN, TOKEN_2022, WSOL } from "./amm.ts";
import type { PumpCoin, PumpQuote } from "./pump.ts";
import { curveOf, poolOf, SETTINGS } from "./pump-trade.ts";

// Reads a coin of pump.fun out of the accounts of its programs, for /api/curve. Numbers stand where the programs' own
// descriptions say. An older account is shorter: what it lacks counts as zero, as it does for the programs.

/** An account as it comes from the chain. */
export interface Raw {
  owner: string;
  data: Uint8Array;
}

/** Asks for many accounts at once, so that they are all of the same moment. */
export type Get = (keys: PublicKey[]) => Promise<(Raw | null)[]>;

/** What a mayhem coin counts as all of its coins once it is in a pool, whatever its mint says. */
const MAYHEM_SUPPLY = 1_000_000_000_000_000n;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** Three names for SOL: nobody's key, which most curves have, and the tokens of the two token programs. */
const SOLS = [PublicKey.default.toBase58(), WSOL.toBase58(), "9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP"];
const CURVE = "17b7f83760d8ac60";
const POOL = "f19a6d0411b16dbc";

function book({ data }: Raw) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const has = (to: number) => to <= data.length;
  const u64 = (at: number) => (has(at + 8) ? view.getBigUint64(at, true) : 0n);
  const key = (at: number) => (has(at + 32) ? new PublicKey(data.subarray(at, at + 32)) : PublicKey.default);
  return {
    kind: Buffer.from(data.subarray(0, 8)).toString("hex"),
    size: data.length,
    u16: (at: number) => (has(at + 2) ? view.getUint16(at, true) : 0),
    u32: (at: number) => (has(at + 4) ? view.getUint32(at, true) : 0),
    u64,
    u128: (at: number) => u64(at) + (u64(at + 8) << 64n),
    /** With a sign. */
    i128: (at: number) => BigInt.asIntN(128, u64(at) + (u64(at + 8) << 64n)),
    flag: (at: number) => data[at] === 1,
    key,
    /** All that are set, of so many in a row. */
    keys: (at: number, count: number) => Array.from({ length: count }, (_, i) => key(at + i * 32)).filter((one) => !one.equals(PublicKey.default)),
  };
}

type Book = ReturnType<typeof book>;

const rates = (fees: Book, at: number) => ({ pool: Number(fees.u64(at)), house: Number(fees.u64(at + 8)), creator: Number(fees.u64(at + 16)) });

/** What a swap is charged. For SOL and for dollars it goes by what the whole coin is worth, for anything else it is fixed. */
function charged(fees: Book, quote: string, worth: bigint) {
  // Behind the flat rates come two lists of steps, each with its length in front, then the rates for other tokens.
  const [flat, step] = [41, 40];
  const sol = { at: flat + 24, count: fees.u32(flat + 24) };
  const dollar = { at: sol.at + 4 + sol.count * step, count: fees.u32(sol.at + 4 + sol.count * step) };
  if (!SOLS.includes(quote) && quote !== USDC) {
    const other = rates(fees, dollar.at + 4 + dollar.count * step);
    return other.pool + other.house + other.creator ? other : rates(fees, flat);
  }
  const { at, count } = quote === USDC && dollar.count ? dollar : sol;
  let found = 0;
  while (found + 1 < count && worth >= fees.u128(at + 4 + (found + 1) * step)) found++;
  return rates(fees, at + 4 + found * step + 16);
}

/** What a token of the newer program keeps of a transfer: its first extension that says so, with the rate of this epoch. */
function taxOf(mint: Raw, epoch: bigint): PumpQuote["tax"] {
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

/** What has to be known to find a coin's accounts. As long as it is not, more than one is tried. */
interface Pair {
  programs: PublicKey[];
  quote: PublicKey;
  quotePrograms: PublicKey[];
}

const GUESS: Pair = { programs: [TOKEN_2022, TOKEN], quote: WSOL, quotePrograms: [TOKEN] };
/** It never changes, so it is found out once for each coin. */
const known = new Map<string, Pair>();
const MOST = 5_000;

const any = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)];

/** One coin of pump.fun, or null if there is none at this address. */
export async function readCoin(mint: PublicKey, get: Get): Promise<PumpCoin | null> {
  const name = mint.toBase58();
  const pair = known.get(name) ?? GUESS;
  const found = await ask(mint, pair, get);
  if (!found) return null;
  // Most coins trade against SOL. With any other one the first question was about the wrong accounts.
  const quote = SOLS.includes(found.quote.toBase58()) ? WSOL : found.quote;
  const right = quote.equals(pair.quote) ? found : await ask(mint, { programs: [found.base.program], quote, quotePrograms: [TOKEN, TOKEN_2022] }, get);
  if (!right?.money) return null;
  if (!known.has(name)) {
    if (known.size >= MOST) known.delete(known.keys().next().value!);
    known.set(name, { programs: [right.base.program], quote, quotePrograms: [right.money.program] });
  }
  return right.coin();
}

async function ask(mint: PublicKey, pair: Pair, get: Get) {
  const [curveAt, poolAt] = [curveOf(mint), poolOf(mint, pair.quote)];
  const vaults = (owner: PublicKey, of: PublicKey, programs: PublicKey[]) => programs.map((program) => accountOf(owner, { mint: of, program }));
  const groups = [
    [mint, curveAt, poolAt, pair.quote, SETTINGS.curve, SETTINGS.curveFees, SETTINGS.pool, SETTINGS.poolFees, SYSVAR_CLOCK_PUBKEY],
    vaults(curveAt, mint, pair.programs),
    vaults(poolAt, mint, pair.programs),
    vaults(poolAt, pair.quote, pair.quotePrograms),
  ];
  const answer = await get(groups.flat());
  const [[coin, curve, pool, money, ...settings], ...held] = groups.map((group) => group.map(() => answer.shift() ?? null));
  if (!coin || !curve || book(curve).kind !== CURVE) return null;
  if (settings.some((one) => !one)) throw new Error("pump.fun's settings are not where they should be");

  const programOf = ({ owner }: Raw) => (owner === TOKEN_2022.toBase58() ? TOKEN_2022 : TOKEN);
  const amount = (one: (Raw | null)[]) => one.reduce((sum, account) => sum + (account ? book(account).u64(64) : 0n), 0n);
  const [curveHolds, coins, quote] = held.map(amount);
  const base: MintOf = { mint, program: programOf(coin) };
  return {
    base,
    /** What the curve itself says it trades against. */
    quote: book(curve).key(83),
    money: money && { mint: pair.quote, program: programOf(money) },
    coin: (): PumpCoin => {
      const [curveSettings, curveFees, poolSettings, poolFees, clock] = settings.map((one) => book(one!));
      const [c, p, m] = [book(curve), pool && book(pool), book(coin)];
      const complete = c.flag(48);
      const inPool = complete && p?.kind === POOL ? p : null;
      const priced = c.u64(8) > 0n;
      const at = !complete ? "curve" : inPool ? "pool" : priced ? "moving" : "away";
      const [mayhem, cashback] = inPool ? [inPool.flag(243), inPool.flag(244)] : [c.flag(81), c.flag(82)];
      const creator = inPool ? inPool.key(211) : c.key(49);

      const extra = inPool ? inPool.i128(245) : 0n;
      const [left, right] = inPool ? [coins, quote + extra] : [c.u64(8), c.u64(16)];
      const supply = mayhem ? (inPool ? MAYHEM_SUPPLY : c.u64(40)) : m.u64(36);
      const charge = charged(inPool ? poolFees : curveFees, pair.quote.toBase58(), left > 0n ? (right * supply) / left : 0n);
      // A creator may have chosen another rate than the usual one, and may be nobody.
      const own = inPool ? inPool.u64(261) : c.u64(115);
      if (own > 0n && (inPool ? poolSettings.flag(940) : curveSettings.flag(1045))) charge.creator = Number(own);
      if (creator.equals(PublicKey.default)) charge.creator = 0;

      const sol = pair.quote.equals(WSOL);
      const slices = inPool ? poolSettings.keys(643, 8) : curveSettings.keys(741, 8);
      const houses = inPool
        ? mayhem ? poolSettings.keys(385, 1).concat(poolSettings.keys(418, 7)) : poolSettings.keys(57, 8)
        : mayhem ? curveSettings.keys(483, 1).concat(curveSettings.keys(516, 7)) : curveSettings.keys(41, 1).concat(curveSettings.keys(162, 7));
      // Any of them will do for SOL, and if everybody took the same one, all would wait for it. For another token the
      // first one is the most likely to have an account already.
      const one = (list: PublicKey[]) => (sol ? any(list) : list[0]).toBase58();
      return {
        mint: mint.toBase58(),
        decimals: coin.data[44],
        newer: base.program.equals(TOKEN_2022),
        quote: { mint: pair.quote.toBase58(), decimals: money!.data[44], newer: programOf(money!).equals(TOKEN_2022), tax: taxOf(money!, clock.u64(16)) },
        at,
        curve: at !== "curve" ? null : { coins: String(c.u64(8)), quote: String(c.u64(16)), left: String(c.u64(24)), raised: String(c.u64(32)), holds: String(curveHolds), toll: String(sol ? curveSettings.u64(146) : 0n) },
        pool: inPool && { coins: String(coins), quote: String(quote), extra: String(extra), owed: String(inPool.u64(271) + inPool.u64(279)), small: inPool.size < 300 },
        rates: charge,
        slice: Number(inPool ? poolSettings.u64(899) : curveSettings.u64(997)),
        sliceTo: one(slices),
        cashback: cashback ? { creator: creator.toBase58(), houseTo: one(houses) } : null,
        mayhem,
      };
    },
  };
}
