import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { WSOL } from "../src/lib/amm.ts";
import type { Get } from "../src/lib/book.ts";
import { bornWith, pairsIn, rateOf } from "../src/lib/pad/pair-read.ts";
import { QUOTES } from "../src/lib/pad/pump.ts";
import { CURVE, type PairTerms, partOf, reachOf, sidesOf } from "../src/lib/pad/terms.ts";
import { SETTINGS } from "../src/lib/pump-trade.ts";
import { buyThrough, feeOver, wayTo } from "../src/lib/pump-way.ts";
import { mute, type Page, site } from "./site.ts";

// What a new coin can be paired with, and what the form shows of a pair, out of accounts as they were on 30 December 2026.

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
});

type Accounts = Record<string, [owner: string, length: number, data: string]>;
const read = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")) as { accounts: Accounts; coins: { mint: string; what: string }[] };
const { accounts: ways, coins } = read("pump-way");
const accounts: Accounts = { ...read("pump").accounts, ...ways };
const bytesOf = (key: string) => Buffer.concat([Buffer.from(accounts[key][2], "base64")], accounts[key][1]);
const chain: Get = async (keys) => keys.map(String).map((key) => (accounts[key] ? { owner: accounts[key][0], data: bytesOf(key) } : null));
const [settings, quotes] = (await chain([SETTINGS.curve, QUOTES]))!;

const SOL = WSOL.toBase58();
const [BLOOD, USDC, ZEC] = ["SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS"];

test("the pairs that pump.fun has set itself: SOL, USDC and the tokens of its list", () => {
  const pairs = pairsIn(settings!, quotes!);
  assert.deepEqual([...pairs.keys()].slice(0, 2), [SOL, USDC]);
  assert.deepEqual(pairs.get(SOL), { start: 30_000_000_000n, listed: false });
  assert.deepEqual(pairs.get(USDC), { start: 4_292_000_000n, listed: false });
  assert.equal(pairs.size, 210);
  assert.equal(pairs.get(ZEC)?.listed, true);
  assert.equal(rateOf(settings!), 100);
});

test("what a small first buy brings is what the programs give for it, whatever the coin stands on", async () => {
  for (const { mint, what } of coins) {
    const { coin } = await bornWith(new PublicKey(mint), chain);
    const way = wayTo(coin, SOL)!;
    // No curve on the way may be sold out by it: then the pool behind it goes on, and that is another line.
    if (way.slice(1).some(({ curve }) => curve && BigInt(curve.left) < 10_000_000_000_000n)) continue;
    const reach = reachOf(way.map(sidesOf), feeOver(way), 1e9);
    for (const lamports of [1_000_000n, 20_000_000n, 300_000_000n]) {
      const exact = Number(buyThrough(way, lamports)!.out) / Number(CURVE.all);
      assert.ok(Math.abs(partOf(reach, Number(lamports) / 1e9) / exact - 1) < 0.005, `${what}, ${lamports}: ${partOf(reach, Number(lamports) / 1e9)} for ${exact}`);
    }
  }
});

test("a first buy brings no more than the curve sells, and nothing brings nothing", () => {
  const reach = { most: 1.073, half: 30.38 };
  assert.equal(partOf(reach, 0), 0);
  assert.equal(partOf(reach, -1), 0);
  assert.equal(partOf(reach, 1e9), 0.7931);
  assert.ok(partOf(reach, 2) > partOf(reach, 1));
});

// ---------------------------------------------------------------------------
// The routes
// ---------------------------------------------------------------------------

const lines = (body: string) => body.split("\n").filter(Boolean);
const state: Page = (body) => ({
  slot: 487_700_000,
  exactSlot: 487_700_000,
  accounts: lines(body).map((key) => ({
    account: accounts[key] ? { dataBase64: bytesOf(key).toString("base64"), executable: false, lamports: 1, owner: accounts[key][0], space: accounts[key][1] } : null,
    changedSlot: 487_700_000, exact: true, known: true, partial: false, slot: 487_700_000, stale: false, sure: true,
  })),
});
const engine: Page = (body) => ({ slot: 487_700_300, ready: false, accounts: lines(body).map(() => ({ account: null, known: false, sure: false, slot: 0, stale: true })) });
/** The engine knows what a SOL costs, and no token that it was asked for. */
const rows: Page = () => ({ at: 1_798_600_000, since: 1_798_400_000, sol: 60, rows: [] });
const nobody: Page = () => new Response(JSON.stringify({ found: false }), { status: 404 });
const pages = { "/state/accounts": state, "/market/rpc/accounts": engine, "/market/of/*": rows, "/market/new": rows, "/market/rpc/asset/*": nobody, "/market/about/*": nobody };

test("one pair: its name, its fee, and what a coin with it is worth in dollars", async () => {
  const home = site(pages);
  const { status, body } = await home.get("launchpad/pairs/[mint]", { mint: SOL });
  assert.equal(status, 200);
  const pair = body.pair as PairTerms;
  assert.deepEqual([pair.mint, pair.symbol, pair.fee], [SOL, "SOL", 0.003]);
  // 30 SOL for 1,073 million coins, and 14.7 times as much when the curve is sold out.
  assert.ok(Math.abs(pair.start! - (30 / 1.073) * 60) < 0.01 && Math.abs(pair.bond! / pair.start! - (1073 / 279.9) ** 2) < 1e-6);
  assert.ok(Math.abs(partOf(pair, 1) - 0.0342) < 0.0001);
});

test("a coin of pump.fun gets its worth from all that it stands on", async () => {
  const home = site(pages);
  for (const { mint, what } of coins) {
    const { status, body } = await home.get("launchpad/pairs/[mint]", { mint });
    assert.equal(status, 200, what);
    const { pair, born } = body as unknown as { pair: PairTerms; born: { named: number; fee: number } };
    assert.deepEqual([pair.mint, pair.fee, born.fee], [mint, 0.01, 100]);
    assert.ok(pair.start! > 0 && pair.bond! > pair.start! && born.named > 0, what);
  }
});

test("what cannot be a pair is refused in one sentence, and silence is no refusal", async () => {
  const home = site(pages);
  const said = async (mint: string, from = home) => {
    const { status, body } = await from.get("launchpad/pairs/[mint]", { mint });
    return [status, body.error];
  };
  assert.deepEqual(await said("nothing"), [400, "This is no address."]);
  assert.deepEqual(await said("PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE"), [404, "pump.fun does not take this token as a pair."]);
  assert.deepEqual(await said(SOL, site({ ...pages, "/state/accounts": () => new Response("", { status: 503 }) })), [502, "There is no answer right now. Try again."]);
});

test("the list has our own coin first, then SOL and USDC, and then what pump.fun has listed", async () => {
  const { status, body } = await site(pages).get("launchpad/pairs", {});
  assert.equal(status, 200);
  const pairs = body.pairs as PairTerms[];
  assert.deepEqual(pairs.slice(0, 3).map(({ mint }) => mint), [BLOOD, SOL, USDC]);
  assert.deepEqual(pairs.slice(0, 3).map(({ fee }) => fee), [0.01, 0.003, 0.003]);
  assert.equal(new Set(pairs.map(({ mint }) => mint)).size, pairs.length);
});

test("the last list stands while nobody can answer", async () => {
  let up = true;
  const home = site({ ...pages, "/state/accounts": (body) => (up ? state(body) : mute(body)) });
  assert.equal((await home.get("launchpad/pairs", {})).status, 200);
  up = false;
  assert.equal((await home.get("launchpad/pairs", {})).status, 200);
});
