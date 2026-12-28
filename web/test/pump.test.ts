import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { accountOf, TOKEN, TOKEN_2022, WSOL } from "../src/lib/amm.ts";
import type { Get } from "../src/lib/book.ts";
import { buy, feeOf, priceOf, type PumpCoin, sell } from "../src/lib/pump.ts";
import { readCoin } from "../src/lib/pump-read.ts";
import { curveOf, poolOf, PUMP, PUMP_SWAP, pumpSwap, SETTINGS, TAGS } from "../src/lib/pump-trade.ts";

// Coins as they were on 28 December 2026, and what pump.fun's own programs did when they ran these swaps in LiteSVM: how
// much was paid, how much arrived, and nothing where they refused.

type Swap = [way: "buy" | "sell", amount: string, out?: string, pays?: string];
interface Fixture {
  /** Owner, length, and the bytes without the zeros at the end. */
  accounts: Record<string, [string, number, string]>;
  coins: { mint: string; what: string; swaps: Swap[] }[];
}
const { accounts, coins }: Fixture = JSON.parse(readFileSync(new URL("./fixtures/pump.json", import.meta.url), "utf8"));

const bytesOf = (address: string) => {
  const [, length, text] = accounts[address];
  return Buffer.concat([Buffer.from(text, "base64")], length);
};
/** The chain as it was, except for what is handed in. */
const chain = (changed: Record<string, Uint8Array | null> = {}): Get => async (keys) =>
  keys.map(String).map((key) => {
    const data = key in changed ? changed[key] : accounts[key] ? bytesOf(key) : null;
    return data && { owner: accounts[key][0], data };
  });
const coinOf = async (mint: string, get = chain()) => (await readCoin(new PublicKey(mint), get))!;
const named = (what: string) => coins.find((one) => one.what === what)!.mint;

const BLOOD = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const ME = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 1));

for (const { mint, what, swaps } of coins) {
  test(`${what}: what is promised is what the programs pay`, async () => {
    const coin = await coinOf(mint);
    for (const [way, amount, out, pays] of swaps) {
      const fill = way === "buy" ? buy(coin, BigInt(amount)) : sell(coin, BigInt(amount));
      assert.deepEqual(fill && [String(fill.out), String(fill.pays)], out ? [out, pays] : null, `${way} ${amount}`);
      if (fill) assert.ok(fill.impact >= 0 && fill.impact <= 1, `${way} ${amount} moves the price by ${fill.impact}`);
    }
  });
}

test("reads the coin of this project", async () => {
  const { sliceTo, ...coin } = await coinOf(BLOOD);
  assert.equal(new PublicKey(sliceTo).toBase58(), sliceTo);
  assert.deepEqual(coin, {
    mint: BLOOD,
    decimals: 6,
    newer: true,
    quote: { mint: WSOL.toBase58(), decimals: 9, newer: false, tax: null },
    at: "pool",
    curve: null,
    pool: coin.pool,
    rates: { pool: 20, house: 5, creator: 95 },
    slice: 5000,
    cashback: null,
    mayhem: false,
  });
  assert.equal(coin.pool?.small, false);
  assert.equal(feeOf({ ...coin, sliceTo }), 0.012);
  const price = priceOf({ ...coin, sliceTo })!;
  // A tiny buy costs that price and the fees.
  const { out, pays } = buy({ ...coin, sliceTo }, 1_000_000n)!;
  assert.ok(Math.abs(Number(pays) / 1e9 / (Number(out) / 1e6) / price - 1.012) < 0.0002);
});

test("knows every kind of coin", async () => {
  const seen = await Promise.all(coins.map(({ mint }) => coinOf(mint)));
  const is = (what: string) => seen[coins.findIndex((one) => one.what === what)];
  assert.deepEqual(seen.map(({ at }) => at), coins.map(({ what }) => (what.includes("pool") ? "pool" : "curve")));
  assert.equal(is("a curve, with the older kind of token").newer, false);
  assert.ok(is("a curve that an agent trades on").mayhem && is("a pool that an agent trades in").mayhem);
  assert.equal(is("a curve in dollars that an agent trades on").quote.mint, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assert.deepEqual(is("a curve in a coin that keeps a part of every transfer").quote.tax !== null, true);
  assert.ok(is("a curve that gives the creator's fee back").cashback && is("a pool that gives the creator's fee back").cashback);
  assert.equal(is("a curve in another coin, with a rate of its creator's own").rates.creator > 30, true);
});

test("an address that is no coin of pump.fun", async () => {
  assert.equal(await readCoin(WSOL, chain()), null);
  assert.equal(await readCoin(ME, chain()), null);
});

test("a coin that left for another exchange has no price", async () => {
  const coin = await coinOf("9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump");
  assert.deepEqual([coin.at, coin.curve, coin.pool, priceOf(coin), buy(coin, 10n ** 9n), sell(coin, 10n ** 9n)], ["away", null, null, null, null, null]);
});

test("a curve that is sold out has no price until its pool opens", async () => {
  const mint = named("a curve");
  const curve = curveOf(new PublicKey(mint)).toBase58();
  const full = bytesOf(curve);
  full[48] = 1;
  const coin = await coinOf(mint, chain({ [curve]: full }));
  assert.deepEqual([coin.at, coin.curve, coin.pool, buy(coin, 10n ** 9n)], ["moving", null, null, null]);
});

test("a pool of 2025 is shorter, and what it lacks counts as nothing", async () => {
  const pool = poolOf(new PublicKey(BLOOD), WSOL).toBase58();
  const coin = await coinOf(BLOOD, chain({ [pool]: bytesOf(pool).subarray(0, 211) }));
  assert.deepEqual([coin.at, coin.pool?.small, coin.pool?.extra, coin.pool?.owed, coin.rates.creator, coin.cashback], ["pool", true, "0", "0", 0, null]);
});

test("asks a second time only for a coin that does not trade against SOL, and only once", async () => {
  let asked = 0;
  const get: Get = (keys) => (asked++, chain()(keys));
  const times = async (mint: PublicKey) => {
    asked = 0;
    await readCoin(mint, get);
    return asked;
  };
  // The answers are remembered, so these have to be coins that no other test has asked for.
  const copy = (mint: string) => {
    const [from, to] = [new PublicKey(mint), PublicKey.unique()];
    accounts[to.toBase58()] = accounts[mint];
    accounts[curveOf(to).toBase58()] = accounts[curveOf(from).toBase58()];
    return to;
  };
  assert.equal(await times(copy(named("a curve"))), 1);
  const dollars = copy(named("a curve in dollars that an agent trades on"));
  assert.deepEqual([await times(dollars), await times(dollars)], [2, 1]);
});

test("the instructions go by the names that pump.fun gave them", () => {
  for (const ways of Object.values(TAGS)) {
    for (const [name, tag] of Object.values(ways)) assert.equal(createHash("sha256").update(`global:${name}`).digest("hex").slice(0, 16), tag, name);
  }
});

test("finds the settings of both programs", () => {
  assert.deepEqual(Object.values(SETTINGS).map(String), [
    "4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf",
    "8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt",
    "ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw",
    "5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx",
  ]);
});

/** The tag and the two amounts of a swap. */
const readData = ({ data }: TransactionInstruction) => [data.subarray(0, 8).toString("hex"), data.readBigUInt64LE(8), data.readBigUInt64LE(16)];
/** Who signs and pays for it, and that nothing else is asked to sign. */
const signers = (all: TransactionInstruction[]) => [...new Set(all.flatMap(({ keys }) => keys.filter(({ isSigner }) => isSigner).map(({ pubkey }) => pubkey.toBase58())))];

test("a buy in a pool wraps the SOL, makes the account for the coin and takes back what is left", async () => {
  const coin = await coinOf(BLOOD);
  const all = pumpSwap(ME, { coin, buys: true, amount: 500_000_000n, out: 600n, least: 597n });
  const swap = all.at(-2)!;
  assert.ok(swap.programId.equals(PUMP_SWAP));
  assert.deepEqual(readData(swap), [TAGS.pool.spend[1], 500_000_000n, 597n]);
  assert.deepEqual(signers(all), [ME.toBase58()]);
  assert.ok(swap.keys[0].pubkey.equals(poolOf(new PublicKey(BLOOD), WSOL)));
  // The SOL that goes in is the amount, and what comes back goes to nobody else.
  const paid = all.find(({ programId, data }) => programId.equals(PublicKey.default) && data.readUInt32LE(0) === 2)!;
  assert.equal(paid.data.readBigUInt64LE(4), 500_000_000n);
  const closed = all.at(-1)!;
  assert.deepEqual([closed.data[0], ...closed.keys.map(({ pubkey }) => pubkey.toBase58())], [9, accountOf(ME, { mint: WSOL, program: TOKEN }).toBase58(), ME.toBase58(), ME.toBase58()]);
});

test("a sale on a curve needs nothing around it", async () => {
  const mint = named("a curve");
  const all = pumpSwap(ME, { coin: await coinOf(mint), buys: false, amount: 1_000n, out: 10n, least: 9n });
  assert.equal(all.length, 1);
  assert.ok(all[0].programId.equals(PUMP));
  assert.deepEqual(readData(all[0]), [TAGS.curve.sell[1], 1_000n, 9n]);
  assert.ok(all[0].keys.some(({ pubkey }) => pubkey.equals(accountOf(ME, { mint: new PublicKey(mint), program: TOKEN_2022 }))));
});

test("the last coins of a curve that does not go on in its pool are bought by their number", async () => {
  const coin = await coinOf(named("a curve that an agent trades on"));
  const [left, much] = [BigInt(coin.curve!.left), 10n ** 13n];
  const fill = buy(coin, much)!;
  assert.equal(fill.out, left);
  assert.ok(fill.pays < much);
  const [, swap] = pumpSwap(ME, { coin, buys: true, amount: much, out: fill.out, least: fill.out });
  assert.deepEqual(readData(swap), [TAGS.curve.take[1], left, much]);
});

test("cashback needs the older instructions, and a short pool grows first", async () => {
  const mint = named("a pool that gives the creator's fee back");
  const coin = await coinOf(mint);
  const order = { buys: false, amount: 1_000_000n, out: 10n, least: 9n };
  const swapsOf = (one: PumpCoin) => pumpSwap(ME, { coin: one, ...order }).filter(({ programId }) => programId.equals(PUMP_SWAP));
  const [swap, ...others] = swapsOf(coin);
  assert.deepEqual(readData(swap), [TAGS.poolBefore.sell[1], 1_000_000n, 9n]);
  assert.equal(others.length, 0);
  const [grow, then] = swapsOf({ ...coin, pool: { ...coin.pool!, small: true } });
  assert.equal(grow.data.toString("hex"), createHash("sha256").update("global:extend_account").digest("hex").slice(0, 16));
  assert.deepEqual(readData(then), readData(swap));
});

test("a coin that is paid with another one touches no SOL", async () => {
  const coin = await coinOf(named("a pool in another coin"));
  const all = pumpSwap(ME, { coin, buys: true, amount: 1_000n, out: 10n, least: 9n });
  assert.ok(all.every(({ programId, data }) => !programId.equals(PublicKey.default) && !(programId.equals(TOKEN) && [9, 17].includes(data[0]))));
  assert.equal(all.filter(({ programId }) => programId.equals(PUMP_SWAP)).length, 1);
});
