import assert from "node:assert/strict";
import { test } from "node:test";
import { cardOf, gaps, type PadCoin, ROWS, shown } from "../src/lib/launchpad-read.ts";

const coin = (mint: string, more: Partial<PadCoin> = {}): PadCoin => ({ mint, pair: "p", fees: "creator", name: `Coin ${mint}`, symbol: mint.toUpperCase(), cap: 1, change: 0, volume: 0, curve: 0, bonded: false, made: 0, ...more });
const none = { change: null, buys: 0, sells: 0, bought: 0, sold: 0, traders: 0 };
type Row = Parameters<typeof cardOf>[0];
const row = (market: object, full = ["24h"]) => ({ market: { mint: "m", name: "Coin", symbol: "C", cap: 5000, made: 7, curve: 40, pool: null, stats: { "24h": { ...none, change: 12, bought: 30, sold: 20 } }, ...market }, full }) as unknown as Row;
const from = { pair: "p", fees: "burn" } as const;
const names = (cards: PadCoin[]) => cards.map(({ mint }) => mint).join(" ");

test("a card says what the engine said, and nothing it does not know yet", () => {
  assert.deepEqual(cardOf(row({}), from), { mint: "m", pair: "p", fees: "burn", name: "Coin", symbol: "C", cap: 5000, change: 12, volume: 50, curve: 40, bonded: false, made: 7 });
  // A day that is not over is no day: the change would be one of a few minutes.
  assert.equal(cardOf(row({}, ["1h"]), from).change, null);
  assert.equal(cardOf(row({ curve: null }), from).curve, 0);
});

test("a coin with a pool of its own is a full vessel, whatever its curve says", () => {
  for (const market of [{ bonded: true }, { pool: "p", curve: null }]) {
    const { curve, bonded } = cardOf(row(market), from);
    assert.deepEqual([curve, bonded], [100, true]);
  }
});

test("ours comes first in every order, the others as they were asked for", () => {
  const page = { ours: coin("ours"), coins: [coin("a", { made: 1, cap: 30, volume: 2 }), coin("b", { made: 3, cap: null, volume: 3 }), coin("c", { made: 2, cap: 20, volume: 1 })] };
  assert.equal(names(shown(page, "new")), "ours b c a");
  assert.equal(names(shown(page, "cap")), "ours a c b");
  assert.equal(names(shown(page, "volume")), "ours b a c");
  assert.equal(names(page.coins), "a b c");
});

test("the search knows names, tickers with and without their dollar, and whole addresses", () => {
  const page = { ours: coin("ours"), coins: [coin("a", { name: "Red Moon" }), coin("b", { symbol: "MOON" }), coin("c")] };
  assert.equal(names(shown(page, "new", " moon ")), "a b");
  assert.equal(names(shown(page, "new", "$moon")), "a b");
  assert.equal(names(shown({ ours: null, coins: [coin("abc", { name: "x", symbol: "y" })] }, "new", "ab")), "");
  assert.equal(names(shown({ ours: null, coins: [coin("abc", { name: "x", symbol: "y" })] }, "new", "ABC")), "abc");
});

test("empty vessels fill the last row until the coins fill the page by themselves", () => {
  assert.deepEqual(gaps(0), [...ROWS]);
  assert.deepEqual(gaps(1), [1, 2, 4]);
  assert.deepEqual(gaps(5), [1, 1, 0]);
  assert.deepEqual(gaps(11), [0, 0, 0]);
});
