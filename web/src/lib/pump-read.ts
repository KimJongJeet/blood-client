import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { accountOf, type MintOf, SOL, TOKEN, TOKEN_2022, WSOL } from "./amm.ts";
import { type Book, book, type Get, type Raw, taxOf, unread } from "./book.ts";
import type { PumpCoin } from "./pump.ts";
import { curveOf, poolOf, SETTINGS } from "./pump-trade.ts";

// Reads a coin of pump.fun out of the accounts of its programs, for /api/curve. Numbers stand where the programs' own
// descriptions say.

/** What a mayhem coin counts as all of its coins once it is in a pool, whatever its mint says. */
const MAYHEM_SUPPLY = 1_000_000_000_000_000n;
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** Three names for SOL: nobody's key, which most curves have, and the tokens of the two token programs. */
const SOLS = [PublicKey.default.toBase58(), WSOL.toBase58(), "9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP"];
const CURVE = "17b7f83760d8ac60";
const POOL = "f19a6d0411b16dbc";

const rates = (fees: Book, at: number) => ({ pool: Number(fees.u64(at)), house: Number(fees.u64(at + 8)), creator: Number(fees.u64(at + 16)) });

/** What a swap is charged. For SOL and for dollars it goes by what the whole coin is worth, for anything else it is fixed. */
export function charged(fees: Book, quote: string, worth: bigint) {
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

/** What has to be known to find a coin's accounts. It is found out once for each coin: only the curve fills up, one day. */
interface Pair {
  program: PublicKey;
  quote: MintOf;
  /** The curve is sold out, so the price is in the pool, as soon as that is open. */
  full: boolean;
}

const known = new Map<string, Pair>();
const MOST = 5_000;
/** What a coin is that nobody has looked at yet: on its curve or in its pool, a token of either program, and against SOL. */
const GUESSES: Pair[] = [TOKEN_2022, TOKEN].flatMap((program) => [false, true].map((full) => ({ program, quote: SOL, full })));

const any = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)];
const programOf = ({ owner }: Raw) => (owner === TOKEN_2022.toBase58() ? TOKEN_2022 : TOKEN);

/** One coin of pump.fun, or null if there is none at this address. */
export async function readCoin(mint: PublicKey, get: Get): Promise<PumpCoin | null> {
  const name = mint.toBase58();
  const old = known.get(name);
  let seen = await look(mint, old ? [old] : GUESSES, get);
  let pair = old ?? (await pairOf(mint, seen, get));
  if (!pair) return null;
  // It has filled up since somebody looked at it last.
  const curve = seen(curveOf(mint));
  const filled = !pair.full && !!curve && book(curve).flag(48);
  if (filled) pair = { ...pair, full: true };
  // The guesses are about a coin that trades against SOL, and what is known is about a curve that was open.
  if (old ? filled : pair.quote !== SOL) seen = await look(mint, [pair], get);
  known.delete(name);
  if (known.size >= MOST) known.delete(known.keys().next().value!);
  known.set(name, pair);
  return coinOf(mint, pair, seen);
}

/** So many coins may stand on each other, the one that is asked for among them. Pump.fun itself stops earlier. */
const RUNGS = 6;

/** The same coin with all those below it, if it is paired with another coin of pump.fun. */
export async function onRungs(coin: PumpCoin, get: Get): Promise<PumpCoin> {
  const under: PumpCoin[] = [];
  for (let last: PumpCoin | null = coin; last && under.length < RUNGS - 1 && last.quote.mint !== USDC && !SOLS.includes(last.quote.mint); ) {
    last = await readCoin(new PublicKey(last.quote.mint), get);
    if (last) under.push(last);
  }
  return under.length ? { ...coin, under } : coin;
}

/** One coin of pump.fun, and if it is paired with another one, all those below it as well. */
export async function readLadder(mint: PublicKey, get: Get): Promise<PumpCoin | null> {
  const coin = await readCoin(mint, get);
  return coin && onRungs(coin, get);
}

/** What a coin trades against, and which programs its tokens belong to. Null if it is none of pump.fun. */
async function pairOf(mint: PublicKey, seen: Seen, get: Get): Promise<Pair | null> {
  const [coin, curve, pool] = [mint, curveOf(mint), poolOf(mint, WSOL)].map(seen);
  if (coin === null || curve === null || (curve && book(curve).kind !== CURVE)) return null;
  if (!coin) throw unread();
  const program = programOf(coin);
  // A pool says as much as the curve that it came from.
  if (!curve && !(pool && book(pool).kind === POOL)) throw unread();
  const named = curve ? book(curve).key(83) : WSOL;
  if (SOLS.includes(named.toBase58())) return { program, quote: SOL, full: !curve || book(curve).flag(48) };
  if (named.toBase58() === USDC) return { program, quote: { mint: named, program: TOKEN }, full: book(curve!).flag(48) };
  const [money] = await get([named], [named]);
  if (money === null) return null;
  if (!money) throw unread();
  return { program, quote: { mint: named, program: programOf(money) }, full: book(curve!).flag(48) };
}

/** What was at an address when somebody looked. */
type Seen = (key: PublicKey) => Raw | null | undefined;

/** Where the numbers of a price stand: on the curve that is the curve, and afterwards the pool, each with what it holds. */
function placesOf(mint: PublicKey, { program, quote, full }: Pair) {
  const [curve, pool] = [curveOf(mint), poolOf(mint, quote.mint)];
  const [coins, money] = full ? [accountOf(pool, { mint, program }), accountOf(pool, quote)] : [accountOf(curve, { mint, program }), null];
  return { curve, pool: full ? pool : null, coins, money };
}

/** Reads all that the price of such a pair needs, in one question, so that every number is of the same moment. */
async function look(mint: PublicKey, pairs: Pair[], get: Get): Promise<Seen> {
  const still = [mint, ...pairs.map(({ quote }) => quote.mint), SETTINGS.curve, SETTINGS.curveFees, SETTINGS.pool, SETTINGS.poolFees];
  const places = pairs.flatMap((pair) => Object.values(placesOf(mint, pair)).filter((key) => key !== null));
  const keys = new Map([...still, SYSVAR_CLOCK_PUBKEY, ...places].map((key) => [key.toBase58(), key]));
  // A curve that is sold out does not change any more.
  const answer = await get([...keys.values()], pairs.every(({ full }) => full) ? [...still, curveOf(mint)] : still);
  const seen = new Map([...keys.keys()].map((name, i) => [name, answer[i]]));
  return (key) => seen.get(key.toBase58());
}

/** Any of pump.fun's wallets will do for SOL, and if everybody took the same one, all would wait for it. For another token the
 *  first one is the most likely to have an account already. */
const oneOf = (list: PublicKey[], sol: boolean) => (sol ? any(list) : list[0]).toBase58();

/** A coin that is not there yet, as pump.fun would make it with this pair: `start` is what its curve counts as paid already,
 *  and `fee` what its creator gets, 0 for the usual rate. Null if the pair is no token. */
export async function newCoin(pair: PublicKey, { start, fee, counts, sells, all }: Record<"start" | "counts" | "sells" | "all", bigint> & { fee: number }, get: Get): Promise<PumpCoin | null> {
  const still = [pair, SETTINGS.curve, SETTINGS.curveFees];
  const [money, global, fees, clock] = await get([...still, SYSVAR_CLOCK_PUBKEY], still);
  if (money === null || (money && ![TOKEN, TOKEN_2022].some((program) => program.toBase58() === money.owner))) return null;
  if (!money || !global || !fees || !clock) throw unread();
  const [settings, sol] = [book(global), pair.equals(WSOL)];
  const charge = charged(book(fees), pair.toBase58(), (start * all) / counts);
  return {
    mint: "",
    decimals: 6,
    newer: true,
    quote: { mint: pair.toBase58(), decimals: money.data[44], newer: money.owner === TOKEN_2022.toBase58(), tax: taxOf(money, book(clock).u64(16)) },
    at: "curve",
    curve: { coins: String(counts), quote: String(start), left: String(sells), raised: "0", holds: String(all), toll: String(sol ? settings.u64(146) : 0n) },
    pool: null,
    rates: fee ? { ...charge, creator: fee } : charge,
    slice: Number(settings.u64(997)),
    sliceTo: oneOf(settings.keys(741, 8), sol),
    cashback: null,
    mayhem: false,
  };
}

/** The coin that these accounts make. */
function coinOf(mint: PublicKey, pair: Pair, seen: Seen): PumpCoin {
  const at = placesOf(mint, pair);
  const [coin, money, clock, curve, coinsIn] = [mint, pair.quote.mint, SYSVAR_CLOCK_PUBKEY, at.curve, at.coins].map(seen);
  const [curveSettings, curveFees, poolSettings, poolFees] = [SETTINGS.curve, SETTINGS.curveFees, SETTINGS.pool, SETTINGS.poolFees].map(seen);
  const [pool, quoteIn] = [at.pool, at.money].map((key) => key && seen(key));
  if (!coin || !money || !clock || pool === undefined) throw unread();
  const p = pool && book(pool);
  const inPool = p?.kind === POOL ? p : null;
  const [settings, fees] = [inPool ? poolSettings : curveSettings, inPool ? poolFees : curveFees].map((one) => one && book(one));
  if (!settings || !fees) throw new Error("pump.fun's settings are not where they should be");
  const amount = (one: Raw | null | undefined) => {
    if (one === undefined) throw unread();
    return one ? book(one).u64(64) : 0n;
  };
  if (!inPool && !curve) throw unread();
  const [c, m] = [curve && book(curve), book(coin)];
  const priced = !!c && c.u64(8) > 0n;
  const stands = !pair.full ? "curve" : inPool ? "pool" : priced ? "moving" : "away";
  const [mayhem, cashback] = inPool ? [inPool.flag(243), inPool.flag(244)] : [c!.flag(81), c!.flag(82)];
  const creator = inPool ? inPool.key(211) : c!.key(49);

  const [coins, quote, extra] = inPool ? [amount(coinsIn), amount(quoteIn), inPool.i128(245)] : [0n, 0n, 0n];
  const [left, right] = inPool ? [coins, quote + extra] : [c!.u64(8), c!.u64(16)];
  const supply = mayhem ? (inPool ? MAYHEM_SUPPLY : c!.u64(40)) : m.u64(36);
  const charge = charged(fees, pair.quote.mint.toBase58(), left > 0n ? (right * supply) / left : 0n);
  // A creator may have chosen another rate than the usual one, and may be nobody.
  const own = inPool ? inPool.u64(261) : c!.u64(115);
  if (own > 0n && settings.flag(inPool ? 940 : 1045)) charge.creator = Number(own);
  if (creator.equals(PublicKey.default)) charge.creator = 0;

  const sol = pair.quote.mint.equals(WSOL);
  const houses = inPool
    ? mayhem ? settings.keys(385, 1).concat(settings.keys(418, 7)) : settings.keys(57, 8)
    : mayhem ? settings.keys(483, 1).concat(settings.keys(516, 7)) : settings.keys(41, 1).concat(settings.keys(162, 7));
  return {
    mint: mint.toBase58(),
    decimals: coin.data[44],
    newer: pair.program.equals(TOKEN_2022),
    quote: { mint: pair.quote.mint.toBase58(), decimals: money.data[44], newer: pair.quote.program.equals(TOKEN_2022), tax: taxOf(money, book(clock).u64(16)) },
    at: stands,
    curve: stands !== "curve" ? null : { coins: String(c!.u64(8)), quote: String(c!.u64(16)), left: String(c!.u64(24)), raised: String(c!.u64(32)), holds: String(amount(coinsIn)), toll: String(sol ? settings.u64(146) : 0n) },
    pool: inPool && { coins: String(coins), quote: String(quote), extra: String(extra), owed: String(inPool.u64(271) + inPool.u64(279)), small: inPool.size < 300 },
    rates: charge,
    slice: Number(settings.u64(inPool ? 899 : 997)),
    sliceTo: oneOf(settings.keys(inPool ? 643 : 741, 8), sol),
    cashback: cashback ? { creator: creator.toBase58(), houseTo: oneOf(houses, sol) } : null,
    mayhem,
  };
}
