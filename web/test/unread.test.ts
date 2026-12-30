import assert from "node:assert/strict";
import { test } from "node:test";
import { untilNow } from "../src/lib/candles.ts";
import type { Market } from "../src/lib/market.ts";
import { merge } from "../src/lib/market-read.ts";
import { readCoins, readOurPools } from "../src/lib/ours-read.ts";
import { RAYDIUM_CPMM_PROGRAM } from "../src/lib/safety-read.ts";
import { SOL_MINT, USDC_MINT } from "../src/lib/token.ts";
import { depth, hasChart, mayHave, type Unread, withUnread, worthOf } from "../src/lib/unread/merge.ts";
import { spotOf, stockOf } from "../src/lib/unread/pools.ts";
import { bytesOf, POOLS, TRUMP, vault } from "./trump.ts";

const near = (a: number | undefined, b: number, part = 1e-4) => assert.ok(a !== undefined && Math.abs(a / b - 1) < part, `${a} is not ${b}`);

test("the pools with their money in steps along the price say where their two coins lie", () => {
  const spots = POOLS.map(([address, program, size, head]) => {
    const bytes = bytesOf(size, head);
    assert.equal(spotOf(TRUMP, address, program, bytes.subarray(1)), null);
    assert.equal(spotOf(TRUMP, address, RAYDIUM_CPMM_PROGRAM, bytes), null);
    // Neither is a coin that is not in the pool, nor one that only another coin is paid for.
    assert.equal(spotOf(POOLS[0][0], address, program, bytes), null);
    assert.equal(spotOf(USDC_MINT, address, program, bytes), null);
    return spotOf(TRUMP, address, program, bytes);
  });
  assert.deepEqual(spots.map((spot) => [spot?.money, spot?.first, ...(spot?.accounts.slice(1) ?? [])]), [
    [USDC_MINT, true, "DBxLBME3MbN1oEQhah8adNxYFwuLwhkr7BM3SEJ4uoTC", "HbFACE7GxA7XP9PrwYBiR7ZvBbQh7fmUFcRJWrPDt51M"],
    [USDC_MINT, true, "5hSskQ2oidp518ok5ycpYZvmpsX23Qoa6bw8HFKcP1ro", "3D8mjpfA89AQvBfj56hhDsVMoLHYLahCEWyxdX9C9zdQ"],
    [USDC_MINT, true, "2FpYjFwLvkxQjvHCLhy6pDeESNvNzjchFz8SFt5pRUmc", "91AarR58PaEwfuZuYcWn4jvcFiqWL7Q2e4tZ3zzaiTkY"],
    [SOL_MINT, false, "3DZg4BbkBj8GKEXXXRtu6wUunpCAth6n8gZur9Dronvt", "7bDUUvfSXFQAomGc4W9pUQt1UVrF485TVUP9iSM4d4u1"],
  ]);
});

test("each of the programs says what the coin costs, whichever of the two coins stands first", () => {
  const stocks = POOLS.map(([address, program, size, head]) => {
    const data = bytesOf(size, head);
    const spot = spotOf(TRUMP, address, program, data)!;
    return stockOf(spot, [{ owner: program, data }, vault(2_000_000_000_000n), vault(spot.money === SOL_MINT ? 25_000_000_000n : 1_500_000_000_000n)], 6, 60.2);
  });
  assert.deepEqual(stocks.map((one) => [one?.dex, one?.against, one?.coins]), [["Meteora DLMM", "USDC", 2e6], ["Orca", "USDC", 2e6], ["Raydium CLMM", "USDC", 2e6], ["Raydium CLMM", "SOL", 2e6]]);
  // Read within a minute of each other, and the last one three hours later.
  for (const [i, price] of [0.74912, 0.74884, 0.7494, 0.77316].entries()) near(stocks[i]?.price, price);
  for (const [i, money] of [1.5e6, 1.5e6, 1.5e6, 25 * 60.2].entries()) near(stocks[i]?.money, money, 1e-9);

  const [address, program, size, head] = POOLS[0];
  const data = bytesOf(size, head);
  const spot = spotOf(TRUMP, address, program, data)!;
  assert.equal(stockOf(spot, [{ owner: program, data }, vault(1n), { owner: program, data: new Uint8Array(165) }], 6, 60), null);
  assert.equal(stockOf(spot, [{ owner: program, data: data.subarray(1) }, vault(1n), vault(1n)], 6, 60), null);
});

/** What the pools of TRUMP held on December 31, 2026. The one before the last asks a dollar for each and has little money. */
const UNREAD: Unread = { supply: 999_998_664.75, pools: [
  { address: "3C5YE97HADPDxZehYq9Cis8AXr9aNyrUsczKzE1nDbW9", dex: "Meteora DLMM", against: "USDC", price: 0.7727, money: 1_872_023, coins: 2_256_841 },
  { address: "5WrgXzWiz93g4L5XBmr3ggMybW5gfL7drNAKoQMgpDHc", dex: "Orca", against: "USDC", price: 0.7724, money: 296_008, coins: 381_559 },
  { address: "9d9mb8kooFfaD3SctgZtkxQypkshx6ezhbKio89ixyy2", dex: "Meteora DLMM", against: "USDC", price: 1, money: 13_819, coins: 3_598_599 },
] };
/** The engine's own row for it: its price stands in a pool with $640 on one side, so it says nothing about what all of it is worth. */
const NOW = 1_798_668_000;
const NONE = [0, 0, 0, 0, 0, 0, 0, 0];
const coin = (changes: Record<number, unknown> = {}, unread?: Unread | null) => {
  const all = [TRUMP, "OFFICIAL TRUMP", "TRUMP", 0, 0.7575, 0.7575, 999_998_664.75, 640, 690_248, null, null, null, null, 0, "HKuJrP5tYQLbEUdjKwjgnHs2957QKjR2iWhJKTtMa1xs", USDC_MINT, null, null, null, 0, NOW - 60, NONE, NONE, NONE, NONE, [-0.29, 3, 4, 20, 36, 5, 0, 0], NOW, 487_925_105, 0, 1, null];
  return readCoins({ at: NOW, since: 1_798_453_281, sol: 60, rows: [all.map((one, i) => (i in changes ? changes[i] : one))], unread: { [TRUMP]: unread } })!.coins[0];
};
const row = (changes?: Record<number, unknown>, unread?: Unread | null) => coin(changes, unread).market;
/** The engine's page with its pools. */
const LITTLE = ["HKuJrP5tYQLbEUdjKwjgnHs2957QKjR2iWhJKTtMa1xs", "Raydium CPMM", "USDC", 1_280, 56.8, 7, -0.29, 0];
const pools = (rows: unknown[], unread?: Unread | null) => readOurPools({ pools: rows, unread });
const says = (market: Market | null) => market && [market.price, market.cap, market.liquidity, market.pool, market.stats["24h"].change, market.elsewhere];

test("the deepest pool makes the price if next to nothing lies where the engine looks", () => {
  const [{ market, latest }, its] = [coin({}, UNREAD), pools([LITTLE], UNREAD)];
  const all = 1_872_023 + 296_008 + 13_819 + (2_256_841 + 381_559 + 3_598_599) * 0.7727 + 1_280;
  assert.deepEqual([market.name, market.holders, latest], ["OFFICIAL TRUMP", 690_248, null]);
  // Nobody has traded in the small one for a day, so neither its candles nor its changes are those of the coin.
  assert.deepEqual([market.price, market.pool, market.elsewhere, hasChart(market), market.stats["24h"].change, market.stats["24h"].bought], [0.7727, UNREAD.pools[0].address, "nothing", false, null, 0]);
  near(market.cap ?? 0, 772_698_968, 1e-6);
  near(market.liquidity ?? 0, all, 1e-9);
  near(its?.liquidity ?? 0, all, 1e-9);
  assert.deepEqual(its?.pools.map(({ dex, volume }) => [dex, volume]), [["Meteora DLMM", null], ["Meteora DLMM", null], ["Orca", null], ["Raydium CPMM", 56.8]]);
});

test("a small pool whose price goes along with the deepest one has the chart of the coin, and its volume stays its own", () => {
  const lately = [0, 1, 0, 12, 0, 1, 0, 0];
  const market = row({ 24: lately }, UNREAD);
  assert.deepEqual([market.elsewhere, hasChart(market), market.price], ["along", true, 0.7727]);
  // The last price there was $0.7575, and a day before that $0.7597.
  near(market.stats["24h"].change ?? 0, (0.7727 / (0.7575 / (1 - 0.0029)) - 1) * 100, 1e-9);
  assert.deepEqual([market.stats["5m"].change, market.stats["24h"].buys, market.stats["24h"].bought], [null, 0, 0]);
  // One that nobody evens out any more is not the coin's market, whichever way it is off.
  for (const [price, elsewhere] of [[0.7727 * 1.0299, "along"], [0.7727 * 1.0301, "nothing"], [0.7727 * 0.9701, "along"], [0.7727 * 0.9699, "nothing"], [null, "nothing"]] as const) {
    assert.equal(row({ 4: price, 24: lately }, UNREAD).elsewhere, elsewhere);
  }
});

test("once the engine reads such a pool itself it is not counted twice, and all of it steps back", () => {
  const own = UNREAD.pools.map(({ address, dex, against }) => [address, dex, against, 1.2e6, 1e6, 900, 1, 0]);
  assert.deepEqual(pools(own, UNREAD), pools(own));
  const its = coin({ 7: 1_872_023, 29: 0 });
  assert.ok(its.market.cap && its.latest);
  assert.deepEqual(coin({ 7: 1_872_023, 29: 0 }, UNREAD), its);
  assert.equal(pools(own.slice(0, 1), UNREAD)?.pools.length, 3);
});

test("the candles end at what the coin costs now", () => {
  const cut = { mint: TRUMP, step: "1m", what: "price", unit: "usd" } as const;
  const candle = { time: 600, open: 1, high: 3, low: 1, close: 2, volume: 7 };
  const now = { price: 2.5, supply: 10, sol: 50 };
  // In the minute of the last one, and three minutes later.
  assert.deepEqual(untilNow([candle], cut, now, 659_000), [{ ...candle, close: 2.5 }]);
  assert.deepEqual(untilNow([candle], cut, now, 780_000), [candle, { time: 780, open: 2, high: 2.5, low: 2, close: 2.5, volume: 0 }]);
  assert.deepEqual(untilNow([candle], cut, { ...now, price: 0.5 }, 700_000)[1], { time: 660, open: 2, high: 2, low: 0.5, close: 0.5, volume: 0 });
  assert.equal(untilNow([candle], { ...cut, what: "cap" }, now, 600_000)[0].close, 25);
  // It costs what it did, or as good as that: no trade, no candle.
  const all = [candle];
  for (const price of [2, 2.0019]) assert.equal(untilNow(all, cut, { ...now, price }, 780_000), all);
  assert.deepEqual([untilNow(all, cut, { ...now, price: 2 }, 659_000) === all, untilNow(all, cut, { ...now, price: 2.0019 }, 659_000)[0].close], [true, 2.0019]);
  assert.equal(untilNow([candle], { ...cut, what: "cap", unit: "sol" }, now, 600_000)[0].close, 0.5);
  // Nobody says what it costs, or what a SOL does.
  assert.deepEqual([untilNow([candle], cut, null, 780_000), untilNow([candle], { ...cut, unit: "sol" }, { ...now, sol: null }, 780_000), untilNow([], cut, now)], [[candle], [candle], []]);
});

test("the engine's own numbers stand wherever there is enough behind its price, and the other pools only join its own", () => {
  const its = { 7: 1_650_000, 29: 0 };
  assert.deepEqual(says(row(its, UNREAD)), says(row(its)));
  assert.deepEqual([row(its).liquidity, pools([LITTLE], UNREAD)?.pools.length, pools([LITTLE])?.pools.length], [3_300_000, 4, 1]);
  // Nobody can tell what else there is.
  assert.deepEqual([says(row(its, null)), pools([LITTLE], null)?.liquidity], [says(row(its)), null]);
});

test("as long as nobody can tell what the other pools hold, the price of an empty one is not shown, and no price is taken back", () => {
  const unknown = row({}, null);
  assert.deepEqual([says(unknown), hasChart(unknown)], [[null, null, null, row().pool, null, null], false]);
  assert.deepEqual([pools([LITTLE], null)?.liquidity, pools([LITTLE], null)?.pools.length], [null, 1]);
  const known = row({}, UNREAD);
  assert.equal(merge(known, unknown), known);
  // The first answer that somebody gives stands at once, and so does the engine's own if there are no such pools.
  for (const next of [known, row()]) for (const had of [unknown, known, undefined]) assert.deepEqual(says(merge(had, next)), says(next));
});

test("a coin that the engine never saw a trade of has a price as well", () => {
  const unread: Unread = { supply: 9e9, pools: [{ address: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE", dex: "Orca", against: "SOL", price: 0.9998, money: 5e6, coins: 7e6 }] };
  const { market } = readCoins({ at: NOW, since: 1_798_453_281, sol: 60, rows: [[USDC_MINT, "USD Coin", "USDC", 0, null, null, 9e9]], unread: { [USDC_MINT]: unread } })!.coins[0];
  assert.deepEqual([market.symbol, market.price, market.cap, market.launchpad, market.elsewhere], ["USDC", 0.9998, 9e9 * 0.9998, null, "nothing"]);
  assert.deepEqual(pools([], unread)?.pools.map(({ dex, liquidity }) => [dex, liquidity]), [["Orca", 5e6 + 7e6 * 0.9998]]);
});

test("a pool is as deep as its smaller side, and a price with next to nothing behind it is worth nothing", () => {
  assert.deepEqual(UNREAD.pools.map(depth), [2_256_841 * 0.7727, 381_559 * 0.7724, 13_819]);
  assert.equal(worthOf(UNREAD.pools, 1e9), 772_700_000);
  const thin = (money: number) => [{ ...UNREAD.pools[0], price: 1, money, coins: 1e9 }];
  assert.deepEqual([worthOf(thin(100_000), 1e9), worthOf(thin(99_999), 1e9), worthOf(thin(1e6), null), worthOf([], 1e9)], [1e9, null, null, null]);
  assert.deepEqual(says(row({}, { supply: 1e9, pools: thin(500) })), says(row()));
});

test("only a coin that is older than the engine and large, or has next to nothing where the engine looks, is asked about", () => {
  const made = NOW - 3_600;
  assert.deepEqual([row(), row({ 7: 1_650_000, 29: 0 }), row({ 4: 0.0005, 7: 60_000, 29: 0 }), row({ 3: made })].map(mayHave), [true, true, false, false]);
});
