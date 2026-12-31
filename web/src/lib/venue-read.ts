import { PublicKey, SYSVAR_CLOCK_PUBKEY } from "@solana/web3.js";
import { TOKEN_2022, WSOL } from "./amm.ts";
import { type Book, book, type Get, type Raw, taxOf, unread } from "./book.ts";
import { PUMP_SWAP } from "./pump-trade.ts";
import { SOL_MINT, USDC_MINT } from "./token.ts";
import type { Kind, Venue, VenueSide } from "./venue.ts";
import { CLMM, CPMM, DAMM, DLMM, ORCA, RAYDIUM, SIGNS } from "./venue-trade.ts";
import { type Bin, type Bins, binFee, LAST_TICK, type Swing, type Tick, tickFee, type Ticks } from "./venue-walk.ts";

// Finds the pools that Raydium, Meteora and Orca have for two tokens and reads them, for /api/venues. Nobody is asked for a list:
// a pool keeps its tokens in accounts of its own, and one that matters is among those who have the most of a coin.

/** Asks a program for its accounts of one size that have these keys in these places. Of each it gets one part. For that somebody
 *  has to go through everything that the program has, and with a large one it takes many seconds. */
export type Find = (program: PublicKey, size: number, keys: [at: number, key: PublicKey][], from: number, to: number) => Promise<{ address: PublicKey; data: Uint8Array }[]>;

/** Names pools that somebody has seen a token traded in, whatever exchange they are of. */
export type Seen = (mint: string) => Promise<PublicKey[]>;
const NOBODY: Seen = async () => [];
/** The accounts with the most of a coin, the fullest one first: where each is, whose it is, and how much is in there. */
export type Held = (coin: PublicKey) => Promise<{ address: PublicKey; owner: PublicKey; amount: bigint }[]>;

interface Now {
  slot: bigint;
  epoch: bigint;
  time: bigint;
}

type Numbers = Pick<Venue, "takes" | "holds">;

/** Some pools have their money in steps along the price, and many steps together in an account of their own: a part. The
 *  parts are counted from the price of one to one. */
interface InParts {
  /** Where the pool says which step has the price now. */
  now: number;
  /** And where a bit for every part that has something in it. Orca has none: there a swap goes through so many parts in a row. */
  bits: number | null;
  /** How far a part reaches. */
  span: (pool: Book) => number;
  address: (pool: PublicKey, part: number, span: number) => PublicKey;
}

/** What a swap of a into b goes through, and what one of b into a. */
type Ways<T> = [T[], T[]];

interface Layout {
  program: PublicKey;
  size: number;
  /** Where a pool names its two tokens and the accounts that hold them. */
  mints: [number, number];
  vaults: [number, number];
  /** And where it names what else its program wants to see, its settings first if it has any. */
  more: number[];
  /** What the program keeps for a pool that the pool does not name. It may not be there, and neither may a part: then nothing
   *  is in it, and a swap still has to bring its address. */
  own?: (pool: PublicKey) => PublicKey;
  /** What its price is read from besides the pool itself. */
  beside: ("vaults" | "settings" | "own")[];
  /** Where it says how much liquidity it has, if it does. In an empty one there may still lie fees that nobody fetched. */
  liquidity?: number;
  parts?: InParts;
  /** Null while it does not let anybody swap. */
  read: (pool: Book, beside: Book[], now: Now, parts: Ways<[number, Book]>) => Numbers | null;
}

const WHOLE = 1_000_000_000n;
const inside = (account: Book) => account.u64(64);
const product = (a: bigint, b: bigint): Numbers["holds"] | null => (a > 0n && b > 0n ? { a: String(a), b: String(b) } : null);

/** Where a program keeps the part of a pool that has this number. */
const partOf = (program: PublicKey, word: string, pool: PublicKey, number: Buffer) => PublicKey.findProgramAddressSync([Buffer.from(word), pool.toBuffer(), number], program)[0];
const inEight = (n: number) => Buffer.from(new BigInt64Array([BigInt(n)]).buffer);
const inFour = (n: number) => Buffer.from(new Int32Array([n]).buffer).reverse();

/** So many bins and ticks are in a part, the last ones those of Orca. */
const [BINS, TICKS, ORCA_TICKS] = [70, 60, 88];
/** So many steps are handed out each way. A swap through more of them would be too much work for one transaction. */
const STEPS = 40;

/** How much a price has swung. After a while without a swap the moves until then count only in part, and later not at all. */
function swingOf(pool: Book, rules: number, places: { moves: number; rest: number; from: number; last: number }, step: number, time: bigint): Swing {
  const [calm, forgets, keeps] = [pool.u16(rules), pool.u16(rules + 2), pool.u16(rules + 4)];
  const [factor, most, idle] = [pool.u32(rules + 6), pool.u32(rules + 10), time - pool.u64(places.last)];
  if (idle < BigInt(calm)) return { factor, most, rest: pool.u32(places.rest), from: pool.i32(places.from) };
  return { factor, most, rest: idle < BigInt(forgets) ? Math.floor((pool.u32(places.moves) * keeps) / 10_000) : 0, from: step };
}

/** The bins with something for a swap, from the one with the price on. */
function binsOf(parts: [number, Book][], now: number, orders: boolean, forward: boolean): Bin[] {
  const all = parts.flatMap(([part, bins]) =>
    Array.from({ length: BINS }, (_, i): Bin => {
      const at = 56 + i * 144;
      const heaps = [bins.u64(at + (forward ? 8 : 0))];
      // The orders of a bin all go one way. Those that somebody has begun to fill are first.
      if (orders && (bins.u8(at + 140) === 0) === forward) heaps.push(bins.u64(at + 128), bins.u64(at + 112));
      return [part * BINS + i, String(bins.u128(at + 16)), ...heaps.filter((heap) => heap > 0n).map(String)];
    }),
  );
  return inOrder(all.filter(([id, , ...heaps]) => heaps.length > 0 && (forward ? id <= now : id >= now)), forward);
}

/** The ticks that a swap comes to, from the price on. */
function ticksOf(parts: [number, Book][], width: number, now: number, forward: boolean): Tick[] {
  const all = parts.flatMap(([part, ticks]) =>
    Array.from({ length: TICKS }, (_, i): Tick[] => {
      const [at, id] = [44 + i * 168, (part * TICKS + i) * width];
      const orders = ticks.u64(at + 124) + ticks.u64(at + 132);
      const used = orders > 0n || ticks.u128(at + 20) > 0n;
      return used && (forward ? id <= now : id > now) ? [[id, String(ticks.i128(at + 4)), String(orders)]] : [];
    }).flat(),
  );
  return inOrder(all, forward);
}

/** The same at Orca. A part of the newer sort leaves out what a tick that nobody uses would have to say. Behind the last tick
 *  that is in use a swap still gets to the end of the parts that it has brought. */
function orcaTicks(parts: [number, Book][], spacing: number, now: number, forward: boolean): Tick[] {
  const all = parts.flatMap(([part, ticks]) => {
    const short = ticks.kind === "11d8f68ee1c7da38";
    let at = short ? 60 : 12;
    return Array.from({ length: ORCA_TICKS }, (_, i): Tick[] => {
      const [id, used, change] = [(part * ORCA_TICKS + i) * spacing, ticks.flag(at), ticks.i128(at + 1)];
      at += used || !short ? 113 : 1;
      return used && (forward ? id <= now : id > now) ? [[id, String(change), "0"]] : [];
    }).flat();
  });
  const last = parts.at(-1);
  const end = last && (forward ? Math.max(last[0] * ORCA_TICKS * spacing, -LAST_TICK) : Math.min((last[0] + 1) * ORCA_TICKS * spacing - 1, LAST_TICK));
  return [...inOrder(all, forward), ...(end !== undefined && all.length < STEPS ? [[end, "0", "0"] as Tick] : [])];
}

/** How much a price has swung at Orca, which keeps it beside the pool, and after an hour counts anew in any case. */
function orcaSwing(rules: Book, group: number, time: bigint): Swing {
  const [calm, forgets, keeps, factor, most] = [rules.u16(48), rules.u16(50), rules.u16(52), rules.u32(54), rules.u32(58)];
  const [counted, jumped] = [rules.u64(82), rules.u64(90)];
  const idle = time - counted > 3_600n ? time : time - (counted > jumped ? counted : jumped);
  if (idle < BigInt(calm)) return { factor, most, rest: rules.u32(98), from: rules.i32(102) };
  return { factor, most, rest: idle < BigInt(forgets) ? Math.floor((rules.u32(106) * keeps) / 10_000) : 0, from: group };
}

const inOrder = <T extends Bin | Tick>(steps: T[], forward: boolean) => steps.sort(([x], [y]) => (forward ? y - x : x - y)).slice(0, STEPS);

const LAYOUTS: Record<Kind, Layout> = {
  raydium: {
    program: RAYDIUM,
    size: 752,
    mints: [400, 432],
    vaults: [336, 368],
    more: [],
    beside: ["vaults"],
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
    beside: ["vaults", "settings"],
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
  clmm: {
    program: CLMM,
    size: 1544,
    mints: [73, 105],
    vaults: [137, 169],
    more: [9, 201],
    beside: ["settings"],
    liquidity: 237,
    parts: { now: 269, bits: 904, span: (pool) => TICKS * pool.u16(235), address: (pool, part, span) => partOf(CLMM, "tick_array", pool, inFour(part * span)) },
    read(pool, [settings], { time }, [down, up]) {
      if (pool.u8(389) & 16 || time <= pool.u64(1080)) return null;
      const [at, width] = [pool.i32(269), pool.u16(235)];
      const group = Math.floor(at / width);
      const swing = pool.u32(1102) === 0 ? null : swingOf(pool, 1096, { from: 1110, rest: 1114, moves: 1118, last: 1122 }, group, time);
      const takesIn = (["paid", "a", "b"] as const)[pool.u8(390)] ?? "paid";
      const holds: Ticks = {
        ...{ at, width, root: String(pool.u128(253)), liquidity: String(pool.u128(237)), base: settings.u32(47), swing, takesIn },
        ...{ down: ticksOf(down, width, at, true), up: ticksOf(up, width, at, false) },
      };
      const share = Number(tickFee(holds, group)) * 1_000;
      return { holds, takes: [takesIn === "b" ? [0, share] : [share, 0], takesIn === "a" ? [0, share] : [share, 0]] };
    },
  },
  damm: {
    program: DAMM,
    size: 1112,
    mints: [168, 200],
    vaults: [232, 264],
    more: [],
    beside: [],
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
  dlmm: {
    program: DLMM,
    size: 904,
    mints: [88, 120],
    vaults: [152, 184],
    more: [552],
    beside: [],
    parts: { now: 76, bits: 584, span: () => BINS, address: (pool, part) => partOf(DLMM, "bin_array", pool, inEight(part)) },
    read(pool, _, { slot, time }, [down, up]) {
      // Two of the four sorts of pools open at a time of their own.
      const waits = [1, 2].includes(pool.u8(75)) && (pool.u8(86) === 0 ? slot : time) < pool.u64(816);
      if (pool.u8(82) !== 0 || waits) return null;
      const [at, width, sort] = [pool.i32(76), pool.u16(80), pool.u8(35)];
      const rewards = [264, 408].some((reward) => !pool.key(reward).equals(PublicKey.default));
      const orders = sort === 2 || (sort === 0 && !rewards);
      const holds: Bins = {
        ...{ at, width, base: pool.u16(8) * width * 10 ** (1 + pool.u8(34)), inB: pool.u8(36) === 1 },
        swing: swingOf(pool, 10, { moves: 40, rest: 44, from: 48, last: 56 }, at, time),
        ...{ down: binsOf(down, at, orders, true), up: binsOf(up, at, orders, false) },
      };
      const share = Number(binFee(holds, at));
      return { holds, takes: [holds.inB ? [0, share] : [share, 0], [share, 0]] };
    },
  },
  orca: {
    program: ORCA,
    size: 653,
    mints: [101, 181],
    vaults: [133, 213],
    more: [],
    own: (pool) => PublicKey.findProgramAddressSync([Buffer.from("oracle"), pool.toBuffer()], ORCA)[0],
    beside: ["own"],
    liquidity: 49,
    parts: { now: 81, bits: null, span: (pool) => ORCA_TICKS * pool.u16(41), address: (pool, part, span) => partOf(ORCA, "tick_array", pool, Buffer.from(String(part * span))) },
    read(pool, [rules], { time }, [down, up]) {
      // Only a pool with a fee that moves has rules for it, and a day from which on it lets anybody swap.
      if (time < rules.u64(40)) return null;
      const [at, spacing, wide] = [pool.i32(81), pool.u16(41), rules.u16(62)];
      const width = wide || spacing;
      const group = Math.floor(at / width);
      const holds: Ticks = {
        ...{ at, width, root: String(pool.u128(65)), liquidity: String(pool.u128(49)), base: pool.u16(45), swing: wide ? orcaSwing(rules, group, time) : null, takesIn: "paid", orca: true },
        ...{ down: orcaTicks(down, spacing, at, true), up: orcaTicks(up, spacing, at, false) },
      };
      const share = Number(tickFee(holds, group)) * 1_000;
      return { holds, takes: [[share, 0], [share, 0]] };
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

/** So many parts are looked at each way, and so many of Orca, which wants to see three. */
const [PARTS, ROW] = [2, 3];

/** The next parts with something in them, from the one with the price on. The few pools with a price so far out that it has
 *  its bits elsewhere are left out. */
function waysOf({ now, bits, span }: InParts, pool: Book): Ways<number> {
  const [at, wide] = [pool.i32(now), span(pool)];
  const here = Math.floor(at / wide);
  if (bits === null) {
    // On the way up Orca begins with the tick behind the price, and that one may already be in the next part.
    const from = [here, Math.floor((at + wide / ORCA_TICKS) / wide)];
    const isThere = (part: number) => part * wide <= LAST_TICK && (part + 1) * wide > -LAST_TICK;
    return [-1, 1].map((by, way) => Array.from({ length: ROW }, (_, i) => from[way] + i * by).filter(isThere)) as Ways<number>;
  }
  const next = (by: number) => {
    const found: number[] = [];
    for (let part = here; Math.abs(part + 0.5) < 512 && found.length < PARTS; part += by) {
      const bit = part + 512;
      if ((pool.u8(bits + (bit >> 3)) >> (bit & 7)) & 1) found.push(part);
    }
    return found;
  };
  return [next(-1), next(1)];
}

/** What never changes about a pool, and the parts of it that were looked at last. */
interface Spot {
  kind: Kind;
  address: PublicKey;
  mints: [PublicKey, PublicKey];
  vaults: [PublicKey, PublicKey];
  more: PublicKey[];
  parts: Map<number, PublicKey>;
}

const known = new Map<string, { until: number; spots: Spot[] }>();
const MOST_KNOWN = 3_000;
/** How long the pools of a pair stay known: long if there are any, a moment if none is there yet, and less if not everybody
 *  could say what he has. */
const [STAYS_MS, NONE_MS, PART_MS] = [600_000, 15_000, 2_000];
/** So many of every kind are looked at closely, the deepest ones. */
const CLOSE = 3;
/** Anybody can open a pool, and most hold next to nothing: a swap there would cost more than it brings. With less than
 *  this in it a pool does not count: 0.2 SOL, 20 dollars. */
const LEAST: Record<string, bigint> = { [SOL_MINT]: 200_000_000n, [USDC_MINT]: 20_000_000n };

/** A pool, out of its account or out of the part that starts at `from`. Nothing if nobody has put anything into it. */
function spotIn(kind: Kind, address: PublicKey, data: Uint8Array, from = 0): Spot[] {
  const { mints, vaults, more, own, liquidity } = LAYOUTS[kind];
  const pool = book({ data });
  if (liquidity !== undefined && pool.u128(liquidity - from) === 0n) return [];
  const key = (at: number) => pool.key(at - from);
  return [{ kind, address, mints: [key(mints[0]), key(mints[1])], vaults: [key(vaults[0]), key(vaults[1])], more: [...more.map(key), ...(own ? [own(address)] : [])], parts: new Map() }];
}

const spotsAt = async (kind: Kind, keys: [number, PublicKey][], find: Find): Promise<Spot[]> => {
  const { program, size, mints, vaults, more, liquidity } = LAYOUTS[kind];
  const places = [...mints, ...vaults, ...more, liquidity ?? mints[0]];
  const [from, to] = [Math.min(...places), Math.max(...places) + 32];
  return (await find(program, size, keys, from, to)).flatMap(({ address, data }) => spotIn(kind, address, data, from));
};

/** Of the pools that a coin was seen in, so many are looked up, the deepest ones. */
const MOST_SEEN = 60;
/** A pool with less than this part of what the fullest one has of a coin is not worth a look. */
const SCARCE = 1_000n;
const KEEPERS = new Map(Object.entries(SIGNS).map(([kind, keeper]) => [keeper.toBase58(), kind as Kind]));
const POOLS_OF = new Set([PUMP_SWAP, ...KINDS.map((kind) => LAYOUTS[kind].program)].map(String));

/** What is known around a coin. */
interface Near {
  spots: Spot[];
  /** The programs that have one more pool of it, or may have one, and only they can say which. */
  hidden: Kind[];
  /** Whether everybody has answered. */
  whole: boolean;
}

const nearby = new Map<string, { until: number; near: Promise<Near> }>();

/**
 * The pools of a coin, or of two sorts of money. In some programs the account with the coins of a pool belongs to the pool
 * itself. In the others one address keeps them for all pools, and then it is only known that there is one, until somebody has
 * seen the coin traded there. Money lies in so many pools that this says nothing. Without `held` every program may have some.
 */
async function lookAround(coins: PublicKey[], get: Get, seen: Seen, held?: Held): Promise<Near> {
  const [lists, rich] = await Promise.all([
    Promise.all(coins.map((coin) => seen(coin.toBase58()))),
    Promise.all(held ? coins.map((coin) => held(coin).catch(() => null)) : []),
  ]);
  const full = rich.flatMap((some) => some ?? []);
  const owners = full.map(({ owner }) => owner).filter((owner) => !KEEPERS.has(owner.toBase58()) && !PublicKey.isOnCurve(owner.toBytes()));
  const places = [...new Map([...lists.flatMap((list) => list.slice(0, MOST_SEEN)), ...owners].map((place) => [place.toBase58(), place])).values()];
  const accounts = await inParts(places, get, places);
  const spots = accounts.flatMap((pool, i) => {
    const kind = pool && KINDS.find((one) => LAYOUTS[one].program.toBase58() === pool.owner && LAYOUTS[one].size === pool.data.length);
    return kind ? spotIn(kind, places[i], pool.data) : [];
  });
  const whole = !accounts.includes(undefined) && !rich.includes(null);
  if (!held || coins.length > 1) return { spots, hidden: held ? [] : KINDS, whole };

  const pools = new Set([...KEEPERS.keys(), ...places.filter((_, i) => POOLS_OF.has(accounts[i]?.owner ?? "")).map(String)]);
  const most = full.find(({ owner }) => pools.has(owner.toBase58()))?.amount ?? 0n;
  const named = new Set(spots.flatMap(({ vaults }) => vaults.map(String)));
  const nameless = full.filter(({ address, amount }) => amount * SCARCE >= most && !named.has(address.toBase58()));
  const hidden = new Set(nameless.flatMap(({ owner }) => KEEPERS.get(owner.toBase58()) ?? []));
  return { spots, hidden: [...hidden], whole };
}

/** The same, but nobody looks around again right after somebody has. */
function near(coins: PublicKey[], get: Get, seen: Seen, held?: Held): Promise<Near> {
  const name = coins.join(" ");
  const old = nearby.get(name);
  if (old && old.until > Date.now()) return old.near;
  const now = { until: Date.now() + STAYS_MS, near: lookAround(coins, get, seen, held) };
  now.near.then(({ spots, whole }) => (now.until = Date.now() + staysFor(spots, whole)), () => (now.until = 0));
  nearby.delete(name);
  if (nearby.size >= MOST_KNOWN) nearby.delete(nearby.keys().next().value!);
  nearby.set(name, now);
  return now.near;
}

const staysFor = (spots: Spot[], whole: boolean) => (!whole ? PART_MS : spots.length ? STAYS_MS : NONE_MS);

/** Once there is a pool, nobody waits longer than this for the programs that are still looking. The next one who asks has theirs. */
const MORE_MS = 250;

/**
 * Those that are there and everything else that is found, each pool once, and whether everybody has answered. A program that is
 * slow or cannot be asked does not hide the pools of the others, nor those that were found `before`, but if there is nothing at
 * all, it is not known that there is nothing.
 */
function gather({ spots: there, whole }: Pick<Near, "spots" | "whole">, asked: Promise<Spot[]>[], before: Spot[] = []): Promise<Pick<Near, "spots" | "whole">> {
  return new Promise((resolve, reject) => {
    const found = [...there];
    let [open, failed] = [asked.length, whole ? null : (unread() as unknown)];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      clearTimeout(timer);
      const isWhole = !open && failed === null;
      const spots = [...new Map([...found, ...(isWhole ? [] : before)].map((spot) => [spot.address.toBase58(), spot] as const)).values()];
      if (spots.length || isWhole) resolve({ spots, whole: isWhole });
      else reject(failed ?? unread());
    };
    const look = () => void (open ? (timer ??= found.length ? setTimeout(finish, MORE_MS) : undefined) : finish());
    for (const one of asked) one.then((some) => found.push(...some), (error) => (failed = error)).then(() => (open--, look()));
    look();
  });
}

/** The same pools, those first that hold the most of a token, and last those where nobody can tell. */
async function byDepth(spots: Spot[], token: PublicKey, get: Get): Promise<{ spot: Spot; has: bigint | null }[]> {
  const vaults = spots.map(({ mints, vaults }) => vaults[mints[0].equals(token) ? 0 : 1]);
  const held = await inParts(vaults, get, vaults);
  const all = spots.map((spot, i) => ({ spot, has: held[i] === undefined ? null : held[i] ? inside(book(held[i])) : 0n }));
  const depth = (has: bigint | null) => has ?? -1n;
  return all.filter(({ has }) => has === null || has >= (LEAST[token.toBase58()] ?? 1n)).sort((x, y) => (depth(x.has) < depth(y.has) ? 1 : depth(x.has) > depth(y.has) ? -1 : 0));
}

/** The pools of two tokens that are worth a look, whichever of the two stands first. */
async function spotsOf(one: PublicKey, other: PublicKey, find: Find, get: Get, seen: Seen, held?: Held): Promise<Spot[]> {
  const name = `${one} ${other}`;
  const old = known.get(name);
  if (old && old.until > Date.now()) return old.spots;
  const orders = (kind: Kind): [number, PublicKey][][] => {
    const [a, b] = LAYOUTS[kind].mints;
    return [[[a, one], [b, other]], [[a, other], [b, one]]];
  };
  const ofBoth = ({ mints }: Spot) => [one, other].every((mint) => mints.some((its) => its.equals(mint)));
  // The pools of two sorts of money are filed under one of them, and nobody says under which.
  const { spots: there, hidden, whole } = await near(rank(one) ? [one, other] : [one], get, seen, held);
  const asked = hidden.flatMap((kind) => orders(kind).map((keys) => spotsAt(kind, keys, find)));
  const all = await gather({ spots: there.filter(ofBoth), whole }, asked, old?.spots);
  const deep = (await byDepth(all.spots, other, get)).map(({ spot }) => spot);
  const spots = KINDS.flatMap((kind) => deep.filter((spot) => spot.kind === kind).slice(0, CLOSE));
  known.delete(name);
  if (known.size >= MOST_KNOWN) known.delete(known.keys().next().value!);
  known.set(name, { until: Date.now() + staysFor(spots, all.whole), spots });
  return spots;
}

/** As many accounts as one likes, a hundred to a question. */
async function inParts(keys: PublicKey[], get: Get, still?: PublicKey[]): Promise<(Raw | null | undefined)[]> {
  const parts = Array.from({ length: Math.ceil(keys.length / 100) }, (_, i) => keys.slice(i * 100, (i + 1) * 100));
  return (await Promise.all(parts.map((part) => get(part, still)))).flat();
}

/** So often a pool is asked before its parts are taken as they are. */
const TURNS = 3;

const rank = (mint: PublicKey) => (mint.equals(WSOL) ? 2 : mint.toBase58() === USDC_MINT ? 1 : 0);

/**
 * Every pool of a pair that somebody can swap in right now, as it stands at this moment. A pool that cannot be read right now
 * is left out, but if that leaves none, it throws: then it is not known whether there is one.
 */
export async function readVenues(one: PublicKey, other: PublicKey, find: Find, get: Get, seen = NOBODY, held?: Held): Promise<Venue[]> {
  // Whoever asks for the pair the other way round gets the same. SOL or dollars stand second: they tell how deep a pool is.
  const [first, second] = [one, other].sort((x, y) => rank(x) - rank(y) || (String(x) < String(y) ? -1 : 1));
  const spots = await spotsOf(first, second, find, get, seen, held);
  if (!spots.length) return [];
  const { mints: [firstMint, secondMint], clock, looks } = await lookAt(spots, [first, second], get);
  if (firstMint === undefined || secondMint === undefined || clock === undefined) throw unread();
  if (!firstMint || !secondMint || !clock) return [];
  const [slot, epoch, time] = [0, 16, 32].map(book(clock).u64);
  const venues = looks.flatMap(({ spot: { kind, address, mints, vaults, more }, pool, beside, ways }) => {
    if (!pool || beside.some((account) => !account)) return [];
    const parts = ways.map((way) => way.map(({ part, account }) => [part, book(account)])) as Ways<[number, Book]>;
    const numbers = LAYOUTS[kind].read(book(pool), beside.map((account) => book(account!)), { slot, epoch, time }, parts);
    if (!numbers) return [];
    const side = (at: 0 | 1): VenueSide => {
      const mint = mints[at].equals(first) ? firstMint : secondMint;
      return { mint: mints[at].toBase58(), newer: mint.owner === TOKEN_2022.toBase58(), tax: taxOf(mint, epoch), vault: vaults[at].toBase58() };
    };
    const steps = ways.map((way) => way.map(({ address }) => address.toBase58())) as Ways<string>;
    return [{ kind, address: address.toBase58(), a: side(0), b: side(1), ...numbers, more: more.map(String), steps }];
  });
  if (!venues.length && looks.some(({ pool, beside }) => [pool, ...beside].includes(undefined))) throw unread();
  return venues;
}

interface Look {
  spot: Spot;
  pool: Raw | null | undefined;
  beside: (Raw | null | undefined)[];
  ways: Ways<{ part: number; address: PublicKey; account: Raw }>;
}

/** What an account is read as that is not there, if its program takes that for an empty one. */
const NOTHING: Raw = { owner: "", data: new Uint8Array() };

/** All that the pools consist of, with the two tokens and the clock, everything as it was at one and the same moment. */
async function lookAt(spots: Spot[], tokens: PublicKey[], get: Get): Promise<{ mints: (Raw | null | undefined)[]; clock: Raw | null | undefined; looks: Look[] }> {
  const besides = spots.map(({ kind, vaults, more }) => LAYOUTS[kind].beside.flatMap((what) => (what === "vaults" ? vaults : more.slice(0, 1))));
  const still = [...tokens, ...spots.flatMap(({ kind, more }) => (LAYOUTS[kind].own ? [] : more))];
  for (let turn = 1; ; turn++) {
    // While this one waits for its answer, another one may put other parts in there.
    const known = spots.map(({ parts }) => parts);
    const needs = spots.map(({ address }, i) => [address, ...besides[i], ...known[i].values()]);
    const [one, other, clock, ...rest] = await get([...tokens, SYSVAR_CLOCK_PUBKEY, ...needs.flat()], still);
    let missed = false;
    const looks = spots.map((spot, i): Look => {
      const { parts, own } = LAYOUTS[spot.kind];
      const [pool, ...others] = rest.splice(0, needs[i].length);
      const accounts = own ? others.map((account) => (account === null ? NOTHING : account)) : others;
      const beside = accounts.splice(0, besides[i].length);
      if (!parts || !pool) return { spot, pool, beside, ways: [[], []] };
      const wanted = waysOf(parts, book(pool));
      const all = [...new Set(wanted.flat())];
      if (all.some((part) => !known[i].has(part))) {
        const span = parts.span(book(pool));
        // The price may stand right between two parts, and come back to one that it has just left.
        const left = [...known[i].keys()].filter((part) => !all.includes(part)).slice(0, PARTS);
        spot.parts = new Map([...all, ...left].map((part) => [part, known[i].get(part) ?? parts.address(spot.address, part, span)]));
        missed = true;
      }
      const seen = new Map([...known[i]].map(([part, address], n) => [part, { part, address, account: accounts[n] }]));
      // Behind one that is not known no swap gets any further.
      const ways = wanted.map((way) => {
        const end = way.findIndex((part) => !seen.get(part)?.account);
        return (end < 0 ? way : way.slice(0, end)).map((part) => seen.get(part)!);
      });
      return { spot, pool, beside, ways: ways as Look["ways"] };
    });
    // The first time nobody knows the parts yet, and later the price may have moved on to another one. Then it all starts over.
    if (!missed || turn === TURNS) return { mints: [one, other], clock, looks };
  }
}

/** What a coin trades against: the token that stands on the other side of the pool with the most of its coins. */
export async function tradesAgainst(coin: PublicKey, find: Find, get: Get, seen = NOBODY, held?: Held): Promise<PublicKey | null> {
  const around = await near([coin], get, seen, held);
  const { spots } = await gather(around, around.hidden.flatMap((kind) => LAYOUTS[kind].mints.map((at) => spotsAt(kind, [[at, coin]], find))));
  const [deepest] = await byDepth(spots, coin, get);
  if (deepest?.has === null) throw unread();
  return deepest ? deepest.spot.mints[deepest.spot.mints[0].equals(coin) ? 1 : 0] : null;
}
