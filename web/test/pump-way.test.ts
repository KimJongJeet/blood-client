import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { accountOf, SOL, TOKEN_2022, WSOL } from "../src/lib/amm.ts";
import type { Get } from "../src/lib/book.ts";
import { bornWith, Unfit } from "../src/lib/pad/pair-read.ts";
import { QUOTES } from "../src/lib/pad/pump.ts";
import { buy, feeOf, type PumpCoin, sell } from "../src/lib/pump.ts";
import { readCoin, readLadder } from "../src/lib/pump-read.ts";
import { curveOf, PUMP_SWAP, SETTINGS, waySwap } from "../src/lib/pump-trade.ts";
import { buyThrough, feeOver, mostFor, rungsOf, sellThrough, wayTo } from "../src/lib/pump-way.ts";

// Coins that stand on other coins, as they were on 30 December 2026, and what pump.fun's own programs did when they ran these
// swaps and launches in our engine: what arrived at the end of the way, and what a curve started with that got such a pair.

interface Fixture {
  /** Owner, length, and the bytes without the zeros at the end. */
  accounts: Record<string, [string, number, string]>;
  coins: { mint: string; what: string; swaps: ["buy" | "sell", amount: string, out: string][]; start: string }[];
}
const { accounts, coins }: Fixture = JSON.parse(readFileSync(new URL("./fixtures/pump-way.json", import.meta.url), "utf8"));
const bytesOf = (address: string) => {
  const [, length, text] = accounts[address];
  return Buffer.concat([Buffer.from(text, "base64")], length);
};
/** The chain as it was, except for what is handed in. */
const chain = (changed: Record<string, Uint8Array> = {}): Get => async (keys) =>
  keys.map(String).map((key) => (accounts[key] ? { owner: accounts[key][0], data: changed[key] ?? bytesOf(key) } : null));
const ladderOf = async (mint: string) => (await readLadder(new PublicKey(mint), chain()))!;
const sol = WSOL.toBase58();
const [inPool, , , pools, curves] = coins;

for (const { mint, what, swaps, start } of coins) {
  test(`${what}: what is promised at the end of the way is what the programs pay`, async () => {
    const way = wayTo(await ladderOf(mint), sol)!;
    for (const [kind, amount, out] of swaps) {
      const fill = (kind === "buy" ? buyThrough : sellThrough)(way, BigInt(amount));
      assert.equal(String(fill?.out), out, `${kind} ${amount}`);
      assert.equal(String(fill?.pays), amount);
      assert.ok(fill!.impact >= 0 && fill!.impact <= 1, `${kind} ${amount} moves the price by ${fill!.impact}`);
    }
  });
  test(`${what}: a coin that is paired with it starts with what the program gives it`, async () => {
    const { coin, fee, named } = await bornWith(new PublicKey(mint), chain());
    assert.equal(coin.curve?.quote, start);
    assert.equal(fee, 100);
    assert.equal(named, rungsOf(await ladderOf(mint)).length);
    assert.deepEqual([coin.mint, coin.quote.mint, coin.rates.creator, coin.curve?.toll], ["", mint, 100, "0"]);
  });
}

test("a way goes from the coin down to the money, and to every coin in between", async () => {
  const coin = await ladderOf(pools.mint);
  const [first, second, third] = rungsOf(coin);
  assert.deepEqual(rungsOf(coin).map(({ quote }) => quote.mint), [second.mint, third.mint, sol]);
  assert.equal(wayTo(coin, sol)?.length, 3);
  assert.equal(wayTo(coin, third.mint)?.length, 2);
  assert.deepEqual(wayTo(coin, second.mint), [first]);
  assert.equal(wayTo(coin, coin.mint), null);
});

test("a way of one coin is the plain swap", async () => {
  const last = rungsOf(await ladderOf(pools.mint)).at(-1)!;
  for (const amount of [1_000_000n, 123_456_789n]) {
    assert.deepEqual(buyThrough([last], amount), buy(last, amount));
    assert.deepEqual(sellThrough([last], amount), sell(last, amount));
  }
});

test("the fees of a way: the creator's where the coin is, pump.fun's where the money is, and nothing in between", async () => {
  const way = wayTo(await ladderOf(pools.mint), sol)!;
  const [first, last] = [way[0].rates, way.at(-1)!.rates];
  const left = (1 - (first.pool + first.creator) / 10_000) * (1 - last.house / 10_000);
  assert.ok(Math.abs(1 - feeOver(way) - left) < 1e-12);
  // One coin after the other would cost much more.
  assert.ok(feeOver(way) < 1 - way.reduce((rest, coin) => rest * (1 - feeOf(coin)), 1));
});

test("no way goes through a coin that the instruction does not know", async () => {
  const way = wayTo(await ladderOf(pools.mint), sol)!;
  const other = (change: Partial<PumpCoin>, at = 0) => way.map((coin, i) => (i === at ? { ...coin, ...change } : coin));
  const cashback = { creator: sol, houseTo: sol };
  assert.equal(buyThrough(other({ mayhem: true }, 1), 1_000_000n), null);
  assert.equal(buyThrough(other({ cashback }), 1_000_000n), null);
  assert.ok(buyThrough(other({ cashback }, 1), 1_000_000n));
  assert.equal(sellThrough(other({ curve: null, pool: null }, 2), 1_000_000n), null);
  assert.equal(buyThrough([...way, ...way], 1_000_000n), null);
  assert.equal(buyThrough(way, 0n), null);
});

test("the most that can be spent before the price has moved so far", async () => {
  for (const { mint } of coins) {
    const way = wayTo(await ladderOf(mint), sol)!;
    for (const share of [0.01, 0.05]) {
      const most = mostFor(way, share, true);
      assert.ok(most > 0n && buyThrough(way, most)!.impact <= share);
      assert.ok(buyThrough(way, (most * 11n) / 10n)!.impact > share);
    }
  }
});

test("SOL lies in a token account for a pool, and stays in the wallet for a curve", async () => {
  const me = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
  const kinds = async (mint: string, buys: boolean) =>
    waySwap(me, wayTo(await ladderOf(mint), sol)!, { buys, amount: 5_000_000n, least: 1n }).map(({ programId, data }) => `${programId.toBase58().slice(0, 4)} ${data[0]}`);
  const swap = `${PUMP_SWAP.toBase58().slice(0, 4)} ${0x2b}`;
  // Make the account, move the SOL, count it; the coin's account; the swap; what is left comes back.
  assert.deepEqual(await kinds(pools.mint, true), ["ATok 1", "1111 2", "Toke 17", "ATok 1", swap, "Toke 9"]);
  assert.deepEqual(await kinds(curves.mint, true), ["ATok 1", "ATok 1", swap, "Toke 9"]);
  assert.deepEqual(await kinds(pools.mint, false), ["ATok 1", swap, "Toke 9"]);
  const [, , step] = waySwap(me, wayTo(await ladderOf(curves.mint), sol)!, { buys: true, amount: 5_000_000n, least: 1n });
  assert.ok(step.keys[1].pubkey.equals(accountOf(me, SOL)) && step.keys[2].pubkey.equals(accountOf(me, { mint: new PublicKey(curves.mint), program: TOKEN_2022 })));
});

test("what pump.fun does not take as a pair is refused with a sentence", async () => {
  const refused = async (mint: string, sentence: RegExp, get = chain()) => assert.rejects(bornWith(new PublicKey(mint), get), (error) => error instanceof Unfit && sentence.test(error.message));
  await refused(curveOf(new PublicKey(inPool.mint)).toBase58(), /does not take this token/);
  const curve = curveOf(new PublicKey(inPool.mint)).toBase58();
  const as = (at: number, value: number) => {
    const bytes = bytesOf(curve);
    bytes[at] = value;
    return chain({ [curve]: bytes });
  };
  await refused(inPool.mint, /too many others/, as(141, 5));
  await refused(inPool.mint, /Mayhem/, as(81, 1));
});

test("SOL, USDC and the tokens of pump.fun's list start with what stands there", async () => {
  const zec = "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS";
  assert.ok(accounts[QUOTES.toBase58()] && accounts[SETTINGS.curve.toBase58()]);
  const { coin, fee, named } = await bornWith(WSOL, chain());
  assert.deepEqual([coin.curve?.quote, coin.curve?.toll, fee, named, coin.rates.creator, coin.under], ["30000000000", "15000001", 0, 0, 30, undefined]);
  // The token itself is not in the fixture: whoever cannot read it says nothing about the pair.
  await assert.rejects(bornWith(new PublicKey(zec), chain()), Unfit);
  assert.equal(await readCoin(new PublicKey(zec), chain()), null);
});
