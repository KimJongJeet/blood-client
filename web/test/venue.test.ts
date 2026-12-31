import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { PublicKey } from "@solana/web3.js";
import type { Get } from "../src/lib/book.ts";
import { USDC_MINT } from "../src/lib/token.ts";
import { fillAt, type Kind, type Venue } from "../src/lib/venue.ts";
import { LAST_TICK, orcaRootAt, type Ticks } from "../src/lib/venue-walk.ts";
import { type Find, type Held, readVenues, tradesAgainst } from "../src/lib/venue-read.ts";
import { venueSwap, workOf } from "../src/lib/venue-trade.ts";
import { took } from "./clock.ts";

// The pools of Raydium, Meteora and Orca. The accounts are recorded from mainnet, and beside them stands what the programs there
// made of a swap at the same moment, so every figure here has to come out to the last unit.

interface Pair {
  coin: string;
  other: string;
  accounts: Record<string, [owner: string, length: number, bytes: string]>;
  pools: { kind: Kind; address: string; mints: [string, string]; vaults: [string, string] }[];
  trades: { venue: string; forward: boolean; amount: string; out: string; units?: number }[];
}

const SIZES: Record<Kind, number> = { raydium: 752, cpmm: 637, clmm: 1544, damm: 1112, dlmm: 904, orca: 653 };
const pairs: Pair[] = JSON.parse(readFileSync(new URL("./fixtures/venues.json", import.meta.url), "utf8"));
/** The long accounts are packed, and none of the others has the zeros at its end. */
function bytesOf([, length, text]: [string, number, string]): Buffer {
  const bytes = Buffer.from(text, "base64");
  return Buffer.concat([length > 4_000 ? inflateRawSync(bytes) : bytes], length);
}

/** The chain as it was when a pair was recorded. */
function chainOf({ accounts }: Pick<Pair, "accounts">): { find: Find; get: Get; asked: number[] } {
  const asked: number[] = [];
  return {
    asked,
    find: async (program, size, keys, from, to) => {
      asked.push(size);
      return Object.entries(accounts)
        .filter(([, account]) => account[0] === program.toBase58() && account[1] === size)
        .map(([address, account]) => ({ address: new PublicKey(address), data: bytesOf(account) }))
        .filter(({ data }) => keys.every(([at, key]) => key.equals(new PublicKey(data.subarray(at, at + 32)))))
        .map(({ address, data }) => ({ address, data: data.subarray(from, to) }));
    },
    get: async (keys) => keys.map((key) => accounts[key.toBase58()] ?? null).map((account) => account && { owner: account[0], data: bytesOf(account) }),
  };
}

const read = (pair: Pair) => {
  const { find, get } = chainOf(pair);
  return readVenues(new PublicKey(pair.coin), new PublicKey(pair.other), find, get);
};

test("a swap brings what the chain says, to the last unit", async () => {
  const kinds = new Set<Kind>();
  let [count, most] = [0, 0];
  for (const pair of pairs) {
    const venues = await read(pair);
    for (const { venue, forward, amount, out, units = 0 } of pair.trades) {
      const at = venues.find(({ address }) => address === venue);
      assert.ok(at, `${venue} is not found`);
      const fill = fillAt(at, BigInt(amount), forward);
      assert.equal(fill?.out, BigInt(out), `${at.kind} ${venue} ${forward} ${amount}`);
      assert.ok(units <= workOf(fill!.turns), `${at.kind} ${venue}: ${units} units for ${fill!.turns} turns`);
      most = Math.max(most, fill!.turns);
      kinds.add(at.kind);
      count++;
    }
  }
  assert.ok(count >= 110 && most >= 45, `only ${count} swaps, ${most} turns`);
  assert.deepEqual([...kinds].sort(), ["clmm", "cpmm", "damm", "dlmm", "orca", "raydium"]);
});

test("whoever asks for a pair the other way round gets the same pools", async () => {
  const [pair] = pairs;
  const { find, get } = chainOf(pair);
  assert.deepEqual(await readVenues(new PublicKey(pair.other), new PublicKey(pair.coin), find, get), await read(pair));
});

test("nothing comes of nothing, and a larger swap pays worse", async () => {
  for (const pair of pairs) {
    for (const venue of await read(pair)) {
      for (const forward of [true, false]) {
        assert.equal(fillAt(venue, 0n, forward), null);
        const [small, large] = [10n ** 6n, 10n ** 8n].map((amount) => fillAt(venue, amount, forward));
        // What a small one loses by rounding is no matter of its size.
        if (small && large && small.out > 100_000n) assert.ok(large.out <= (small.out + 1n) * 100n && large.impact >= small.impact - 1e-4);
      }
    }
  }
});

test("a swap that goes further than the known steps has no price", async () => {
  const kinds = new Set<Kind>();
  for (const pair of pairs) {
    for (const venue of await read(pair)) {
      if (!venue.steps.some((some) => some.length)) continue;
      // In a pool whose ticks lie at the two ends of all prices there is always more.
      if (Math.abs((venue.holds as Ticks).down?.at(-1)?.[0] ?? 0) === LAST_TICK) continue;
      for (const forward of [true, false]) assert.equal(fillAt(venue, 10n ** 19n, forward), null);
      kinds.add(venue.kind);
    }
  }
  assert.deepEqual([...kinds].sort(), ["clmm", "dlmm", "orca"]);
});

test("a pool with next to nothing in it does not count", async () => {
  const pair = pairs.find(({ pools }) => pools.length)!;
  const poor = Object.fromEntries(
    Object.entries(pair.accounts).map(([address, account]): [string, Pair["accounts"][string]] => {
      if (!pair.pools.some(({ vaults }) => vaults.includes(address))) return [address, account];
      const bytes = bytesOf(account);
      bytes.writeBigUInt64LE(1_000_000n, 64);
      return [address, [account[0], account[1], bytes.toString("base64")]];
    }),
  );
  // Under another name, because the pools of a pair stay known for a while.
  const { find, get } = chainOf({ accounts: poor });
  const coin = new PublicKey(pair.coin);
  assert.equal(await tradesAgainst(coin, async () => [], get), null);
  const against = await tradesAgainst(coin, find, get);
  assert.equal(against?.toBase58(), pair.other);
});

/** The pools of a pair stay known for a while, so each of these tests looks at a pair under names of its own. */
function renamed({ accounts, pools, coin }: Pair): { chain: ReturnType<typeof chainOf>; coin: PublicKey; other: PublicKey; pools: Pair["pools"] } {
  const [was, is] = [new PublicKey(coin), PublicKey.unique()];
  const swap = ([owner, length, text]: Pair["accounts"][string]): Pair["accounts"][string] => {
    const bytes = bytesOf([owner, length, text]);
    for (let at = bytes.indexOf(was.toBuffer()); at >= 0; at = bytes.indexOf(was.toBuffer(), at + 32)) is.toBuffer().copy(bytes, at);
    return [owner, length, (length > 4_000 ? deflateRawSync(bytes) : bytes).toString("base64")];
  };
  const other = pools[0].mints.find((mint) => mint !== coin)!;
  const all = Object.fromEntries(Object.entries(accounts).map(([address, account]) => [address === coin ? is.toBase58() : address, swap(account)]));
  return { chain: chainOf({ accounts: all }), coin: is, other: new PublicKey(other), pools };
}
const withPools = pairs.filter(({ pools }) => pools.length);

test("one program that does not answer does not hide the pools of the others", async () => {
  for (const pair of withPools) {
    const whole = renamed(pair);
    const all = (await readVenues(whole.coin, whole.other, whole.chain.find, whole.chain.get)).map(({ kind }) => kind);
    for (const gone of new Set(all)) {
      const { chain: { find, get }, coin, other } = renamed(pair);
      const deaf: Find = (program, size, ...rest) => (size === SIZES[gone] ? Promise.reject(new Error("no answer")) : find(program, size, ...rest));
      const left = all.filter((kind) => kind !== gone);
      const asked = readVenues(coin, other, deaf, get);
      // Without any pool it has to say that it does not know, not that there is none.
      if (left.length) assert.deepEqual((await asked).map(({ kind }) => kind), left);
      else await assert.rejects(asked, /no answer/);
    }
  }
});

test("pools that were found once stay while nobody can look for them, and go when they are gone", async () => {
  const deaf: Find = async () => Promise.reject(new Error("no answer"));
  const { now } = Date;
  try {
    for (const pair of withPools) {
      Date.now = now;
      const { chain: { find, get }, coin, other } = renamed(pair);
      const read = async (by: Find) => (await readVenues(coin, other, by, get)).map(({ address }) => address);
      const all = await read(find);
      assert.ok(all.length);
      // The list is old by then.
      Date.now = () => now() + 11 * 60_000;
      assert.deepEqual(await read(deaf), all);
      Date.now = () => now() + 22 * 60_000;
      assert.deepEqual(await read(async () => []), []);
    }
  } finally {
    Date.now = now;
  }
});

test("the pools of two sorts of money are found under whichever of them they are filed", async () => {
  const [{ coin, other, pools, accounts }] = pairs;
  const [was, dollars, sol] = [new PublicKey(coin), new PublicKey(USDC_MINT), new PublicKey(other)];
  const { get } = chainOf({ accounts });
  // The same pools, as if their coin were dollars.
  const inDollars: Get = async (keys) =>
    (await get(keys.map((key) => (key.equals(dollars) ? was : key)))).map((account) => {
      const data = account && Buffer.from(account.data);
      const at = data ? data.indexOf(was.toBuffer()) : -1;
      if (at >= 0) dollars.toBuffer().copy(data!, at);
      return account && { ...account, data: data! };
    });
  const deaf: Find = () => Promise.reject(new Error("nobody answers"));
  const seen = async (mint: string) => (mint === other ? pools.map(({ address }) => new PublicKey(address)) : []);
  const found = await readVenues(dollars, sol, deaf, inDollars, seen);
  assert.deepEqual(found.map(({ address }) => address).sort(), pools.map(({ address }) => address).sort());
  assert.ok(found.every(({ a, b }) => [a.mint, b.mint].includes(USDC_MINT)));
});

test("pools that somebody has seen are found without asking the programs", async () => {
  for (const pair of withPools) {
    const { chain: { find, get }, coin, other, pools } = renamed(pair);
    const all = await readVenues(coin, other, find, get);
    const again = renamed(pair);
    // One of them is no pool at all, and is passed over.
    const seen = async (mint: string) => (mint === again.coin.toBase58() ? [...pools.map(({ address }) => new PublicKey(address)), again.other] : []);
    const deaf: Find = async () => Promise.reject(new Error("no answer"));
    const found = await readVenues(again.coin, again.other, deaf, again.chain.get, seen);
    assert.deepEqual(found.map(({ address }) => address), all.map(({ address }) => address));
    assert.equal((await tradesAgainst(again.coin, deaf, again.chain.get, seen))?.toBase58(), other.toBase58());
  }
});

/** Who has the most of a coin, out of the vaults of a pair. In those of `other` there is another amount than it was. */
async function heldIn({ get }: ReturnType<typeof chainOf>, pools: Pair["pools"], coin: PublicKey, other: Record<string, bigint> = {}): ReturnType<Held> {
  const vaults = pools.flatMap((pool) => pool.vaults).map((vault) => new PublicKey(vault));
  const accounts = (await get(vaults)).map((account) => Buffer.from(account!.data));
  const rows = accounts.map((data, i) => ({ address: vaults[i], mint: data.subarray(0, 32), owner: new PublicKey(data.subarray(32, 64)), amount: other[vaults[i].toBase58()] ?? data.readBigUInt64LE(64) }));
  return rows.filter(({ mint }) => mint.equals(coin.toBuffer())).sort((x, y) => (x.amount < y.amount ? 1 : -1));
}
/** In these programs the vaults do not say which pool they are of. */
const KEPT: Kind[] = ["raydium", "cpmm", "damm"];
const addressesOf = (some: { address: string }[]) => some.map(({ address }) => address).sort();

test("the pools of a coin are found by who has the most of it, and only one that nobody can name is looked for in its program", async () => {
  const kinds = new Set<Kind>();
  for (const pair of withPools) {
    const [first, second] = [renamed(pair), renamed(pair)];
    const alike = Object.fromEntries(pair.pools.flatMap(({ vaults }) => vaults).map((vault, i) => [vault, 1_000n + BigInt(i)]));
    const found = await readVenues(first.coin, first.other, first.chain.find, first.chain.get, undefined, (coin) => heldIn(first.chain, pair.pools, coin, alike));
    assert.deepEqual(addressesOf(found), addressesOf(pair.pools));
    const kept = pair.pools.map(({ kind }) => kind).filter((kind) => KEPT.includes(kind));
    assert.deepEqual([...new Set(first.chain.asked)].sort(), [...new Set(kept)].map((kind) => SIZES[kind]).sort());
    // Whoever has seen the coin traded there can name it.
    const seen = async () => pair.pools.map(({ address }) => new PublicKey(address));
    const named = await readVenues(second.coin, second.other, second.chain.find, second.chain.get, seen, (coin) => heldIn(second.chain, pair.pools, coin, alike));
    assert.deepEqual([addressesOf(named), second.chain.asked], [addressesOf(pair.pools), []]);
    for (const { kind } of found) kinds.add(kind);
  }
  assert.deepEqual([...kinds].sort(), ["clmm", "cpmm", "damm", "dlmm", "orca", "raydium"]);
});

test("nobody goes through a whole program for a pool with next to nothing of the coin, nor for a coin that lies in none", async () => {
  const pair = withPools.find(({ pools }) => new Set(pools.map(({ kind }) => kind)).size > 1)!;
  const [deep, poor] = pair.pools;
  const { chain, coin, other } = renamed(pair);
  const seen = async () => [new PublicKey(deep.address)];
  const amounts = Object.fromEntries([...deep.vaults.map((vault) => [vault, 10_000n]), ...poor.vaults.map((vault) => [vault, 9n])]) as Record<string, bigint>;
  const found = await readVenues(coin, other, chain.find, chain.get, seen, (of) => heldIn(chain, pair.pools, of, amounts));
  const none = renamed(pair);
  const nothing = await readVenues(none.coin, none.other, none.chain.find, none.chain.get, undefined, async () => []);
  assert.deepEqual([addressesOf(found), chain.asked, nothing, none.chain.asked], [[deep.address], [], [], []]);
  // If nobody can say who has it, there may well be a pool.
  const lost = renamed(pair);
  await assert.rejects(readVenues(lost.coin, lost.other, lost.chain.find, lost.chain.get, undefined, () => Promise.reject(new Error("no answer"))), /cannot be read/);
});

test("a program that takes long holds up nobody who has a pool already, and the next one who asks has its pools too", async () => {
  const pair = withPools.find(({ pools }) => new Set(pools.map(({ kind }) => kind)).size > 1)!;
  const { chain: { find, get }, coin, other } = renamed(pair);
  let answer = () => {};
  const done = new Promise<void>((resolve) => (answer = resolve));
  const read = async () => addressesOf(await readVenues(coin, other, (...asked) => done.then(() => find(...asked)), get, async () => [new PublicKey(pair.pools[0].address)]));
  const [first, ms] = await took(read);
  assert.deepEqual(first, [pair.pools[0].address]);
  assert.ok(ms < 300, `${ms}`);
  answer();
  const { now } = Date;
  Date.now = () => now() + ms + 2_100;
  try {
    assert.deepEqual(await read(), addressesOf(pair.pools));
  } finally {
    Date.now = now;
  }
});

test("a pool that cannot be read right now is left out, and if it is the only one, nobody says that there is none", async () => {
  for (const pair of withPools) {
    const { chain: { find, get }, coin, other } = renamed(pair);
    const all = await readVenues(coin, other, find, get);
    const blind = (...gone: string[]): Get => async (keys, still) => (await get(keys, still)).map((account, i) => (gone.includes(keys[i].toBase58()) ? undefined : account));
    const [first, ...rest] = all;
    if (rest.length) assert.deepEqual((await readVenues(coin, other, find, blind(first.address))).map(({ address }) => address), rest.map(({ address }) => address));
    await assert.rejects(readVenues(coin, other, find, blind(...all.map(({ address }) => address))), /cannot be read/);
    await assert.rejects(readVenues(coin, other, find, blind(coin.toBase58())), /cannot be read/);
    // How deep a pool is only decides which ones are looked at.
    const fresh = renamed(pair);
    const vaults = fresh.pools.flatMap(({ vaults }) => vaults);
    const shy: Get = async (keys, still) => (await fresh.chain.get(keys)).map((account, i) => (still?.length === keys.length && vaults.includes(keys[i].toBase58()) ? undefined : account));
    assert.equal((await readVenues(fresh.coin, fresh.other, fresh.chain.find, shy)).length, all.length);
  }
});

test("the numbers of a pool are asked for as they are right now", async () => {
  for (const pair of withPools) {
    const { chain: { find, get }, coin, other } = renamed(pair);
    const [asked, calm] = [new Set<string>(), new Set<string>()];
    await readVenues(coin, other, find, get);
    const venues = await readVenues(coin, other, find, (keys, still = []) => {
      for (const key of keys) asked.add(key.toBase58());
      for (const key of still) calm.add(key.toBase58());
      return get(keys, still);
    });
    for (const { address, steps } of venues) for (const key of [address, ...steps.flat()]) assert.ok(asked.has(key) && !calm.has(key), key);
    for (const { kind, a, b } of venues) if (kind === "raydium" || kind === "cpmm") assert.ok([a.vault, b.vault].every((key) => asked.has(key) && !calm.has(key)));
    // Beside a pool of Orca stands how much its price has swung, and every swap changes that.
    for (const { kind, more } of venues) if (kind === "orca") assert.ok(asked.has(more[0]) && !calm.has(more[0]));
  }
});

test("every key of a swap is one that the pool names", async () => {
  const user = new PublicKey(new Uint8Array(32).fill(7));
  const size: Record<Kind, number> = { raydium: 8, cpmm: 13, clmm: 13, damm: 14, dlmm: 16, orca: 13 };
  for (const pair of pairs) {
    for (const venue of await read(pair)) {
      for (const forward of [true, false]) {
        const calls = venueSwap(user, { venue, forward, amount: 5n, least: 4n });
        const swap = calls.find(({ keys }) => keys.some(({ pubkey }) => pubkey.toBase58() === venue.address))!;
        // Orca wants to see three parts, even where there are no more of them.
        assert.equal(swap.keys.length, size[venue.kind] + (venue.kind === "orca" ? 3 : venue.steps[forward ? 0 : 1].length));
        assert.deepEqual(swap.keys.filter(({ isSigner }) => isSigner).map(({ pubkey }) => pubkey), [user]);
        assert.ok([venue.a.vault, venue.b.vault].every((vault) => swap.keys.some(({ pubkey, isWritable }) => isWritable && pubkey.toBase58() === vault)));
        const numbers = new DataView(swap.data.buffer, swap.data.byteOffset + (venue.kind === "raydium" ? 1 : 8), 16);
        assert.deepEqual([numbers.getBigUint64(0, true), numbers.getBigUint64(8, true)], [5n, 4n]);
      }
    }
  }
});

test("a pool that is shut is no offer", async () => {
  const flags: Record<Exclude<Kind, "raydium" | "orca">, [byte: number, at: number]> = { cpmm: [4, 329], clmm: [16, 389], damm: [1, 481], dlmm: [1, 82] };
  const shut = ({ kind }: Venue, bytes: Buffer) => (kind === "raydium" ? bytes.writeBigUInt64LE(2n, 0) : kind !== "orca" && bytes.writeUInt8(...flags[kind]));
  // A pool of Orca cannot be shut.
  for (const pair of pairs.filter(({ pools }) => pools.every(({ kind }) => kind !== "orca"))) {
    const venues = await read(pair);
    const accounts = { ...pair.accounts };
    for (const venue of venues) {
      const [owner, length] = accounts[venue.address];
      const bytes = bytesOf(accounts[venue.address]);
      shut(venue, bytes);
      accounts[venue.address] = [owner, length, bytes.toString("base64")];
    }
    const { find, get } = chainOf({ accounts });
    assert.deepEqual(await readVenues(new PublicKey(pair.coin), new PublicKey(pair.other), find, get), []);
  }
});

/** The recorded pools of Orca, those whose fee moves and the others. */
async function orcas() {
  const some = await Promise.all(pairs.filter(({ pools }) => pools[0].kind === "orca").map(async (pair) => ({ pair, venue: (await read(pair))[0] })));
  const moves = ({ venue }: (typeof some)[number]) => (venue.holds as Ticks).swing !== null;
  return { moving: some.filter(moves), still: some.filter((one) => !moves(one)) };
}

test("a pool of Orca with a day of its own lets nobody swap before it", async () => {
  const { moving, still } = await orcas();
  assert.ok(moving.length >= 2 && still.length >= 2);
  for (const { pair, venue } of moving) {
    const opens = async (from: bigint) => {
      const [owner, length] = pair.accounts[venue.more[0]];
      const rules = bytesOf(pair.accounts[venue.more[0]]);
      rules.writeBigUInt64LE(from, 40);
      const { find, get } = chainOf({ accounts: { ...pair.accounts, [venue.more[0]]: [owner, length, rules.toString("base64")] } });
      return (await readVenues(new PublicKey(pair.coin), new PublicKey(pair.other), find, get)).length;
    };
    const now = bytesOf(pair.accounts.SysvarC1ock11111111111111111111111111111111).readBigUInt64LE(32);
    assert.deepEqual([await opens(now + 1n), await opens(now)], [0, 1]);
  }
});

test("a part of a pool of Orca that is not there has no ticks, and behind one that nobody can read there is no price", async () => {
  const { still: [{ pair, venue }] } = await orcas();
  const last = venue.steps[0].at(-1)!;
  assert.equal(venue.steps[0].length, 3);
  const { find, get } = chainOf(pair);
  const by = (is: null | undefined): Get => async (keys) => (await get(keys)).map((account, i) => (keys[i].toBase58() === last ? is : account));
  const [[gone], [dark]] = await Promise.all([null, undefined].map((is) => readVenues(new PublicKey(pair.coin), new PublicKey(pair.other), find, by(is))));
  assert.deepEqual([gone.steps, dark.steps[0]], [venue.steps, venue.steps[0].slice(0, 2)]);
  const ends = [venue, gone, dark].map(({ holds }) => (holds as Ticks).down.at(-1)![0]);
  assert.ok(ends[1] === ends[0] && ends[1] < ends[2]);
  const some = 10n ** 9n;
  assert.ok(fillAt(venue, some, true)!.out > 0n);
  assert.deepEqual(fillAt(gone, some, true), fillAt(venue, some, true));
});

test("the prices of Orca's ticks end where its program says", () => {
  assert.deepEqual([0, LAST_TICK, -LAST_TICK].map(orcaRootAt), [1n << 64n, 79226673515401279992447579055n, 4295048016n]);
  for (let tick = -LAST_TICK; tick < LAST_TICK; tick += 9_973) assert.ok(orcaRootAt(tick) < orcaRootAt(tick + 1));
});
