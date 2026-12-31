import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import * as web3 from "@solana/web3.js";
import { PublicKey } from "@solana/web3.js";
import { TOKEN } from "../src/lib/amm.ts";
import { buildSwapOrders, MAX_TX_BYTES, measureOrder } from "../src/lib/carry.ts";
import { Said, Unsaid } from "../src/lib/ask.ts";
import type { LaunchCurve } from "../src/lib/launch-curves.ts";
import type { PumpCoin } from "../src/lib/pump.ts";
import { readCoin } from "../src/lib/pump-read.ts";
import {
  afterMiss,
  BRIDGE_SOL,
  BRIDGE_USDC,
  bridgesFor,
  combineHop,
  type Elsewhere,
  feeWords,
  fromPump,
  fromVenues,
  priceIn,
  launchedOn,
  payElsewhere,
  pumpCoin,
  quote,
  quoteDirect,
  quoteViaBridge,
} from "../src/lib/quote.ts";
import { type PoolSide, type PoolView, SOL_MINT, type Token, USDC_MINT } from "../src/lib/token.ts";
import type { Venue } from "../src/lib/venue.ts";
import { took } from "./clock.ts";

// Who gets a swap, our own pools, pump.fun or the pools of Raydium and Meteora, and what a visitor is told when nobody can do it. The site's own answers are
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
const TRUMP = token("6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN", "TRUMP");
const BONK = token("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", "BONK", 5);
const USER = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 11));

const pairKey = (a: Token | string, b: Token | string) => [typeof a === "string" ? a : a.mint, typeof b === "string" ? b : b.mint].sort().join("/");

/** What the site answers for a coin: the coin, or a status with a sentence. */
let answers: Record<string, PumpCoin | [number, string]>;
/** What the route of the launch curves says instead of a clear no. */
let curves: Record<string, LaunchCurve | [number, string]>;
/** What Raydium and Meteora have, whatever the pair is, unless overridden in `venuesByPair`. */
let elsewhere: Elsewhere | [number, string];
let venuesByPair: Record<string, Elsewhere | [number, string]>;
let asked: string[];
beforeEach(() => {
  [answers, curves, elsewhere, venuesByPair, asked] = [{}, {}, { venues: [], against: null }, {}, []];
  globalThis.fetch = (async (url: string) => {
    asked.push(url);
    const [, , what, mint] = url.split("/");
    if (what === "venues") {
      const key = url.slice("/api/venues/".length);
      const reply = key in venuesByPair ? venuesByPair[key] : elsewhere;
      return Array.isArray(reply) ? Response.json({ error: reply[1] }, { status: reply[0] }) : Response.json(reply);
    }
    if (what === "launch-curve") {
      const reply = curves[mint] ?? [404, "This is no LaunchLab or DBC curve."];
      return Array.isArray(reply) ? Response.json({ error: reply[1] }, { status: reply[0] }) : Response.json({ curve: reply });
    }
    if (what === "tokens") return Response.json({ token: named("a pool in another coin", "ODD") });
    const answer = answers[mint] ?? [404, "This is no coin of pump.fun."];
    return Array.isArray(answer) ? Response.json({ error: answer[1] }, { status: answer[0] }) : Response.json({ coin: answer });
  }) as typeof fetch;
});

const swap = (from: Token, to: Token, amount: bigint, pools: PoolView[] | null = [], slippage = 50) => quote(pools, from, to, amount, slippage, new AbortController().signal);
const side = (one: Token, has: bigint): PoolSide => ({ ...one, vault: PublicKey.unique().toBase58(), has: String(has) });
const pool = (a: Token, hasA: bigint, b: Token, hasB: bigint): PoolView => ({
  address: PublicKey.unique().toBase58(),
  fee: 100,
  a: side(a, hasA),
  b: side(b, hasB),
  sharesMint: PublicKey.unique().toBase58(),
  shares: "1",
});

test("a coin of pump.fun is swapped there", async () => {
  answers[BLOOD.mint] = await coinOf(BLOOD.mint);
  const one = await swap(SOL, BLOOD, 500_000_000n);
  assert.deepEqual([one.way, one.pool, one.pump?.buys, one.pays, one.fee], [["PumpSwap pool"], null, true, 500_000_000n, 0.012]);
  assert.equal(one.least, (one.out * 9_950n) / 10_000n);
  // Pump.fun does not have to be asked about SOL or USDC.
  assert.deepEqual(asked, [
    `/api/curve/${BLOOD.mint}`,
    `/api/venues/${pairKey(SOL, BLOOD)}`,
    `/api/venues/${pairKey(SOL, USDC)}`,
    `/api/venues/${pairKey(USDC, BLOOD)}`,
  ]);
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

test("a price stays on the page while nobody can say a newer one, for a minute and for the very same order", async () => {
  const best = await swap(SOL, STRANGE, 10n ** 9n, [pool(SOL, 10n ** 12n, STRANGE, 10n ** 12n)]);
  const shown = { key: "one order", quote: best, why: null, at: Date.now() };
  // Neither a route that has no price nor a connection that is gone takes it away.
  answers[STRANGE.mint] = [502, "There is no price right now. Try again."];
  const silent = await swap(SOL, STRANGE, 10n ** 9n).catch((error: unknown) => error);
  assert.ok(silent instanceof Unsaid);
  assert.equal(afterMiss(shown, "one order", silent), shown);
  const answered = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new TypeError("fetch failed"));
  const gone = await swap(SOL, STRANGE, 10n ** 9n).catch((error: unknown) => error);
  globalThis.fetch = answered;
  assert.equal(afterMiss(shown, "one order", gone), shown);
  const whyNot = (before: typeof shown, key: string, error: unknown) => {
    const { quote, why } = afterMiss(before, key, error);
    return [quote, why];
  };
  assert.deepEqual(whyNot(shown, "another order", silent), [null, "There is no price right now. Try again."]);
  assert.deepEqual(whyNot({ ...shown, at: Date.now() - 61_000 }, "one order", silent), [null, "There is no price right now. Try again."]);
  assert.deepEqual(whyNot(shown, "one order", new Said("The amount is too small.")), [null, "The amount is too small."]);
});

test("a pool of ours whose reserves are a minute old gives no price, and nobody says that there is none", async () => {
  const deep = pool(SOL, 10n ** 12n, STRANGE, 10n ** 12n);
  assert.deepEqual((await swap(SOL, STRANGE, 10n ** 9n, [deep])).way, ["Blood pool"]);
  const old: PoolView = { ...deep, old: true };
  await assert.rejects(swap(SOL, STRANGE, 10n ** 9n, [old]), { message: "There is no price right now. Try again." });
  await assert.rejects(swap(STRANGE, SOL, 10n ** 9n, [old]), { message: "There is no price right now. Try again." });
  assert.equal(quoteDirect({ pools: [old] }, SOL, STRANGE, 10n ** 9n, 50), null);
  // It says nothing about another pair, and what it has is still good enough to look at.
  await assert.rejects(swap(SOL, BLOOD, 10n ** 9n, [old]), { message: "There is no pool for SOL and BLOOD here yet." });
  assert.equal(priceIn([old], SOL, STRANGE), 1_000);
});

test("nobody says that there is no pool while ours or the launch curves cannot be read", async () => {
  await assert.rejects(swap(SOL, STRANGE, 10n ** 9n, null), { message: "There is no price right now. Try again." });
  curves[STRANGE.mint] = [502, "The curves do not answer."];
  await assert.rejects(swap(SOL, STRANGE, 10n ** 9n), { message: "The curves do not answer." });
  await assert.rejects(swap(STRANGE, SOL, 10n ** 9n), { message: "The curves do not answer." });
  assert.deepEqual((await swap(SOL, STRANGE, 10n ** 9n, [pool(SOL, 10n ** 12n, STRANGE, 10n ** 12n)])).way, ["Blood pool"]);
});

test("only a clear no means that a coin is not one of theirs", async () => {
  assert.equal(await pumpCoin(STRANGE.mint), null);
  answers[STRANGE.mint] = [502, "There is no price right now. Try again."];
  await assert.rejects(pumpCoin(STRANGE.mint));
  asked = [];
  assert.deepEqual([await pumpCoin(SOL_MINT), await pumpCoin(USDC_MINT), asked.length], [null, null, 0]);
});

test("pump.fun is not asked about a coin that was launched somewhere else", async () => {
  const [there, here] = ["DBC1111111111111111111111111111111111111111", STRANGE.mint];
  launchedOn(there, "Meteora DBC");
  launchedOn(here, "pump.fun");
  launchedOn(here, null);
  asked.length = 0;
  assert.deepEqual([await pumpCoin(there), asked.length], [null, 0]);
  await pumpCoin(here).catch(() => null);
  assert.equal(asked.length, 1);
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
  await assert.rejects(swap(SOL, BLOOD, 10n ** 9n), { message: "There is no pool for SOL and BLOOD here yet." });
  answers[BLOOD.mint] = { ...coin, at: "moving", pool: null };
  await assert.rejects(swap(BLOOD, SOL, 10n ** 9n), { message: "The curve of BLOOD is sold out, and its pool opens in a moment." });
  const curve = named("a curve", "NEW");
  answers[curve.mint] = await coinOf(curve.mint);
  await assert.rejects(swap(curve, SOL, 10n ** 16n), { message: "There is not enough SOL here for that many NEW." });
});

test("an amount that is too small is called so, whoever does not answer", async () => {
  const silent = "There is no price right now. Try again.";
  const coin = await coinOf(BLOOD.mint);
  answers[BLOOD.mint] = coin;
  elsewhere = [502, silent];
  const small = { message: "The amount is too small." };
  for (const pools of [[], null, [{ ...pool(SOL, 10n ** 9n, BLOOD, 10n ** 12n), old: true as const }]]) {
    await assert.rejects(swap(SOL, BLOOD, 1n, pools), small);
    await assert.rejects(swap(BLOOD, SOL, 1n, pools), small);
  }
  // More than there is stays as unknown as it was: those who are silent may have it.
  await assert.rejects(swap(BLOOD, SOL, 10n ** 30n), { message: silent });
  // On the way over USDC as well. Nobody is told to pay with something else because of it.
  elsewhere = { venues: [], against: USDC_MINT };
  venuesByPair[pairKey(SOL, USDC)] = { venues: [realVenue("cpmm", SOL, 10n ** 13n, USDC, 10n ** 12n)], against: null };
  venuesByPair[pairKey(USDC, TRUMP)] = { venues: [realVenue("damm", USDC, 10n ** 12n, TRUMP, 10n ** 11n)], against: null };
  assert.ok((await swap(SOL, TRUMP, 10n ** 6n)).hop);
  await assert.rejects(swap(SOL, TRUMP, 1n), small);
});

test("says what a swap costs: nothing to the site, and what the pools take beside it", async () => {
  assert.equal(feeWords({ fee: null }), "0% Blood fee");
  answers[BLOOD.mint] = await coinOf(BLOOD.mint);
  assert.equal(feeWords(await swap(SOL, BLOOD, 10n ** 9n)), "0% Blood fee · pool fee 1.2%");
  // A quarter of what a pool of our own AMM takes is ours, on the way over another token as well.
  const own = await swap(SOL, STRANGE, 10n ** 6n, [pool(SOL, 10n ** 12n, STRANGE, 10n ** 12n)]);
  assert.equal(feeWords(own), "pool fee 1%");
  assert.equal(feeWords(combineHop(USDC, own, { ...own, pool: null })), "pool fee 1.99%");
  // Nothing on the site promises a swap without any fee.
  for (const file of ["components/Coin.tsx", "components/Scene.tsx", "components/market/TradeBox.tsx", "components/screener/QuickBuy.tsx"])
    assert.doesNotMatch(readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"), /0%[ -](swap )?fee/, file);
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

const venue = (kind: Venue["kind"], a: Token, hasA: bigint, b: Token, hasB: bigint, take = 2_500_000): Venue => ({
  kind,
  address: `${kind} ${hasA}`,
  a: { mint: a.mint, newer: false, tax: null, vault: "" },
  b: { mint: b.mint, newer: false, tax: null, vault: "" },
  takes: [[take, 0], [take, 0]],
  holds: { a: String(hasA), b: String(hasB) },
  more: [],
  steps: [[], []],
});

test("the best pool of Raydium and Meteora is taken, in either direction", async () => {
  const [shallow, deep] = [venue("raydium", STRANGE, 10n ** 12n, SOL, 10n ** 10n), venue("damm", SOL, 10n ** 12n, STRANGE, 10n ** 14n)];
  elsewhere = { venues: [shallow, deep], against: null };
  const one = await swap(SOL, STRANGE, 10n ** 9n);
  assert.deepEqual([one.way, one.venue, one.pump, one.pool, one.fee], [["Meteora pool"], { at: deep, forward: true, turns: 1 }, null, null, 0.0025]);
  const back = await swap(STRANGE, SOL, one.out);
  assert.ok(back.out < 10n ** 9n && back.out > 990_000_000n && back.venue?.forward === false);
  assert.equal(fromVenues([shallow], SOL, STRANGE, 10n ** 9n, 50)?.way[0], "Raydium pool");
});

test("a coin of pump.fun goes to whoever has more for it", async () => {
  answers[BLOOD.mint] = await coinOf(BLOOD.mint);
  const { out } = await swap(SOL, BLOOD, 10n ** 9n);
  elsewhere = { venues: [venue("cpmm", SOL, 10n ** 12n, BLOOD, out * 900n)], against: null };
  assert.deepEqual((await swap(SOL, BLOOD, 10n ** 9n)).way, ["PumpSwap pool"]);
  elsewhere = { venues: [venue("cpmm", SOL, 10n ** 12n, BLOOD, out * 1_100n)], against: null };
  assert.deepEqual((await swap(SOL, BLOOD, 10n ** 9n)).way, ["Raydium pool"]);
});

test("one source that does not answer does not stop the others", async () => {
  answers[BLOOD.mint] = await coinOf(BLOOD.mint);
  elsewhere = [502, "There is no price right now. Try again."];
  assert.deepEqual((await swap(SOL, BLOOD, 10n ** 9n)).way, ["PumpSwap pool"]);
  await assert.rejects(swap(SOL, STRANGE, 10n ** 9n), { message: "There is no price right now. Try again." });
  answers[STRANGE.mint] = [502, "There is no price right now. Try again."];
  elsewhere = { venues: [venue("damm", SOL, 10n ** 12n, STRANGE, 10n ** 12n)], against: null };
  assert.deepEqual((await swap(SOL, STRANGE, 10n ** 9n)).way, ["Meteora pool"]);
});

test("a price that is there waits only a moment for those who say nothing, and a better one that comes in time still wins", async () => {
  answers[BLOOD.mint] = await coinOf(BLOOD.mint);
  const { out } = await swap(SOL, BLOOD, 10n ** 9n);
  const site = globalThis.fetch;
  const slow = (ms: number) => {
    globalThis.fetch = (async (url: string) => {
      if (url.startsWith("/api/venues/")) await new Promise((resolve) => setTimeout(resolve, ms).unref());
      return site(url);
    }) as typeof fetch;
  };
  slow(60_000);
  const [alone, ms] = await took(() => swap(SOL, BLOOD, 10n ** 9n));
  assert.deepEqual(alone.way, ["PumpSwap pool"]);
  assert.ok(ms < 700, `${ms}`);
  elsewhere = { venues: [venue("cpmm", SOL, 10n ** 12n, BLOOD, out * 1_100n)], against: null };
  slow(100);
  const [better] = await took(() => swap(SOL, BLOOD, 10n ** 9n));
  assert.deepEqual(better.way, ["Raydium pool"]);
});

test("a pool of ours with next to nothing in it is no price while somebody else is still asked", async () => {
  answers[BLOOD.mint] = await coinOf(BLOOD.mint);
  // It is known before anybody is asked, and a swap would take all it has.
  const crumbs = pool(SOL, 39n, BLOOD, 26_234n);
  const site = globalThis.fetch;
  const slow = (ms: number) => {
    globalThis.fetch = (async (url: string) => {
      if (url.startsWith("/api/curve/")) await new Promise((resolve) => setTimeout(resolve, ms).unref());
      return site(url);
    }) as typeof fetch;
  };
  slow(1_200);
  const [late] = await took(() => swap(SOL, BLOOD, 5n * 10n ** 8n, [crumbs]));
  assert.deepEqual(late.way, ["PumpSwap pool"]);
  // As long as somebody who may have more does not answer, there is no price.
  slow(0);
  answers[BLOOD.mint] = [502, "There is no price right now. Try again."];
  await assert.rejects(swap(SOL, BLOOD, 5n * 10n ** 8n, [crumbs]), (error) => error instanceof Unsaid);
  // Whoever says no is not waited for.
  delete answers[BLOOD.mint];
  const [ours, ms] = await took(() => swap(SOL, BLOOD, 5n * 10n ** 8n, [crumbs]));
  assert.deepEqual(ours.way, ["Blood pool"]);
  assert.ok(ms < 50, `${ms}`);
});

test("says what a coin of another exchange can be paid with, and what is wrong with an amount", async () => {
  elsewhere = { venues: [], against: USDC_MINT };
  await assert.rejects(swap(SOL, STRANGE, 10n ** 9n), { message: "ODD can only be bought with USDC." });
  await assert.rejects(swap(STRANGE, SOL, 10n ** 9n), { message: "ODD can only be sold for USDC." });
  const range = { ...venue("damm", SOL, 1n, STRANGE, 1n), holds: { liquidity: String(10n ** 28n), price: String(1n << 64n), low: String(1n << 63n), high: String(1n << 65n) } };
  elsewhere = { venues: [range], against: null };
  assert.ok((await swap(SOL, STRANGE, 10n ** 8n)).out > 0n);
  await assert.rejects(swap(SOL, STRANGE, 10n ** 12n), { message: "There is not enough ODD here for that many SOL." });
  await assert.rejects(swap(SOL, STRANGE, 1n), { message: "The amount is too small." });
});

/** Builds a venue with valid Solana public keys so transaction assembly and byte-size measurement run end to end. */
function realVenue(kind: Venue["kind"], a: Token, hasA: bigint, b: Token, hasB: bigint, take = 2_500_000, stepCount = 0): Venue {
  const moreCount = kind === "cpmm" || kind === "clmm" ? 2 : kind === "dlmm" || kind === "orca" ? 1 : 0;
  const steps = Array.from({ length: stepCount }, () => PublicKey.unique().toBase58());
  return {
    kind,
    address: PublicKey.unique().toBase58(),
    a: { mint: a.mint, newer: a.newer, tax: null, vault: PublicKey.unique().toBase58() },
    b: { mint: b.mint, newer: b.newer, tax: null, vault: PublicKey.unique().toBase58() },
    takes: [[take, 0], [take, 0]],
    holds: { a: String(hasA), b: String(hasB) },
    more: Array.from({ length: moreCount }, () => PublicKey.unique().toBase58()),
    steps: [steps, steps],
  };
}

const isCloseWsol = (ix: web3.TransactionInstruction) => ix.programId.equals(TOKEN) && ix.data.length === 1 && ix.data[0] === 9;
const isSyncNative = (ix: web3.TransactionInstruction) => ix.programId.equals(TOKEN) && ix.data.length === 1 && ix.data[0] === 17;

test("bridgesFor picks the expected intermediate tokens for every pair shape", () => {
  assert.deepEqual(bridgesFor(SOL, USDC), []);
  assert.deepEqual(bridgesFor(USDC, SOL), []);
  assert.deepEqual(bridgesFor(SOL, SOL), []);
  assert.deepEqual(bridgesFor(SOL, TRUMP).map((t) => t.mint), [USDC_MINT]);
  assert.deepEqual(bridgesFor(TRUMP, SOL).map((t) => t.mint), [USDC_MINT]);
  assert.deepEqual(bridgesFor(USDC, BLOOD).map((t) => t.mint), [SOL_MINT]);
  assert.deepEqual(bridgesFor(BLOOD, USDC).map((t) => t.mint), [SOL_MINT]);
  assert.deepEqual(bridgesFor(TRUMP, BONK).map((t) => t.mint), [SOL_MINT, USDC_MINT]);
});

test("SOL -> USDC -> Token multi-hop succeeds when no direct SOL pool exists (e.g. TRUMP)", async () => {
  const solUsdc = realVenue("cpmm", SOL, 10_000n * 10n ** 9n, USDC, 1_500_000n * 10n ** 6n);
  const usdcTrump = realVenue("damm", USDC, 2_000_000n * 10n ** 6n, TRUMP, 200_000n * 10n ** 6n);
  venuesByPair[pairKey(SOL, TRUMP)] = { venues: [], against: USDC_MINT };
  venuesByPair[pairKey(SOL, USDC)] = { venues: [solUsdc], against: null };
  venuesByPair[pairKey(USDC, TRUMP)] = { venues: [usdcTrump], against: null };

  const best = await swap(SOL, TRUMP, 1_000_000_000n, [], 50);
  assert.ok(best.hop);
  assert.equal(best.hop.bridge.mint, USDC_MINT);
  assert.equal(best.hop.second.amount, best.hop.first.least);
  assert.equal(best.pool, null);
  assert.equal(best.pump, null);
  assert.equal(best.venue, null);
  assert.equal(best.out, best.hop.second.out);
  assert.equal(best.least, best.hop.second.least);
  assert.equal(best.pays, 1_000_000_000n);
  assert.deepEqual(best.way, ["Raydium pool to USDC", "Meteora pool"]);
  assert.equal(best.way.join(", then "), "Raydium pool to USDC, then Meteora pool");
  assert.ok(Math.abs(best.fee - (1 - (1 - 0.0025) * (1 - 0.0025))) < 1e-12);
  assert.ok(best.impact >= 0 && best.impact <= 1);
  // Selling TRUMP back into SOL works through the same USDC bridge.
  const back = await swap(TRUMP, SOL, best.out, [], 50);
  assert.ok(back.hop && back.hop.bridge.mint === USDC_MINT);
  assert.ok(back.out > 950_000_000n && back.out < 1_000_000_000n);
});

test("USDC -> SOL -> PumpCoin multi-hop routes through PumpSwap and bonding curves with zero extra curve fetches", async () => {
  const bloodCoin = await coinOf(BLOOD.mint);
  answers[BLOOD.mint] = bloodCoin;
  const solUsdc = realVenue("cpmm", SOL, 10_000n * 10n ** 9n, USDC, 1_500_000n * 10n ** 6n);
  venuesByPair[pairKey(USDC, SOL)] = { venues: [solUsdc], against: null };

  const buyBlood = await swap(USDC, BLOOD, 150n * 10n ** 6n, [], 100);
  assert.ok(buyBlood.hop);
  assert.equal(buyBlood.hop.bridge.mint, SOL_MINT);
  assert.equal(buyBlood.hop.first.venue?.at.address, solUsdc.address);
  assert.equal(buyBlood.hop.second.pump?.coin.mint, BLOOD.mint);
  assert.equal(buyBlood.hop.second.pump?.buys, true);
  assert.equal(buyBlood.hop.second.amount, buyBlood.hop.first.least);
  assert.deepEqual(buyBlood.way, ["Raydium pool to SOL", "PumpSwap pool"]);
  // Only one /api/curve fetch was made (for BLOOD), zero for SOL or USDC.
  assert.deepEqual(asked.filter((url) => url.startsWith("/api/curve/")), [`/api/curve/${BLOOD.mint}`]);

  // Selling BLOOD straight into USDC routes BLOOD -> SOL (PumpSwap) -> USDC (Raydium CPMM).
  asked = [];
  const sellBlood = await swap(BLOOD, USDC, buyBlood.out, [], 100);
  assert.ok(sellBlood.hop && sellBlood.hop.bridge.mint === SOL_MINT);
  assert.equal(sellBlood.hop.first.pump?.buys, false);
  assert.equal(sellBlood.hop.second.venue?.at.address, solUsdc.address);
  assert.ok(sellBlood.out > 130n * 10n ** 6n && sellBlood.out < 150n * 10n ** 6n);
  assert.deepEqual(asked.filter((url) => url.startsWith("/api/curve/")), [`/api/curve/${BLOOD.mint}`]);

  // Buying a live pump.fun bonding-curve coin with USDC also works via SOL bridge.
  const curveToken = named("a curve", "NEW");
  answers[curveToken.mint] = await coinOf(curveToken.mint);
  const buyCurve = await swap(USDC, curveToken, 75n * 10n ** 6n, [], 100);
  assert.ok(buyCurve.hop && buyCurve.hop.bridge.mint === SOL_MINT);
  assert.equal(buyCurve.hop.second.pump?.coin.curve !== null, true);
  assert.deepEqual(buyCurve.way, ["Raydium pool to SOL", "pump.fun curve"]);
});

test("Token A -> SOL -> Token B and Token A -> USDC -> Token B compete and pick the higher output", async () => {
  const bloodCoin = await coinOf(BLOOD.mint);
  const solBonk = realVenue("damm", SOL, 5_000n * 10n ** 9n, BONK, 5_000_000_000n * 10n ** 5n);
  const bloodUsdc = realVenue("cpmm", BLOOD, 100_000n * 10n ** 6n, USDC, 1_000n * 10n ** 6n);
  const usdcBonk = realVenue("cpmm", USDC, 100_000n * 10n ** 6n, BONK, 1_000_000_000n * 10n ** 5n);

  // Pure deterministic check via quoteViaBridge + combineHop.
  const viaSol = quoteViaBridge({ pools: [], sold: bloodCoin, secondVenues: [solBonk] }, BLOOD, BRIDGE_SOL, BONK, 10_000_000_000n, 100);
  assert.ok(viaSol?.hop && viaSol.hop.bridge.mint === SOL_MINT);
  assert.equal(viaSol.hop.first.pump?.buys, false);
  assert.equal(viaSol.hop.second.venue?.at.address, solBonk.address);

  // Full quote() competes SOL and USDC bridges for BLOOD -> BONK.
  answers[BLOOD.mint] = bloodCoin;
  venuesByPair[pairKey(SOL, BONK)] = { venues: [solBonk], against: null };
  venuesByPair[pairKey(BLOOD, USDC)] = { venues: [bloodUsdc], against: null };
  venuesByPair[pairKey(USDC, BONK)] = { venues: [usdcBonk], against: null };

  const best = await swap(BLOOD, BONK, 10_000_000_000n, [], 100);
  const viaUsdc = quoteViaBridge({ pools: [], firstVenues: [bloodUsdc], secondVenues: [usdcBonk] }, BLOOD, BRIDGE_USDC, BONK, 10_000_000_000n, 100);
  assert.ok(viaSol && viaUsdc);
  assert.equal(best.out, viaSol.out >= viaUsdc.out ? viaSol.out : viaUsdc.out);
  assert.equal(best.hop?.bridge.mint, viaSol.out >= viaUsdc.out ? SOL_MINT : USDC_MINT);
});

test("direct pool beats 2-hop when direct pays more, and 2-hop beats shallow direct pool when 2-hop pays more", () => {
  const solUsdc = realVenue("cpmm", SOL, 10_000n * 10n ** 9n, USDC, 1_500_000n * 10n ** 6n);
  const usdcTrump = realVenue("damm", USDC, 2_000_000n * 10n ** 6n, TRUMP, 200_000n * 10n ** 6n);
  const deepDirect = realVenue("cpmm", SOL, 10_000n * 10n ** 9n, TRUMP, 200_000n * 10n ** 6n);
  const shallowDirect = realVenue("cpmm", SOL, 2n * 10n ** 9n, TRUMP, 30n * 10n ** 6n);

  const hopped = quoteViaBridge({ pools: [], firstVenues: [solUsdc], secondVenues: [usdcTrump] }, SOL, BRIDGE_USDC, TRUMP, 1_000_000_000n, 50)!;
  const goodDirect = quoteDirect({ pools: [], venues: [deepDirect] }, SOL, TRUMP, 1_000_000_000n, 50)!;
  const badDirect = quoteDirect({ pools: [], venues: [shallowDirect] }, SOL, TRUMP, 1_000_000_000n, 50)!;

  assert.ok(goodDirect.out > hopped.out, "deep direct pool should pay more than 2-hop");
  assert.ok(hopped.out > badDirect.out, "2-hop should beat shallow direct pool");
});

test("direct vs 2-hop selection works end to end in quote(), and bridge errors never break a working direct quote", async () => {
  const solUsdc = realVenue("cpmm", SOL, 10_000n * 10n ** 9n, USDC, 1_500_000n * 10n ** 6n);
  const usdcTrump = realVenue("damm", USDC, 2_000_000n * 10n ** 6n, TRUMP, 200_000n * 10n ** 6n);
  const deepDirect = realVenue("cpmm", SOL, 10_000n * 10n ** 9n, TRUMP, 200_000n * 10n ** 6n);
  const shallowDirect = realVenue("cpmm", SOL, 2n * 10n ** 9n, TRUMP, 30n * 10n ** 6n);

  venuesByPair[pairKey(SOL, USDC)] = { venues: [solUsdc], against: null };
  venuesByPair[pairKey(USDC, TRUMP)] = { venues: [usdcTrump], against: null };

  // Deep direct wins over 2-hop.
  venuesByPair[pairKey(SOL, TRUMP)] = { venues: [deepDirect], against: null };
  const directWin = await swap(SOL, TRUMP, 1_000_000_000n);
  assert.equal(directWin.hop, null);
  assert.equal(directWin.venue?.at.address, deepDirect.address);

  // 2-hop beats shallow direct.
  venuesByPair[pairKey(SOL, TRUMP)] = { venues: [shallowDirect], against: null };
  const hopWin = await swap(SOL, TRUMP, 1_000_000_000n);
  assert.ok(hopWin.hop && hopWin.hop.bridge.mint === USDC_MINT);

  // Failing bridge venue fetch never breaks a working direct quote.
  venuesByPair[pairKey(SOL, USDC)] = [502, "Bridge temporarily unavailable."];
  const resilientDirect = await swap(SOL, TRUMP, 1_000_000_000n);
  assert.equal(resilientDirect.hop, null);
  assert.equal(resilientDirect.venue?.at.address, shallowDirect.address);

  // Failing direct venue fetch never breaks a working 2-hop quote.
  venuesByPair[pairKey(SOL, TRUMP)] = [502, "Direct temporarily unavailable."];
  venuesByPair[pairKey(SOL, USDC)] = { venues: [solUsdc], against: null };
  const resilientHop = await swap(SOL, TRUMP, 1_000_000_000n);
  assert.ok(resilientHop.hop && resilientHop.hop.bridge.mint === USDC_MINT);
});

test("atomic 2-hop transactions (CPMM + CPMM and DAMM + CPMM) compile to <= 1,232 bytes in a single order", async () => {
  const solUsdcCpmm = realVenue("cpmm", SOL, 10_000n * 10n ** 9n, USDC, 1_500_000n * 10n ** 6n);
  const usdcTrumpCpmm = realVenue("cpmm", USDC, 2_000_000n * 10n ** 6n, TRUMP, 200_000n * 10n ** 6n);
  const usdcTrumpDamm = realVenue("damm", USDC, 2_000_000n * 10n ** 6n, TRUMP, 200_000n * 10n ** 6n);

  for (const [label, secondVenue] of [["CPMM + CPMM", usdcTrumpCpmm], ["CPMM + DAMM", usdcTrumpDamm]] as const) {
    const hopped = quoteViaBridge({ pools: [], firstVenues: [solUsdcCpmm], secondVenues: [secondVenue] }, SOL, BRIDGE_USDC, TRUMP, 1_000_000_000n, 50)!;
    const orders = await buildSwapOrders(USER.toBase58(), hopped);
    assert.equal(orders.length, 1, `${label} must compile into 1 atomic order`);
    assert.equal(orders[0].elsewhere, true);
    const bytes = measureOrder(web3, USER, orders[0]);
    assert.ok(bytes <= MAX_TX_BYTES, `${label} serialized size ${bytes} exceeds ${MAX_TX_BYTES}`);
    // SOL wrapped once at start and unwrapped once at end.
    assert.equal(orders[0].instructions.filter(isSyncNative).length, 1, `${label} should wrap SOL once`);
    assert.equal(orders[0].instructions.filter(isCloseWsol).length, 1, `${label} should unwrap WSOL once`);
  }
});

test("atomic 2-hop handles WSOL <-> native SOL transitions across PumpSwap, pump.fun curves, and Blood pools", async () => {
  const solUsdcCpmm = realVenue("cpmm", SOL, 10_000n * 10n ** 9n, USDC, 1_500_000n * 10n ** 6n);
  const bloodCoin = await coinOf(BLOOD.mint);
  const curveToken = named("a curve", "NEW");
  const curveCoin = await coinOf(curveToken.mint);

  // 1. USDC -> WSOL (CPMM) -> BLOOD (PumpSwap): WSOL stays wrapped between legs, unwraps once at end.
  const usdcToBlood = quoteViaBridge({ pools: [], bought: bloodCoin, firstVenues: [solUsdcCpmm] }, USDC, BRIDGE_SOL, BLOOD, 150n * 10n ** 6n, 100)!;
  const pumpPoolOrders = await buildSwapOrders(USER.toBase58(), usdcToBlood);
  assert.equal(pumpPoolOrders.length, 1);
  assert.equal(pumpPoolOrders[0].elsewhere, true);
  assert.ok(measureOrder(web3, USER, pumpPoolOrders[0]) <= MAX_TX_BYTES);
  assert.equal(pumpPoolOrders[0].instructions.filter(isSyncNative).length, 0);
  assert.equal(pumpPoolOrders[0].instructions.filter(isCloseWsol).length, 1);

  // 2. USDC -> WSOL (CPMM) -> NEW (pump.fun curve buy): unwraps WSOL between legs so native SOL pays curve, no trailing unwrap.
  const usdcToCurve = quoteViaBridge({ pools: [], bought: curveCoin, firstVenues: [solUsdcCpmm] }, USDC, BRIDGE_SOL, curveToken, 75n * 10n ** 6n, 100)!;
  const curveBuyOrders = await buildSwapOrders(USER.toBase58(), usdcToCurve);
  assert.equal(curveBuyOrders.length, 1);
  assert.ok(measureOrder(web3, USER, curveBuyOrders[0]) <= MAX_TX_BYTES);
  assert.equal(curveBuyOrders[0].instructions.filter(isCloseWsol).length, 1);
  assert.equal(isCloseWsol(curveBuyOrders[0].instructions.at(-1)!), false, "unwrap must occur before the curve buy, not at the end");

  // 3. NEW (pump.fun curve sell) -> native SOL -> wrap(first.least) -> USDC (CPMM): wraps between legs and unwraps once at end.
  const curveToUsdc = quoteViaBridge({ pools: [], sold: curveCoin, secondVenues: [solUsdcCpmm] }, curveToken, BRIDGE_SOL, USDC, 50_000_000_000n, 100)!;
  const curveSellOrders = await buildSwapOrders(USER.toBase58(), curveToUsdc);
  assert.equal(curveSellOrders.length, 1);
  assert.ok(measureOrder(web3, USER, curveSellOrders[0]) <= MAX_TX_BYTES);
  assert.equal(curveSellOrders[0].instructions.filter(isSyncNative).length, 1);
  assert.equal(curveSellOrders[0].instructions.filter(isCloseWsol).length, 1);
  assert.equal(isCloseWsol(curveSellOrders[0].instructions.at(-1)!), true);

  // 4. Blood pool + CPMM: atomic, and `elsewhere` is NOT set because our AMM program is invoked.
  const bloodSolUsdc = pool(SOL, 10_000n * 10n ** 9n, USDC, 1_500_000n * 10n ** 6n);
  const usdcTrumpCpmm = realVenue("cpmm", USDC, 2_000_000n * 10n ** 6n, TRUMP, 200_000n * 10n ** 6n);
  const bloodHop = quoteViaBridge({ pools: [bloodSolUsdc], secondVenues: [usdcTrumpCpmm] }, SOL, BRIDGE_USDC, TRUMP, 1_000_000_000n, 50)!;
  const bloodOrders = await buildSwapOrders(USER.toBase58(), bloodHop);
  assert.equal(bloodOrders.length, 1);
  assert.equal(bloodOrders[0].elsewhere, undefined);
  assert.ok(measureOrder(web3, USER, bloodOrders[0]) <= MAX_TX_BYTES);
});

test("oversized 2-hop swap automatically falls back to two sequential orders, each <= 1,232 bytes", async () => {
  const bigClmm = realVenue("clmm", SOL, 10_000n * 10n ** 9n, USDC, 1_500_000n * 10n ** 6n, 2_500_000, 10);
  const bigDlmm = realVenue("dlmm", USDC, 2_000_000n * 10n ** 6n, TRUMP, 200_000n * 10n ** 6n, 2_500_000, 10);
  const first = fromVenues([bigClmm], SOL, BRIDGE_USDC, 1_000_000_000n, 25)!;
  const second = fromVenues([bigDlmm], BRIDGE_USDC, TRUMP, first.least, 25)!;
  const oversized = combineHop(BRIDGE_USDC, first, second);

  const orders = await buildSwapOrders(USER.toBase58(), oversized);
  assert.equal(orders.length, 2, "oversized CLMM + DLMM hop must fall back to 2 sequential orders");
  assert.ok(measureOrder(web3, USER, orders[0]) <= MAX_TX_BYTES);
  assert.ok(measureOrder(web3, USER, orders[1]) <= MAX_TX_BYTES);
  assert.equal(orders[0].elsewhere, true);
  assert.equal(orders[1].elsewhere, true);

  // Also verify compute-budget overflow falls back to 2 orders even when byte size fits.
  const cpmm1 = realVenue("cpmm", SOL, 10_000n * 10n ** 9n, USDC, 1_500_000n * 10n ** 6n);
  const cpmm2 = realVenue("cpmm", USDC, 2_000_000n * 10n ** 6n, TRUMP, 200_000n * 10n ** 6n);
  const heavy1 = { ...fromVenues([cpmm1], SOL, BRIDGE_USDC, 1_000_000_000n, 25)!, venue: { at: cpmm1, forward: true, turns: 60 } };
  const heavy2 = { ...fromVenues([cpmm2], BRIDGE_USDC, TRUMP, heavy1.least, 25)!, venue: { at: cpmm2, forward: true, turns: 60 } };
  const heavyOrders = await buildSwapOrders(USER.toBase58(), combineHop(BRIDGE_USDC, heavy1, heavy2));
  assert.equal(heavyOrders.length, 2, "2-hop exceeding 1,400,000 CU must fall back to 2 sequential orders");
});

test("a curve of LaunchLab that stands on another coin is reached over that coin", async () => {
  const NEW = token("NewXbCJ5Fq8Dkjt3ChuTM8eZzRPqzTWEfPhQqaStr4n", "NEW");
  const curveIn = (at: Token): LaunchCurve => ({
    kind: "launchlab",
    address: "curve",
    mint: NEW.mint,
    decimals: NEW.decimals,
    newer: false,
    tax: null,
    quote: { mint: at.mint, decimals: at.decimals, newer: false, tax: null },
    baseVault: "",
    quoteVault: "",
    launchlab: { config: "", platform: "", creator: "", curveType: 0, virtualBase: "1073025605596382", virtualQuote: "30000852951", realBase: "100000000000000", realQuote: "3000000000", totalBaseSell: "793100000000000", totalFundRaising: "85000000000", protocolFeeRate: 2_500, platformFeeRate: 10_000, creatorFeeRate: 0 },
    dbc: null,
  });
  curves[NEW.mint] = curveIn(STRANGE);
  // Nobody has the coin it stands on for SOL.
  await assert.rejects(swap(SOL, NEW, 10n ** 8n), { message: "NEW can only be bought with ODD." });
  await assert.rejects(swap(NEW, SOL, 10n ** 10n), { message: "NEW can only be sold for ODD." });
  assert.equal(await payElsewhere(NEW.mint), STRANGE.mint);
  assert.deepEqual((await swap(STRANGE, NEW, 10n ** 8n)).way, ["Raydium LaunchLab curve"]);

  venuesByPair[pairKey(SOL, STRANGE)] = { venues: [venue("cpmm", SOL, 10n ** 13n, STRANGE, 10n ** 13n)], against: null };
  const there = await swap(SOL, NEW, 10n ** 8n);
  const back = await swap(NEW, SOL, there.out);
  assert.deepEqual([there.way, back.way].map((way) => way.map((step) => step.replace(STRANGE.symbol, "it"))), [["Raydium pool to it", "Raydium LaunchLab curve"], ["Raydium LaunchLab curve to it", "Raydium pool"]]);
  assert.ok(back.out < 10n ** 8n && back.out > 9n * 10n ** 7n, String(back.out));
  assert.equal(await payElsewhere(NEW.mint), null);

  curves[NEW.mint] = curveIn(SOL);
  await assert.rejects(swap(NEW, SOL, 10n ** 16n), { message: "There is not enough SOL here for that many NEW." });
  assert.equal(await payElsewhere(NEW.mint), SOL_MINT);
  // A pool that was emptied.
  venuesByPair[pairKey(SOL, STRANGE)] = { venues: [], against: SOL_MINT };
  await assert.rejects(swap(SOL, STRANGE, 10n ** 8n), { message: "There is not enough ODD here for that many SOL." });
});
