import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import * as web3 from "@solana/web3.js";
import { Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { TOKEN } from "../src/lib/amm.ts";
import { Said } from "../src/lib/ask.ts";
import type { Get } from "../src/lib/book.ts";
import { buildSwapOrders, MAX_TX_BYTES, measureOrder, type Order, type Stage } from "../src/lib/carry.ts";
import { writeDown } from "../src/lib/pad/build.ts";
import { isLarge, open, V1_BYTES } from "../src/lib/pad/message.ts";
import type { PumpCoin } from "../src/lib/pump.ts";
import { readLadder } from "../src/lib/pump-read.ts";
import { hopsIn, PUMP_SWAP } from "../src/lib/pump-trade.ts";
import { feeOver, wayTo } from "../src/lib/pump-way.ts";
import { type Elsewhere, gatesFor, payFor, quote } from "../src/lib/quote.ts";
import { SOL_MINT, type Token, USDC_MINT } from "../src/lib/token.ts";
import type { Venue } from "../src/lib/venue.ts";
import { withPhantom } from "./phantom.ts";
import "./site.ts";

// Swaps of coins that are paired with other coins of pump.fun. What pump.fun's own program paid for them on 30 December 2026
// stands in the fixture.

interface Fixture {
  accounts: Record<string, [string, number, string]>;
  coins: { mint: string; what: string; swaps: ["buy" | "sell", amount: string, out: string][] }[];
}
const { accounts, coins }: Fixture = JSON.parse(readFileSync(new URL("./fixtures/pump-way.json", import.meta.url), "utf8"));
const chain: Get = async (keys) =>
  keys.map((key) => {
    const [owner, length, text] = accounts[key.toBase58()] ?? [];
    return owner ? { owner, data: Buffer.concat([Buffer.from(text, "base64")], length) } : null;
  });
const token = (mint: string, symbol: string, decimals = 6, newer = false): Token => ({ mint, symbol, decimals, name: symbol, image: null, newer, price: null });
const [SOL, USDC] = [token(SOL_MINT, "SOL", 9), token(USDC_MINT, "USDC")];
const USER = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 11));

/** One of the coins of the fixture, with those below it, and as a token. */
async function coinOf(what: string) {
  const { mint, swaps } = coins.find((one) => one.what.startsWith(what))!;
  return { coin: (await readLadder(new PublicKey(mint), chain))!, token: token(mint, "NEW", 6, true), swaps };
}
/** The same coin on another ground: the last one below it is paired with this token instead of SOL. */
const onto = (coin: PumpCoin, { mint, decimals, newer }: Token): PumpCoin => {
  const under = coin.under!.map((one, i, all) => (i === all.length - 1 ? { ...one, quote: { mint, decimals, newer, tax: null } } : one));
  return { ...coin, under };
};
/** Another coin that is paired with the same one. */
const twinOf = ({ coin, token: { mint } }: { coin: PumpCoin; token: Token }) => {
  const other = PublicKey.findProgramAddressSync([Buffer.from("twin")], new PublicKey(mint))[0].toBase58();
  return { coin: { ...coin, mint: other }, token: token(other, "TWIN", 6, true) };
};

const pairKey = (a: Token, b: Token) => [a.mint, b.mint].sort().join("/");
let answers: Record<string, PumpCoin>;
let venues: Record<string, Elsewhere>;
/** What the site calls a token. Whoever is not in here has no name. */
let called: Record<string, string>;
let asked: string[];
beforeEach(() => {
  [answers, venues, called, asked] = [{}, {}, {}, []];
  globalThis.fetch = (async (url: string) => {
    asked.push(url);
    const [, , what, mint] = url.split("/");
    if (what === "venues") return Response.json(venues[url.slice("/api/venues/".length)] ?? { venues: [], against: null });
    if (what === "launch-curve") return Response.json({ error: "This is no LaunchLab or DBC curve." }, { status: 404 });
    if (what === "tokens") return called[mint] ? Response.json({ token: token(mint, called[mint]) }) : Response.json({ error: "No such token." }, { status: 404 });
    return answers[mint] ? Response.json({ coin: answers[mint] }) : Response.json({ error: "This is no coin of pump.fun." }, { status: 404 });
  }) as typeof fetch;
});
const swap = (from: Token, to: Token, amount: bigint, long = false, slippage = 100) => quote([], from, to, amount, slippage, new AbortController().signal, long);

const venue = (kind: Venue["kind"], a: Token, hasA: bigint, b: Token, hasB: bigint): Venue => ({
  kind,
  address: PublicKey.unique().toBase58(),
  a: { mint: a.mint, newer: a.newer, tax: null, vault: PublicKey.unique().toBase58() },
  b: { mint: b.mint, newer: b.newer, tax: null, vault: PublicKey.unique().toBase58() },
  takes: [[2_500_000, 0], [2_500_000, 0]],
  holds: { a: String(hasA), b: String(hasB) },
  more: kind === "cpmm" ? [PublicKey.unique().toBase58(), PublicKey.unique().toBase58()] : [],
  steps: [[], []],
});
const bytesOf = (order: Order) => (order.long ? writeDown({ user: USER, large: true, adds: false, tables: [], price: 100_000 }, order.instructions)!.length : measureOrder(web3, USER, order));
const kinds = ({ instructions }: Order) => instructions.map((one: TransactionInstruction) => `${one.programId.toBase58().slice(0, 4)} ${one.data[0]}`);
const [MAKE, CLOSE, COUNT, THROUGH] = ["ATok 1", "Toke 9", "Toke 17", `${PUMP_SWAP.toBase58().slice(0, 4)} ${0x2b}`];

for (const { mint, what, swaps } of coins) {
  test(`${what}: it is swapped for SOL in one go, for what pump.fun's own program pays`, async () => {
    const coin = (await readLadder(new PublicKey(mint), chain))!;
    const one = token(mint, "NEW", 6, true);
    answers[mint] = coin;
    for (const [kind, amount, out] of swaps) {
      const [from, to] = kind === "buy" ? [SOL, one] : [one, SOL];
      const best = await swap(from, to, BigInt(amount), true);
      assert.deepEqual([String(best.out), String(best.pays), best.hop, best.pump, best.through?.buys], [out, amount, null, null, kind === "buy"], `${kind} ${amount}`);
      assert.equal(best.least, (best.out * 9_900n) / 10_000n || 1n, "the least holds for the end of the way");
      assert.equal(best.fee, feeOver(wayTo(coin, SOL_MINT)!));
      const [order, ...more] = await buildSwapOrders(USER.toBase58(), best, { long: true });
      assert.deepEqual([more.length, order.elsewhere, order.instructions.map(hopsIn).filter(Boolean)], [0, true, [wayTo(coin, SOL_MINT)!.length]]);
      assert.ok(bytesOf(order) <= (order.long ? V1_BYTES : MAX_TX_BYTES));
      const { data } = order.instructions.find(hopsIn)!;
      assert.deepEqual([data.readBigUInt64LE(8), data.readBigUInt64LE(16)], [best.amount, best.least]);
      // The account for SOL is gone at the end, whatever it was there for.
      assert.equal(kinds(order).at(-1), CLOSE);
    }
  });
}

test("the steps of the way have the names of the coins in between, and nobody is asked for anything else than those", async () => {
  const { coin, token: one } = await coinOf("three pools");
  answers[one.mint] = coin;
  const [below, last] = coin.under!;
  called = { [below.mint]: "MID", [last.mint]: "LOW" };
  assert.deepEqual((await swap(SOL, one, 5_000_000n)).way, ["PumpSwap pool to LOW", "PumpSwap pool to MID", "PumpSwap pool"]);
  assert.deepEqual(asked, [
    `/api/curve/${one.mint}`,
    `/api/venues/${pairKey(SOL, one)}`,
    `/api/venues/${pairKey(SOL, USDC)}`,
    `/api/venues/${pairKey(USDC, one)}`,
    `/api/tokens/${below.mint}`,
    `/api/tokens/${last.mint}`,
  ]);
  asked = [];
  assert.deepEqual((await swap(one, SOL, 5_000_000_000n)).way, ["PumpSwap pool to MID", "PumpSwap pool to LOW", "PumpSwap pool"]);
  assert.ok(!asked.some((url) => url.startsWith("/api/tokens/")), "a name stays what it is");
});

test("where a transaction has no room for the whole way, it is long for a wallet that signs that, and two for any other", async () => {
  const { coin, token: one } = await coinOf("a curve in a coin that has a curve");
  answers[one.mint] = coin;
  for (const [from, to, amount] of [[SOL, one, 5_000_000n], [one, SOL, 1_000_000_000_000n]] as const) {
    const whole = await swap(from, to, amount, true);
    const [single, ...none] = await buildSwapOrders(USER.toBase58(), whole, { long: true });
    assert.deepEqual([whole.through?.way.length, none.length, single.long], [4, 0, true]);
    const half = await swap(from, to, amount, false);
    assert.ok(half.hop && !half.through && half.out < whole.out, "each half takes its own fees");
    assert.equal(half.hop.second.amount, half.hop.first.least);
    const orders = await buildSwapOrders(USER.toBase58(), half);
    assert.equal(orders.length, 2);
    for (const order of orders) assert.ok(!order.long && bytesOf(order) <= MAX_TX_BYTES);
  }
});

test("two coins that are paired with the same one change over there or further down, and nobody else is asked", async () => {
  const one = await coinOf("a curve that a buy empties");
  const [twin, pair] = [twinOf(one), one.coin.quote.mint];
  const halves = [one.token, twin.token].map((half) => `/api/venues/${[half.mint, pair].sort().join("/")}`);
  // The one that both stand on is no coin of pump.fun.
  for (const { coin, token } of [one, twin]) answers[token.mint] = { ...coin, under: undefined };
  const there = await swap(one.token, twin.token, 1_000_000_000n);
  assert.deepEqual([there.hop?.bridge.mint, there.hop?.first.pump?.buys, there.hop?.second.pump?.buys], [pair, false, true]);
  const [order, ...none] = await buildSwapOrders(USER.toBase58(), there);
  assert.equal(none.length, 0);
  assert.ok(bytesOf(order) <= MAX_TX_BYTES);
  // It is one, and has a pool: there pump.fun takes a nineteenth of what it takes on a curve, so more arrives.
  for (const { coin, token } of [one, twin]) answers[token.mint] = coin;
  const below = await swap(one.token, twin.token, 1_000_000_000n);
  assert.deepEqual([below.hop?.bridge.mint, below.hop?.first.through?.buys, below.hop?.second.through?.buys], [one.coin.under![0].quote.mint, false, true]);
  assert.ok(below.out > there.out);
  assert.ok(!asked.some((url) => halves.includes(url)));
});

test("a way that ends in another token goes on over the pools of others, all of it at once if the wallet signs that", async () => {
  const GOLD = token("Go1dXbCJ5Fq8Dkjt3ChuTM8eZzRPqzTWEfPhQqaxyz12", "GOLD", 8);
  const { coin, token: one } = await coinOf("three pools");
  answers[one.mint] = onto(coin, GOLD);
  const root = coin.under!.at(-1)!;
  venues[pairKey(SOL, GOLD)] = { venues: [venue("cpmm", SOL, 10n ** 13n, GOLD, BigInt(root.pool!.quote))], against: null };
  called = { [GOLD.mint]: "GOLD", [coin.under![0].mint]: "MID", [root.mint]: "LOW" };
  const best = await swap(SOL, one, 1_000_000_000n, true);
  assert.deepEqual(best.way, ["Raydium pool to GOLD", "PumpSwap pool to LOW", "PumpSwap pool to MID", "PumpSwap pool"]);
  assert.deepEqual([best.hop?.bridge.mint, best.hop?.second.through?.buys], [GOLD.mint, true]);
  const [order, ...none] = await buildSwapOrders(USER.toBase58(), best, { long: true });
  assert.deepEqual([none.length, order.long, order.elsewhere], [0, true, true]);
  assert.ok(bytesOf(order) <= V1_BYTES);
  // SOL goes in once and what is left of it comes back once.
  assert.deepEqual([kinds(order).filter((kind) => kind === COUNT).length, kinds(order).filter((kind) => kind === CLOSE).length], [1, 1]);
  assert.equal((await buildSwapOrders(USER.toBase58(), await swap(SOL, one, 1_000_000_000n))).length, 2);
  const back = await swap(one, SOL, best.out, true);
  assert.deepEqual([back.hop?.first.through?.buys, back.hop?.second.venue?.forward], [false, false]);
  assert.ok(back.out < 1_000_000_000n);
});

test("a curve that is paid out of the wallet still wants to see an account for SOL, in the middle of a swap as well", async () => {
  const { coin, token: one } = await coinOf("three curves");
  answers[one.mint] = coin;
  venues[pairKey(SOL, USDC)] = { venues: [venue("cpmm", SOL, 10n ** 13n, USDC, 15n * 10n ** 11n)], against: null };
  const best = await swap(USDC, one, 10_000_000n, true);
  assert.deepEqual([best.hop?.bridge.mint, best.hop?.second.through?.buys], [SOL_MINT, true]);
  const [order, ...none] = await buildSwapOrders(USER.toBase58(), best, { long: true });
  assert.equal(none.length, 0);
  const steps = kinds(order);
  const at = steps.indexOf(THROUGH);
  // What the first half brought is unwrapped, then an empty account is there while the way goes on, and it is closed at the end.
  const [opened, closed] = [steps.slice(0, at).lastIndexOf(MAKE), steps.slice(0, at).indexOf(CLOSE)];
  assert.ok(closed >= 0 && closed < opened && steps.at(-1) === CLOSE, steps.join(", "));
  const purse = order.instructions[steps.indexOf(CLOSE)].keys[0].pubkey;
  assert.ok(order.instructions.slice(closed + 1, at).some(({ keys }) => keys[1]?.pubkey.equals(purse)));
  assert.ok(order.instructions[steps.length - 1].programId.equals(TOKEN));
});

test("what a coin is paid with at first: SOL wherever it can be had for that", async () => {
  const { coin } = await coinOf("three pools");
  assert.deepEqual(await payFor(coin), { mint: SOL_MINT, fee: feeOver(wayTo(coin, SOL_MINT)!) });
  const { mint } = coin.under!.at(-1)!;
  const direct = coin.under!.at(-1)!;
  assert.equal((await payFor(direct)).mint, SOL_MINT);
  assert.equal((await payFor({ ...direct, quote: { ...direct.quote, mint: USDC_MINT, decimals: 6 } })).mint, USDC_MINT);
  // It ends in a token that others have for SOL, or in one that nobody has.
  const GOLD = token(mint, "GOLD", 8);
  const gold = onto(coin, GOLD);
  assert.deepEqual([(await payFor(gold)).mint, asked], [coin.quote.mint, [`/api/venues/${pairKey(GOLD, SOL)}`]]);
  venues[pairKey(SOL, GOLD)] = { venues: [venue("cpmm", SOL, 1n, GOLD, 1n)], against: null };
  assert.deepEqual(await payFor(gold), { mint: SOL_MINT, fee: null });
  // Whoever does not answer has not said no. The price is asked for in a moment in any case.
  globalThis.fetch = (async () => Response.json({ error: "Too much at once. Wait a minute." }, { status: 429 })) as typeof fetch;
  assert.deepEqual(await payFor(gold), { mint: SOL_MINT, fee: null });
  assert.equal((await payFor(onto(coin, USDC))).mint, SOL_MINT);
});

test("a swap changes over nowhere as long as pump.fun has the whole way", async () => {
  const { coin, token: one } = await coinOf("a curve in a coin that has a curve");
  assert.deepEqual(gatesFor(SOL, one, null, coin, true), []);
  const short = gatesFor(SOL, one, null, coin, false);
  assert.deepEqual(short.map(({ at, asks }) => [at.mint, asks]), coin.under!.map(({ mint }) => [mint, null]));
  assert.deepEqual(gatesFor(SOL, USDC, null, null), []);
});

test("two coins that are both far from SOL are swapped at once by a wallet that signs long transactions, any other is told how", async () => {
  const [one, other] = [await coinOf("three curves"), await coinOf("a curve in a coin that has a curve")];
  [answers[one.token.mint], answers[other.token.mint]] = [one.coin, other.coin];
  const [from, to] = [{ ...one.token, symbol: "OLD" }, other.token];
  assert.ok((await swap(from, to, 1_000_000_000_000n, true)).hop?.second.through);
  await assert.rejects(swap(from, to, 1_000_000_000_000n), (error) => error instanceof Said && error.message === "Swap OLD for SOL first.");
});

test("why there is no price: a coin on the way whose pool is just being opened, or an amount that is too much", async () => {
  const { coin, token: one } = await coinOf("three pools");
  called = { [coin.under![0].mint]: "MID" };
  const under = [{ ...coin.under![0], pool: null, at: "moving" as const }, coin.under![1]];
  answers[one.mint] = { ...coin, under };
  await assert.rejects(swap(SOL, one, 5_000_000n), (error) => error instanceof Said && error.message === "The curve of MID is sold out, and its pool opens in a moment.");
  answers[one.mint] = coin;
  await assert.rejects(swap(SOL, one, 1n), { message: "The amount is too small." });
});

test("a long swap is one question to a wallet that signs it, and any other wallet is told which one does", async () => {
  const { coin, token: one } = await coinOf("a curve in a coin that has a curve");
  answers[one.mint] = coin;
  const whole = await swap(SOL, one, 5_000_000n, true);
  const user = Keypair.generate();
  const run = async (versions: number[]) => {
    const sent: Buffer[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/send") sent.push(Buffer.from((JSON.parse(String(init!.body)) as { transaction: string }).transaction, "base64"));
      if (url === "/api/send") return Response.json({ signature: "handed in", by: "node" });
      if (url.startsWith("/api/tx/")) return Response.json({ status: "done", slot: 7, node: { leaders: 3, slot: 7, ms: 100, over: false } });
      if (url.includes("blockhash")) return Response.json({ blockhash: Keypair.generate().publicKey.toBase58(), open: true });
      return Response.json({ error: "Not here." }, { status: 404 });
    }) as typeof fetch;
    const load = <T,>(path: string) => import(`${new URL(`../src/lib/${path}.ts`, import.meta.url).href}?copy=swap-${versions}`) as Promise<T>;
    return withPhantom({ user, versions }, async (asked) => {
      const { chooseWallet, findWallets } = await load<typeof import("../src/lib/wallet.ts")>("wallet");
      findWallets();
      await chooseWallet("phantom");
      const { doSwap } = await load<typeof import("../src/lib/carry.ts")>("carry");
      const stages: Stage[] = [];
      await doSwap(user.publicKey.toBase58(), whole, (stage) => stages.push(stage));
      return { sent, asked, stages, last: stages.at(-1)! };
    });
  };
  const good = await run([0, 1]);
  assert.deepEqual([good.last.at, good.asked, good.sent.length, isLarge(good.sent[0])], ["done", [1], 1, true]);
  const { message, signatures } = open(good.sent[0]);
  assert.ok(message.staticAccountKeys[0].equals(user.publicKey) && signatures.length === 1 && signatures[0].some(Boolean));
  assert.ok(Buffer.from(message.serialize()).includes("blood"), "it says where it comes from, as every swap of the site does");
  const short = await run([0]);
  assert.deepEqual([short.last, short.asked, short.sent], [{ at: "failed", why: "Phantom cannot sign this one yet. Use the Blood Instant Wallet." }, [], []]);
});
