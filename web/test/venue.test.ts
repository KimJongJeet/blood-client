import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import type { Get } from "../src/lib/book.ts";
import { fillAt, type Kind, type Venue } from "../src/lib/venue.ts";
import { type Find, readVenues, tradesAgainst } from "../src/lib/venue-read.ts";
import { venueSwap } from "../src/lib/venue-trade.ts";

// The pools of Raydium and Meteora. The accounts are recorded from mainnet, and beside them stands what the programs there
// made of a swap at the same moment, so every figure here has to come out to the last unit.

interface Pair {
  coin: string;
  other: string;
  accounts: Record<string, [owner: string, length: number, bytes: string]>;
  pools: { kind: Kind; address: string; mints: [string, string]; vaults: [string, string] }[];
  trades: { venue: string; forward: boolean; amount: string; out: string }[];
}

const pairs: Pair[] = JSON.parse(readFileSync(new URL("./fixtures/venues.json", import.meta.url), "utf8"));
const bytesOf = ([, length, text]: [string, number, string]) => Buffer.concat([Buffer.from(text, "base64")], length);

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
  let count = 0;
  for (const pair of pairs) {
    const venues = await read(pair);
    for (const { venue, forward, amount, out } of pair.trades) {
      const at = venues.find(({ address }) => address === venue);
      assert.ok(at, `${venue} is not found`);
      assert.equal(fillAt(at, BigInt(amount), forward)?.out, BigInt(out), `${at.kind} ${venue} ${forward} ${amount}`);
      kinds.add(at.kind);
      count++;
    }
  }
  assert.ok(count >= 40, `only ${count} swaps`);
  assert.deepEqual([...kinds].sort(), ["cpmm", "damm", "raydium"]);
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
  const size: Record<Kind, number> = { raydium: 8, cpmm: 13, damm: 14 };
  for (const pair of pairs) {
    for (const venue of await read(pair)) {
      for (const forward of [true, false]) {
        const calls = venueSwap(user, { venue, forward, amount: 5n, least: 4n });
        const swap = calls.find(({ keys }) => keys.some(({ pubkey }) => pubkey.toBase58() === venue.address))!;
        assert.equal(swap.keys.length, size[venue.kind]);
        assert.deepEqual(swap.keys.filter(({ isSigner }) => isSigner).map(({ pubkey }) => pubkey), [user]);
        assert.ok([venue.a.vault, venue.b.vault].every((vault) => swap.keys.some(({ pubkey, isWritable }) => isWritable && pubkey.toBase58() === vault)));
        const numbers = new DataView(swap.data.buffer, swap.data.byteOffset + swap.data.length - 16, 16);
        assert.deepEqual([numbers.getBigUint64(0, true), numbers.getBigUint64(8, true)], [5n, 4n]);
      }
    }
  }
});

test("a pool that is shut is no offer", async () => {
  const shut = (venue: Venue, bytes: Buffer) => (venue.kind === "raydium" ? bytes.writeBigUInt64LE(2n, 0) : venue.kind === "cpmm" ? bytes.writeUInt8(4, 329) : bytes.writeUInt8(1, 481));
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
