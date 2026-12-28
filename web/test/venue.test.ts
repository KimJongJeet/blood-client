import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { PublicKey } from "@solana/web3.js";
import type { Get } from "../src/lib/book.ts";
import { fillAt, type Kind, type Venue } from "../src/lib/venue.ts";
import { type Find, readVenues, tradesAgainst } from "../src/lib/venue-read.ts";
import { venueSwap, workOf } from "../src/lib/venue-trade.ts";

// The pools of Raydium and Meteora. The accounts are recorded from mainnet, and beside them stands what the programs there
// made of a swap at the same moment, so every figure here has to come out to the last unit.

interface Pair {
  coin: string;
  other: string;
  accounts: Record<string, [owner: string, length: number, bytes: string]>;
  pools: { kind: Kind; address: string; mints: [string, string]; vaults: [string, string] }[];
  trades: { venue: string; forward: boolean; amount: string; out: string; units?: number }[];
}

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
  assert.ok(count >= 80 && most >= 15, `only ${count} swaps, ${most} turns`);
  assert.deepEqual([...kinds].sort(), ["clmm", "cpmm", "damm", "dlmm", "raydium"]);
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
      for (const forward of [true, false]) assert.equal(fillAt(venue, 10n ** 19n, forward), null);
      kinds.add(venue.kind);
    }
  }
  assert.deepEqual([...kinds].sort(), ["clmm", "dlmm"]);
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

test("every key of a swap is one that the pool names", async () => {
  const user = new PublicKey(new Uint8Array(32).fill(7));
  const size: Record<Kind, number> = { raydium: 8, cpmm: 13, clmm: 13, damm: 14, dlmm: 16 };
  for (const pair of pairs) {
    for (const venue of await read(pair)) {
      for (const forward of [true, false]) {
        const calls = venueSwap(user, { venue, forward, amount: 5n, least: 4n });
        const swap = calls.find(({ keys }) => keys.some(({ pubkey }) => pubkey.toBase58() === venue.address))!;
        assert.equal(swap.keys.length, size[venue.kind] + venue.steps[forward ? 0 : 1].length);
        assert.deepEqual(swap.keys.filter(({ isSigner }) => isSigner).map(({ pubkey }) => pubkey), [user]);
        assert.ok([venue.a.vault, venue.b.vault].every((vault) => swap.keys.some(({ pubkey, isWritable }) => isWritable && pubkey.toBase58() === vault)));
        const numbers = new DataView(swap.data.buffer, swap.data.byteOffset + (venue.kind === "raydium" ? 1 : 8), 16);
        assert.deepEqual([numbers.getBigUint64(0, true), numbers.getBigUint64(8, true)], [5n, 4n]);
      }
    }
  }
});

test("a pool that is shut is no offer", async () => {
  const flags: Record<Exclude<Kind, "raydium">, [byte: number, at: number]> = { cpmm: [4, 329], clmm: [16, 389], damm: [1, 481], dlmm: [1, 82] };
  const shut = ({ kind }: Venue, bytes: Buffer) => (kind === "raydium" ? bytes.writeBigUInt64LE(2n, 0) : bytes.writeUInt8(...flags[kind]));
  for (const pair of pairs) {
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
