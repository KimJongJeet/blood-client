import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import type { PumpCoin } from "../src/lib/pump.ts";
import { readCoin } from "../src/lib/pump-read.ts";
import { fromPump, priceIn, pumpCoin, quote } from "../src/lib/quote.ts";
import { type PoolSide, type PoolView, SOL_MINT, type Token, USDC_MINT } from "../src/lib/token.ts";

// Who gets a swap, our own pools or pump.fun, and what a visitor is told when nobody can do it. The site's own answers are
// made up of the same accounts as in pump.test.ts.

const { accounts, coins }: { accounts: Record<string, [string, number, string]>; coins: { mint: string; what: string }[] } = JSON.parse(readFileSync(new URL("./fixtures/pump.json", import.meta.url), "utf8"));
const coinOf = async (mint: string) =>
  (await readCoin(new PublicKey(mint), async (keys) =>
    keys.map((key) => {
      const [owner, length, text] = accounts[key.toBase58()] ?? [];
      return owner ? { owner, data: Buffer.concat([Buffer.from(text, "base64")], length) } : null;
    }),
  ))!;

const token = (mint: string, symbol: string, decimals = 6): Token => ({ mint, symbol, decimals, name: symbol, image: null, newer: false, price: null });
const SOL = token(SOL_MINT, "SOL", 9);
const USDC = token(USDC_MINT, "USDC");
const BLOOD = token("SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump", "BLOOD");
const named = (what: string, symbol: string) => token(coins.find((one) => one.what === what)!.mint, symbol);
const STRANGE = token("Str4ngerXbCJ5Fq8Dkjt3ChuTM8eZzRPqzTWEfPhQqa", "ODD");

/** What the site answers for a coin: the coin, or a status with a sentence. */
let answers: Record<string, PumpCoin | [number, string]>;
let asked: string[];
beforeEach(() => {
  [answers, asked] = [{}, []];
  globalThis.fetch = (async (url: string) => {
    asked.push(url);
    const [, , what, mint] = url.split("/");
    if (what === "tokens") return Response.json({ token: named("a pool in another coin", "ODD") });
    const answer = answers[mint] ?? [404, "This is no coin of pump.fun."];
    return Array.isArray(answer) ? Response.json({ error: answer[1] }, { status: answer[0] }) : Response.json({ coin: answer });
  }) as typeof fetch;
});

const swap = (from: Token, to: Token, amount: bigint, pools: PoolView[] = [], slippage = 50) => quote(pools, from, to, amount, slippage, new AbortController().signal);
const side = (one: Token, has: bigint): PoolSide => ({ ...one, vault: "", has: String(has) });
const pool = (a: Token, hasA: bigint, b: Token, hasB: bigint): PoolView => ({ address: "", fee: 100, a: side(a, hasA), b: side(b, hasB), sharesMint: "", shares: "1" });

test("a coin of pump.fun is swapped there", async () => {
  answers[BLOOD.mint] = await coinOf(BLOOD.mint);
  const one = await swap(SOL, BLOOD, 500_000_000n);
  assert.deepEqual([one.way, one.pool, one.pump?.buys, one.pays, one.fee], [["PumpSwap pool"], null, true, 500_000_000n, 0.012]);
  assert.equal(one.least, (one.out * 9_950n) / 10_000n);
  // Nobody has to be asked about SOL.
  assert.deepEqual(asked, [`/api/curve/${BLOOD.mint}`]);
  const back = await swap(BLOOD, SOL, one.out);
  assert.ok(back.out < 500_000_000n && back.out > 480_000_000n && back.pump?.buys === false);
});

test("the better one of our pools and pump.fun wins", async () => {
  answers[BLOOD.mint] = await coinOf(BLOOD.mint);
  const { out } = await swap(SOL, BLOOD, 1_000_000_000n);
  const [poor, rich] = [pool(SOL, 10n ** 12n, BLOOD, out * 900n), pool(BLOOD, out * 1_100n, SOL, 10n ** 12n)];
  assert.deepEqual((await swap(SOL, BLOOD, 1_000_000_000n, [poor])).way, ["PumpSwap pool"]);
  const best = await swap(SOL, BLOOD, 1_000_000_000n, [poor, rich]);
  assert.deepEqual([best.way, best.pump, best.pool?.view], [["Blood pool"], null, rich]);
  assert.ok(best.out > out);
});

test("our pools go on when pump.fun does not answer", async () => {
  answers[BLOOD.mint] = [502, "There is no price right now. Try again."];
  assert.deepEqual((await swap(SOL, BLOOD, 10n ** 9n, [pool(SOL, 10n ** 12n, BLOOD, 10n ** 12n)])).way, ["Blood pool"]);
  await assert.rejects(swap(SOL, BLOOD, 10n ** 9n), { message: "There is no price right now. Try again." });
});

test("only a clear no means that a coin is not one of theirs", async () => {
  assert.equal(await pumpCoin(STRANGE.mint), null);
  answers[STRANGE.mint] = [502, "There is no price right now. Try again."];
  await assert.rejects(pumpCoin(STRANGE.mint));
  asked = [];
  assert.deepEqual([await pumpCoin(SOL_MINT), await pumpCoin(USDC_MINT), asked.length], [null, null, 0]);
});

test("says what a coin can be paid with", async () => {
  answers[BLOOD.mint] = await coinOf(BLOOD.mint);
  await assert.rejects(swap(USDC, BLOOD, 10n ** 6n), { message: "BLOOD can only be bought with SOL." });
  await assert.rejects(swap(BLOOD, USDC, 10n ** 9n), { message: "BLOOD can only be sold for SOL." });
  const dollars = named("a pool in dollars", "DOLLAR");
  answers[dollars.mint] = await coinOf(dollars.mint);
  await assert.rejects(swap(SOL, dollars, 10n ** 9n), { message: "DOLLAR can only be bought with USDC." });
  assert.equal((await swap(USDC, dollars, 10n ** 6n)).pump?.buys, true);
  const other = named("a curve in another coin, with a rate of its creator's own", "OTHER");
  answers[other.mint] = await coinOf(other.mint);
  await assert.rejects(swap(SOL, other, 10n ** 9n), { message: "OTHER can only be bought with ODD." });
  await assert.rejects(swap(BLOOD, other, 10n ** 9n), { message: "OTHER can only be bought with ODD." });
});

test("says why there is no price", async () => {
  await assert.rejects(swap(SOL, STRANGE, 10n ** 9n), { message: "There is no pool for SOL and ODD here yet." });
  const coin = await coinOf(BLOOD.mint);
  answers[BLOOD.mint] = coin;
  await assert.rejects(swap(SOL, BLOOD, 1n), { message: "The amount is too small." });
  await assert.rejects(swap(BLOOD, SOL, 1n), { message: "The amount is too small." });
  answers[BLOOD.mint] = { ...coin, at: "away", pool: null };
  await assert.rejects(swap(SOL, BLOOD, 10n ** 9n), { message: "BLOOD left pump.fun for another exchange and cannot be traded here." });
  answers[BLOOD.mint] = { ...coin, at: "moving", pool: null };
  await assert.rejects(swap(BLOOD, SOL, 10n ** 9n), { message: "The curve of BLOOD is sold out, and its pool opens in a moment." });
  const curve = named("a curve", "NEW");
  answers[curve.mint] = await coinOf(curve.mint);
  await assert.rejects(swap(curve, SOL, 10n ** 16n), { message: "There is not enough SOL here for that many NEW." });
});

test("a buy that is larger than the curve goes on in the pool behind it", async () => {
  const coin = await coinOf(named("a curve", "NEW").mint);
  const one = fromPump(coin, SOL, named("a curve", "NEW"), 10n ** 13n, 100)!;
  assert.deepEqual([one.way, one.pays], [["pump.fun curve", "PumpSwap pool"], 10n ** 13n]);
  assert.equal(one.least, (one.out * 99n) / 100n);
});

test("the last coins of a curve that stops there are bought as they are", async () => {
  const agent = named("a curve that an agent trades on", "AGENT");
  const coin = await coinOf(agent.mint);
  const one = fromPump(coin, SOL, agent, 10n ** 13n, 5_000)!;
  assert.ok(one.pays < 10n ** 13n);
  assert.deepEqual([one.way, one.out, one.least], [["pump.fun curve"], BigInt(coin.curve!.left), one.out]);
});

test("a swap brings at least one unit, whatever the visitor accepts", async () => {
  const coin = await coinOf(BLOOD.mint);
  const one = fromPump(coin, BLOOD, SOL, 1_000_000n, 9_900)!;
  assert.ok(one.out < 100n || one.least > 0n);
  assert.equal(fromPump(coin, BLOOD, SOL, 20_000n, 9_900)?.least, 1n);
});

test("the deepest of our pools has the price", () => {
  const pools = [pool(SOL, 10n ** 9n, USDC, 10n ** 6n), pool(USDC, 6n * 10n ** 9n, SOL, 10n ** 11n)];
  assert.equal(priceIn(pools, SOL, USDC), 60);
  assert.equal(priceIn(pools, SOL, BLOOD), null);
});
