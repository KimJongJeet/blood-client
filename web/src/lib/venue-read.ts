import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { TOKEN_2022, WSOL } from "./amm.ts";
import { type Book, book, type Get, type Raw, taxOf } from "./book.ts";
import { SOL_MINT, USDC_MINT } from "./token.ts";
import type { Kind, Venue, VenueSide } from "./venue.ts";
import { CPMM, DAMM, RAYDIUM } from "./venue-trade.ts";

// Finds the pools that Raydium and Meteora have for two tokens and reads them, for /api/venues. Nobody is asked for a list:
// the pools are accounts of their programs, and every one of them names its two tokens.

/** Asks a program for its accounts of one size that have these keys in these places. Of each it gets one part. */
export type Find = (program: PublicKey, size: number, keys: [at: number, key: PublicKey][], from: number, to: number) => Promise<{ address: PublicKey; data: Uint8Array }[]>;

interface Now {
  slot: bigint;
  epoch: bigint;
  time: bigint;
}

type Numbers = Pick<Venue, "takes" | "holds">;

interface Layout {
  program: PublicKey;
  size: number;
  /** Where a pool names its two tokens and the accounts that hold them. */
  mints: [number, number];
  vaults: [number, number];
  /** And where it names what else its program wants to see. */
  more: number[];
  /** Where it says how much liquidity it has, if it does. In an empty one there may still lie fees that nobody fetched. */
  liquidity?: number;
  /** Null while it does not let anybody swap. `held` are the accounts of its tokens, then those of `more`. */
  read: (pool: Book, held: Book[], now: Now) => Numbers | null;
}

const WHOLE = 1_000_000_000n;
const inside = (account: Book) => account.u64(64);
const product = (a: bigint, b: bigint): Numbers["holds"] | null => (a > 0n && b > 0n ? { a: String(a), b: String(b) } : null);

const LAYOUTS: Record<Kind, Layout> = {
  raydium: {
    program: RAYDIUM,
    size: 752,
    mints: [400, 432],
    vaults: [336, 368],
    more: [],
    read(pool, [a, b], { time }) {
      const [status, part, whole] = [pool.u64(0), pool.u64(176), pool.u64(184)];
      const open = status === 1n || status === 6n || (status === 7n && time >= pool.u64(224));
      if (!open || whole === 0n || (part * WHOLE) % whole) return null;
      const share = Number((part * WHOLE) / whole);
      // What Raydium has earned here and not fetched yet is no longer the pool's.
      const holds = product(inside(a) - pool.u64(192), inside(b) - pool.u64(200));
      return holds && { holds, takes: [[share, 0], [share, 0]] };
    },
  },
  cpmm: {
    program: CPMM,
    size: 637,
    mints: [168, 200],
    vaults: [72, 104],
    more: [8, 296],
    read(pool, [a, b, settings], { time }) {
      if (pool.u8(329) & 4 || time < pool.u64(373)) return null;
      const owed = (side: number) => pool.u64(341 + side) + pool.u64(357 + side) + pool.u64(397 + side);
      const holds = product(inside(a) - owed(0), inside(b) - owed(8));
      // Millionths. The creator of a pool may take something as well, of both tokens or of one and the same.
      const [share, creator] = [Number(settings.u64(12)) * 1_000, pool.flag(390) ? Number(settings.u64(108)) * 1_000 : 0];
      const only = pool.u8(389);
      const of = (paysB: boolean): [number, number] => (only === 0 || (only === 2) === paysB ? [share + creator, 0] : [share, creator]);
      return holds && { holds, takes: [of(false), of(true)] };
    },
  },
  damm: {
    program: DAMM,
    size: 1112,
    mints: [168, 200],
    vaults: [232, 264],
    more: [],
    liquidity: 360,
    read(pool, _, { slot, time }) {
      const point = pool.u8(480) === 0 ? slot : time;
      if (pool.u8(481) !== 0 || point < pool.u64(472)) return null;
      const share = Number(dammFee(pool, point));
      const mode = pool.u8(484);
      const holds: Numbers["holds"] | null = mode === 2
        ? product(pool.u64(680), pool.u64(688))
        : { liquidity: String(pool.u128(360)), price: String(pool.u128(456)), low: String(pool.u128(424)), high: String(pool.u128(440)) };
      // Of what goes out, unless the pool wants its fee in b alone.
      return holds && { holds, takes: [[0, share], mode === 0 ? [0, share] : [share, 0]] };
    },
  },
};

const KINDS = Object.keys(LAYOUTS) as Kind[];
const Q64 = 1n << 64n;

/** A power of something below one, in parts of 2^64, with the roundings of Meteora's own loop. */
function power(base: bigint, times: number): bigint {
  let result = Q64;
  for (let square = base, left = times; left > 0; left >>= 1, square = (square * square) >> 64n) if (left & 1) result = (result * square) >> 64n;
  return result;
}

/** What a pool of DAMM v2 takes right now, in billionths. Many start high and come down, with time or with the price. */
function dammFee(pool: Book, point: bigint): bigint {
  const [cliff, mode, steps, reduction] = [pool.u64(8), pool.u8(16), BigInt(pool.u16(22)), pool.u64(32)];
  const start = pool.u64(472);
  let passed = 0n;
  if (mode <= 1) {
    const every = pool.u64(24);
    passed = every === 0n ? 0n : (point - start) / every;
  } else if (mode === 3 || mode === 4) {
    const [first, now, step] = [pool.u128(152), pool.u128(456), BigInt(pool.u32(24))];
    passed = point > start + BigInt(pool.u32(28)) ? steps : now <= first || step === 0n ? 0n : ((now - first) * 10_000n) / first / step;
  }
  if (passed > steps) passed = steps;
  const falls = mode === 1 || mode === 4;
  const base = mode === 2 || passed === 0n || reduction === 0n ? cliff : falls ? (cliff * power(Q64 - (reduction << 64n) / 10_000n, Number(passed))) >> 64n : cliff - reduction * passed;
  // On top comes a part that grows while the price jumps around.
  const swing = pool.flag(56) ? (pool.u128(120) * BigInt(pool.u16(72))) ** 2n * BigInt(pool.u32(68)) : 0n;
  const all = base + (swing + 99_999_999_999n) / 100_000_000_000n;
  const most = pool.u8(486) === 0 ? 500_000_000n : 990_000_000n;
  return all < most ? all : most;
}

/** What never changes about a pool. */
interface Spot {
  kind: Kind;
  address: PublicKey;
  mints: [PublicKey, PublicKey];
  vaults: [PublicKey, PublicKey];
  more: PublicKey[];
}

const known = new Map<string, { until: number; spots: Spot[] }>();
const MOST_KNOWN = 3_000;
/** How long the pools of a pair stay known: long if there are any, and a moment if none is there yet. */
const [STAYS_MS, NONE_MS] = [600_000, 15_000];
/** So many of every kind are looked at closely, the deepest ones. */
const CLOSE = 3;
/** Anybody can open a pool, and most hold next to nothing: a swap there would cost more than it brings. With less than
 *  this in it a pool does not count: 0.2 SOL, 20 dollars. */
const LEAST: Record<string, bigint> = { [SOL_MINT]: 200_000_000n, [USDC_MINT]: 20_000_000n };

const spotsAt = async (kind: Kind, keys: [number, PublicKey][], find: Find): Promise<Spot[]> => {
  const { program, size, mints, vaults, more, liquidity } = LAYOUTS[kind];
  const places = [...mints, ...vaults, ...more, liquidity ?? mints[0]];
  const [from, to] = [Math.min(...places), Math.max(...places) + 32];
  return (await find(program, size, keys, from, to)).flatMap(({ address, data }): Spot[] => {
    const pool = book({ data });
    if (liquidity !== undefined && pool.u128(liquidity - from) === 0n) return [];
    const key = (at: number) => pool.key(at - from);
    return [{ kind, address, mints: [key(mints[0]), key(mints[1])], vaults: [key(vaults[0]), key(vaults[1])], more: more.map(key) }];
  });
};

/** The same pools, those first that hold the most of a token. */
async function byDepth(spots: Spot[], token: PublicKey, get: Get): Promise<Spot[]> {
  const held = await inParts(spots.map(({ mints, vaults }) => vaults[mints[0].equals(token) ? 0 : 1]), get);
  const deep = spots.map((spot, i) => ({ spot, has: held[i] ? inside(book(held[i])) : 0n })).filter(({ has }) => has >= (LEAST[token.toBase58()] ?? 1n));
  return deep.sort((x, y) => (x.has < y.has ? 1 : x.has > y.has ? -1 : 0)).map(({ spot }) => spot);
}

/** The pools of two tokens that are worth a look, whichever of the two stands first. */
async function spotsOf(one: PublicKey, other: PublicKey, find: Find, get: Get): Promise<Spot[]> {
  const name = `${one} ${other}`;
  const old = known.get(name);
  if (old && old.until > Date.now()) return old.spots;
  const orders = (kind: Kind): [number, PublicKey][][] => {
    const [a, b] = LAYOUTS[kind].mints;
    return [[[a, one], [b, other]], [[a, other], [b, one]]];
  };
  const all = (await Promise.all(KINDS.flatMap((kind) => orders(kind).map((keys) => spotsAt(kind, keys, find))))).flat();
  const deep = await byDepth(all, other, get);
  const spots = KINDS.flatMap((kind) => deep.filter((spot) => spot.kind === kind).slice(0, CLOSE));
  known.delete(name);
  if (known.size >= MOST_KNOWN) known.delete(known.keys().next().value!);
  known.set(name, { until: Date.now() + (spots.length ? STAYS_MS : NONE_MS), spots });
  return spots;
}

/** As many accounts as one likes, a hundred to a question. */
async function inParts(keys: PublicKey[], get: Get): Promise<(Raw | null)[]> {
  const parts = Array.from({ length: Math.ceil(keys.length / 100) }, (_, i) => keys.slice(i * 100, (i + 1) * 100));
  return (await Promise.all(parts.map(get))).flat();
}

const rank = (mint: PublicKey) => (mint.equals(WSOL) ? 2 : mint.toBase58() === USDC_MINT ? 1 : 0);

/** Every pool of a pair that somebody can swap in right now, as it stands at this moment. */
export async function readVenues(one: PublicKey, other: PublicKey, find: Find, get: Get): Promise<Venue[]> {
  // Whoever asks for the pair the other way round gets the same. SOL or dollars stand second: they tell how deep a pool is.
  const [first, second] = [one, other].sort((x, y) => rank(x) - rank(y) || (String(x) < String(y) ? -1 : 1));
  const spots = await spotsOf(first, second, find, get);
  if (!spots.length) return [];
  const needs = spots.map(({ address, vaults, more }) => [address, ...vaults, ...more]);
  const answer = await get([first, second, SYSVAR_CLOCK_PUBKEY, ...needs.flat()]);
  const [firstMint, secondMint, clock] = answer.splice(0, 3);
  if (!firstMint || !secondMint || !clock) return [];
  const [slot, epoch, time] = [0, 16, 32].map(book(clock).u64);
  return spots.flatMap(({ kind, address, mints, vaults, more }, i) => {
    const [pool, ...held] = answer.splice(0, needs[i].length);
    if (!pool || held.some((account) => !account)) return [];
    const numbers = LAYOUTS[kind].read(book(pool), held.map((account) => book(account!)), { slot, epoch, time });
    if (!numbers) return [];
    const side = (at: 0 | 1): VenueSide => {
      const mint = mints[at].equals(first) ? firstMint : secondMint;
      return { mint: mints[at].toBase58(), newer: mint.owner === TOKEN_2022.toBase58(), tax: taxOf(mint, epoch), vault: vaults[at].toBase58() };
    };
    return [{ kind, address: address.toBase58(), a: side(0), b: side(1), ...numbers, more: more.map(String) }];
  });
}

/** What a coin trades against: the token that stands on the other side of the pool with the most of its coins. */
export async function tradesAgainst(coin: PublicKey, find: Find, get: Get): Promise<PublicKey | null> {
  const all = (await Promise.all(KINDS.flatMap((kind) => LAYOUTS[kind].mints.map((at) => spotsAt(kind, [[at, coin]], find))))).flat();
  const [deepest] = await byDepth(all, coin, get);
  return deepest ? deepest.mints[deepest.mints[0].equals(coin) ? 1 : 0] : null;
}
