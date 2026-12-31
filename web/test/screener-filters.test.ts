import assert from "node:assert/strict";
import { test } from "node:test";
import type { Line } from "../src/components/screener/lines.ts";
import type { Range, View } from "../src/components/screener/view.ts";
import { site } from "./site.ts";

const { load } = site({});
const { pick } = await load<typeof import("../src/components/screener/lines.ts")>("components/screener/lines.ts");
const { howMany, isFiltered, NONE, RANGES, read, SWITCHES, TIMED, write } = await load<typeof import("../src/components/screener/view.ts")>("components/screener/view.ts");
const { inWords, TOLD, toNumber, toText } = await load<typeof import("../src/components/screener/bounds.ts")>("components/screener/bounds.ts");

const NOW = 1_800_000_000_000;
const all: View = { ...NONE, tab: "active", frame: "1h", sort: "cap", up: true };
const blank = { name: "Coin", symbol: "COIN", against: null, site: null, x: null, telegram: null, mayhem: false, copies: false, made: NOW - 600_000, named: 1, beats: "", price: 1, part: false, buys: 10, sells: 5, volume: 1_000, net: 0, traders: 8, "5m": null, "1h": 20, "6h": null, "24h": null, liquidity: 5_000, cap: 10_000, holders: 40, top: 20, dev: 3, snipers: 2, insiders: null, fees: null, mintable: null, freezable: null, decimals: 6, newer: null, launchpad: "pump.fun", curve: 30, bonded: null, coins: 4, bonds: 1 } satisfies Omit<Line, "mint">;
const line = (mint: string, more: Partial<Line> = {}): Line => ({ ...blank, mint, symbol: mint, ...more });
const left = (lines: Line[], view: Partial<View>) => pick(lines, { ...all, ...view }, NOW).map(({ mint }) => mint).sort();

test("each range lets through what lies inside it, and nothing that is not known", () => {
  const figures: Record<Range, Partial<Line>> = { age: { made: NOW - 90 * 60_000 }, cap: { cap: 90 }, liquidity: { liquidity: 90 }, curve: { curve: 90 }, holders: { holders: 90 }, top: { top: 90 }, snipers: { snipers: 90 }, dev: { dev: 90 }, change: { "1h": 90 }, volume: { volume: 90 }, txs: { buys: 60, sells: 30 }, buys: { buys: 90 }, sells: { sells: 90 }, traders: { traders: 90 }, coins: { coins: 90 }, bonds: { bonds: 90 } };
  const unknown: Record<Range, Partial<Line>> = { age: { made: null }, cap: { cap: null }, liquidity: { liquidity: null }, curve: { curve: null }, holders: { holders: null }, top: { top: null }, snipers: { snipers: null }, dev: { dev: null, top: null }, change: { "1h": null }, volume: { volume: null }, txs: { buys: null }, buys: { buys: null }, sells: { sells: null }, traders: { traders: null }, coins: { coins: null }, bonds: { bonds: null } };
  for (const range of RANGES) {
    const lines = [line("in", figures[range]), line("dark", unknown[range])];
    assert.deepEqual([left(lines, { bounds: { [range]: [89, 91] } }), left(lines, { bounds: { [range]: [91, null] } }), left(lines, { bounds: { [range]: [null, 89] } }), left(lines, {}).length], [["in"], [], [], 2], range);
  }
});

test("a coin that left its curve is at the end of it, and a creator who is not among the holders holds nothing", () => {
  assert.deepEqual(left([line("bonded", { curve: null, bonded: NOW }), line("early")], { bounds: { curve: [95, null] } }), ["bonded"]);
  assert.deepEqual(left([line("sold", { dev: null }), line("holds", { dev: 9 })], { bounds: { dev: [null, 5] } }), ["sold"]);
});

test("the price is that of the chosen time, and it can fall", () => {
  const lines = [line("up", { "5m": -4, "1h": 80 }), line("down", { "5m": 6, "1h": -50 })];
  assert.deepEqual([left(lines, { bounds: { change: [null, -20] } }), left(lines, { frame: "5m", bounds: { change: [null, -2] } })], [["down"], ["up"]]);
});

test("pairs, words, links and what is hidden", () => {
  const lines = [line("a", { name: "Big Cat", x: "https://x.com/a" }), line("b", { name: "Dog", against: "USDC", site: "https://b.io", telegram: "https://t.me/b" }), line("c", { name: "Test cat", against: "ZEC", mayhem: true })];
  assert.deepEqual([left(lines, { pairs: ["SOL"] }), left(lines, { pairs: ["USDC", "Other"] })], [["a"], ["b", "c"]]);
  assert.deepEqual([left(lines, { has: "cat" }), left(lines, { has: "CAT, dog" }), left(lines, { has: "cat", lacks: "test," }), left(lines, { lacks: " , " })], [["a", "c"], ["a", "b", "c"], ["a"], ["a", "b", "c"]]);
  assert.deepEqual([left(lines, { links: true }), left(lines, { x: true }), left(lines, { site: true, telegram: true }), left(lines, { x: true, site: true }), left(lines, { calm: true })], [["a", "b"], ["a"], ["b"], [], ["a", "b"]]);
  assert.deepEqual(left([line("one", { symbol: "$PEPE", cap: 5 }), line("two", { symbol: "pepe", cap: 9 })], { unique: true }), ["two"]);
});

test("a figure is read as people write it", () => {
  const read = (range: Range, ...texts: string[]) => texts.map((text) => toNumber(text, range));
  assert.deepEqual(read("cap", "10k", "$1.5M", "250", "2B", "10,000", "1,5k", "1,250,000", " 7 K ", ""), [10_000, 1_500_000, 250, 2e9, 10_000, 1_500, 1_250_000, 7_000, null]);
  assert.deepEqual(read("age", "30s", "5m", "2h", "1d", "45", "1.5h", "5x"), [0.5, 5, 120, 1440, 45, 90, null]);
  assert.deepEqual([read("change", "-20", "-20%", "150%"), read("top", "25%", "-3"), read("cap", "-5", "ten", "1.2.3")], [[-20, -20, 150], [25, null], [null, null, null]]);
  assert.deepEqual([[0.5, 5, 90, 120, 1440, 2160].map((n) => toText(n, "age")), toText(1_500_000, "cap"), toText(-20, "change"), toText(null, "cap")], [["30s", "5m", "90m", "2h", "1d", "36h"], "1.5M", "-20", ""]);
});

test("what is set is told in words", () => {
  const view: View = { ...all, bounds: { cap: [10_000, 1_000_000], dev: [null, 5], volume: [5_000, null], change: [-20, null], age: [null, 90], bonds: [1, null] } };
  assert.deepEqual((["cap", "dev", "volume", "change", "age", "bonds"] as const).map((range) => inWords(range, view)), ["Market cap $10K to $1M", "Creator holds at most 5%", "Volume 1h at least $5K", "Price 1h at least -20%", "Age at most 90m", "Creator bonded at least 1"]);
  assert.deepEqual([RANGES.filter((range) => !TOLD[range]), TIMED.every((range) => RANGES.includes(range))], [[], true]);
});

test("everything stands in the address, and an old address still works", () => {
  const view: View = { ...all, sort: null, up: false, pads: ["Meteora DBC"], pairs: ["USDC", "Other"], has: "cat, dog", lacks: "test", bounds: { change: [-20, 300], cap: [null, 5e5], bonds: [1, null] }, x: true, calm: true };
  assert.deepEqual(read(new URLSearchParams(write(view))), view);
  assert.equal(write({ ...NONE, tab: "new", frame: "1h", sort: null, up: false }), "");
  assert.deepEqual([howMany(view), howMany(all), isFiltered(all), SWITCHES.length], [9, 0, false, 6]);
  const old = read(new URLSearchParams("from=pump.fun&cap=10000..&age=..30&clean=1&unique=1&cap2=1"));
  assert.deepEqual([old.pads, old.bounds, old.unique], [["pump.fun"], { cap: [10_000, null], age: [null, 30], dev: [null, 5] }, true]);
  assert.deepEqual(read(new URLSearchParams("cap=-5..&dev=1..&clean=1&pair=x")).bounds, { dev: [1, null] });
});
