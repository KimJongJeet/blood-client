import assert from "node:assert/strict";
import { test } from "node:test";
import type { Market } from "../src/lib/market.ts";
import type { Pools } from "../src/lib/more-read.ts";
import { readCoins } from "../src/lib/ours-read.ts";
import { METEORA_DLMM_PROGRAM, ORCA_WHIRLPOOL_PROGRAM, RAYDIUM_CLMM_PROGRAM, RAYDIUM_CPMM_PROGRAM, TOKEN_PROGRAM } from "../src/lib/safety-read.ts";
import { SOL_MINT, USDC_MINT } from "../src/lib/token.ts";
import { depth, hasChart, mayHave, type Unread, untilNow, withUnread, worthOf } from "../src/lib/unread/merge.ts";
import { spotOf, stockOf } from "../src/lib/unread/pools.ts";

const TRUMP = "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN";
/** The first bytes of four pools of TRUMP, as our node gave them on December 31, 2026. In the last one the money stands first. */
const POOLS: [address: string, program: string, size: number, head: string][] = [
  ["3C5YE97HADPDxZehYq9Cis8AXr9aNyrUsczKzE1nDbW9", METEORA_DLMM_PROGRAM, 904, "IQsxYrVlsQ0QJx4AWAKIE0CcAAAwVwUAVlX//6qqAADoAwAAAAAAACBOAAAAAAAA3f7//wAAAADoczVrAAAAAAAAAAAAAAAA/goAAN/+//8KAAABECcAAFZbeLrsW9b/BmMzGOog5/Y5jS8ygOj3+MOATiiOeKeNxvp6877brTo9ZfNqq8l0MbG75MLS9uDkfKYCA0UvXWG1Gp0hHVYdRherODgpBNN1UezvGkpeaGygbfpf/BhzF/aAv1YgWYSsdHYzByzXnLXu3W8tOsXTDPFHxVg2V9Lc4QDoAAAAAAAzGckBAAAAAAAAAAAAAAAAAAAAAAA="],
  ["5WrgXzWiz93g4L5XBmr3ggMybW5gfL7drNAKoQMgpDHc", ORCA_WHIRLPOOL_PROGRAM, 653, "P5XRDOGAYwkT5EH4ORPKaLBjT7Al/eqohzfoQRDRJV41ezN33e4czf8QAAYEQAYUBRi8OhhMAAAAAAAAAAAAAACAT+V0LwiI3QAAAAAAAAAAs/T//50oEwAAAAAAP9IIAAAAAABWW3i67FvW/wZjMxjqIOf2OY0vMoDo9/jDgE4ojninjUXLPKtZmNoa0hUALu5qDagOKqV9TabZJzScUNDwgPuoJfbRKBtpHxcAAAAAAAAAAMb6evO+2606PWXzaqvJdDGxu+TC0vbg5HymAgNFL11hINMhcp3aBYjx9EruMkk8f8bsOq1izAWRSJiCp3VJq7M="],
  ["CRoTdDUM3NJGbuvB7Vr9rhmRxnSswMjnTLC1ANjhwsdq", RAYDIUM_CLMM_PROGRAM, 1544, "9+3j9dfD3kb/vwMkKhXOGC0+xLadlmOwEYhmCdTRCky/7YydGycrB2nwsFQPpVGboxO9AutV20DPVDKfLKg2qvJOtdwjCT8DE1ZbeLrsW9b/BmMzGOog5/Y5jS8ygOj3+MOATiiOeKeNxvp6877brTo9ZfNqq8l0MbG75MLS9uDkfKYCA0UvXWESp5RyOf67i/6F/QQboDJJ3Yb/kALDeTDBt53OhsiR13boVOk9GYTS/2nhkGPi+W+rjXUDBSXB4jUCIRZaKxrdd42Pdk2uE/5Kk+VXz22o9Y81cYyUWTt1a8zLA5x37I8GBgoAvlVbuzwAAAAAAAAAAAAAAFV58fxVPZ3dAAAAAAAAAAA="],
  ["GQsPr4RJk9AZkkfWHud7v4MtotcxhaYzZHdsPCg9vNvW", RAYDIUM_CLMM_PROGRAM, 1544, "9+3j9dfD3kb/wnOkEPOaHXiIxRyjpUZScnkl1SZi/L29VIDs7GyT1T+StivdrD7ipOI8T0xV0B0nFjqkriSC5rmhamLpjcjGJAabiFf+q4GE+2h/Y0YYwDXaxDncGus7VZig8AAAAAABVlt4uuxb1v8GYzMY6iDn9jmNLzKA6Pf4w4BOKI54p41h6fkncfsZqjSsQBLg0OykmyNAzlI4HT1ueCoU+cIzRCDvSZYnuaSRDWuop4/oP19hR7mg6zFx1Zw8oCmmyz7JlSGd/ulnm4QseixgX7unQ4r94Al4CxVL/uLiBGPY2qkJBjwAd3L3QwAAAAAAAAAAAAAAAKllXABSFW9HAAAAAAAAAAA="],
];
const bytesOf = (size: number, head: string) => {
  const bytes = new Uint8Array(size);
  bytes.set(Buffer.from(head, "base64"));
  return bytes;
};
/** A token account with so much in it. */
const vault = (amount: bigint) => {
  const data = new Uint8Array(165);
  new DataView(data.buffer).setBigUint64(64, amount, true);
  return { owner: TOKEN_PROGRAM, data };
};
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
const row = (changes: Record<number, unknown> = {}) => {
  const all = [TRUMP, "OFFICIAL TRUMP", "TRUMP", 0, 0.7575, 0.7575, 999_998_664.75, 640, 690_248, null, null, null, null, 0, "HKuJrP5tYQLbEUdjKwjgnHs2957QKjR2iWhJKTtMa1xs", USDC_MINT, null, null, null, 0, NOW - 60, NONE, NONE, NONE, NONE, [-0.29, 3, 4, 20, 36, 5, 0, 0], NOW, 487_925_105, 0, 1, null];
  return readCoins({ at: NOW, since: 1_798_453_281, sol: 60, rows: [all.map((one, i) => (i in changes ? changes[i] : one))] })!.coins[0].market;
};
const LITTLE: Pools = { liquidity: 1_280, people: {}, pools: [{ address: "HKuJrP5tYQLbEUdjKwjgnHs2957QKjR2iWhJKTtMa1xs", dex: "Raydium CPMM", against: "USDC", liquidity: 1_280, volume: 56.8, trades: 7, change: -0.29, made: null }] };
const says = (market: Market | null) => market && [market.price, market.cap, market.liquidity, market.pool, market.stats["24h"].change, market.elsewhere];

test("the deepest pool makes the price if next to nothing lies where the engine looks", () => {
  const { market, pools, main } = withUnread(row(), LITTLE, undefined, UNREAD);
  const all = 1_872_023 + 296_008 + 13_819 + (2_256_841 + 381_559 + 3_598_599) * 0.7727 + 1_280;
  assert.deepEqual([main, market?.name, market?.holders], [UNREAD.pools[0], "OFFICIAL TRUMP", 690_248]);
  // Nobody has traded in the small one for a day, so neither its candles nor its changes are those of the coin.
  assert.deepEqual([market?.price, market?.pool, market?.elsewhere, hasChart(market), market?.stats["24h"].change, market?.stats["24h"].bought], [0.7727, UNREAD.pools[0].address, "nothing", false, null, 0]);
  near(market?.cap ?? 0, 772_698_968, 1e-6);
  near(market?.liquidity ?? 0, all, 1e-9);
  assert.equal(pools?.liquidity, market?.liquidity);
  assert.deepEqual(pools?.pools.map(({ dex, volume }) => [dex, volume]), [["Meteora DLMM", null], ["Meteora DLMM", null], ["Orca", null], ["Raydium CPMM", 56.8]]);
});

test("a small pool whose price goes along with the deepest one has the chart of the coin, and its volume stays its own", () => {
  const lately = [0, 1, 0, 12, 0, 1, 0, 0];
  const { market, pools } = withUnread(row({ 24: lately }), LITTLE, undefined, UNREAD);
  assert.deepEqual([market?.elsewhere, hasChart(market), market?.price], ["along", true, 0.7727]);
  // The last price there was $0.7575, and a day before that $0.7597.
  near(market?.stats["24h"].change ?? 0, (0.7727 / (0.7575 / (1 - 0.0029)) - 1) * 100, 1e-9);
  assert.deepEqual([market?.stats["5m"].change, market?.stats["24h"].buys, market?.stats["24h"].bought, pools?.people], [null, 0, 0, {}]);
  // One that nobody evens out any more is not the coin's market, whichever way it is off.
  for (const [price, elsewhere] of [[0.7727 * 1.0299, "along"], [0.7727 * 1.0301, "nothing"], [0.7727 * 0.9701, "along"], [0.7727 * 0.9699, "nothing"], [null, "nothing"]] as const) {
    assert.equal(withUnread(row({ 4: price, 24: lately }), LITTLE, undefined, UNREAD).market?.elsewhere, elsewhere);
  }
});

test("once the engine reads such a pool itself it is not counted twice, and all of it steps back", () => {
  const own: Pools = { liquidity: 3.6e6, people: {}, pools: UNREAD.pools.map(({ address, dex, against }) => ({ address, dex, against, liquidity: 1.2e6, volume: 1e6, trades: 900, change: 1, made: null })) };
  const its = row({ 7: 1_872_023, 29: 0 });
  assert.deepEqual(withUnread(its, own, undefined, UNREAD), { market: its, pools: own, main: null });
  assert.equal(withUnread(row(), own, undefined, UNREAD).market?.elsewhere, undefined);
  const two = withUnread(its, { ...own, pools: own.pools.slice(0, 1), liquidity: 1.2e6 }, undefined, UNREAD);
  assert.deepEqual([two.market === its, two.pools?.pools.length], [true, 3]);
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
  const its = row({ 7: 1_650_000, 29: 0 });
  assert.ok(its.cap);
  const { market, pools, main } = withUnread(its, LITTLE, undefined, UNREAD);
  assert.deepEqual([market === its, main, pools?.pools.length], [true, null, 4]);
  // No other pools, or nobody has said yet.
  assert.deepEqual(withUnread(its, LITTLE, undefined, null), { market: its, pools: LITTLE, main: null });
  // Its price stands at once, and what lies in all its pools once all of them are known.
  assert.deepEqual(withUnread(its, LITTLE, undefined, undefined), { market: { ...its, liquidity: null }, pools: { ...LITTLE, liquidity: null }, main: null });
  assert.deepEqual(says(withUnread(row(), LITTLE, undefined, null).market), says(row()));
});

test("until somebody has said what the other pools hold, the price of an empty one is not shown", () => {
  const { market, pools } = withUnread(row(), LITTLE, undefined, undefined);
  assert.deepEqual([says(market), hasChart(market), pools?.liquidity, pools?.pools], [[null, null, null, row().pool, null, null], false, null, LITTLE.pools]);
  assert.deepEqual(withUnread(null, null, undefined, undefined), { market: null, pools: null, main: null });
});

test("a coin that the engine never saw a trade of has a price as well", () => {
  const token = { mint: USDC_MINT, symbol: "USDC", name: "USD Coin", decimals: 6, image: null, newer: false, price: null };
  const unread: Unread = { supply: 9e9, pools: [{ address: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE", dex: "Orca", against: "SOL", price: 0.9998, money: 5e6, coins: 7e6 }] };
  const { market } = withUnread(null, { pools: [], liquidity: null, people: {} }, token, unread);
  assert.deepEqual([market?.symbol, market?.price, market?.cap, market?.elsewhere], ["USDC", 0.9998, 9e9 * 0.9998, "nothing"]);
  assert.equal(withUnread(null, null, null, unread).market, null);
});

test("a pool is as deep as its smaller side, and a price with next to nothing behind it is worth nothing", () => {
  assert.deepEqual(UNREAD.pools.map(depth), [2_256_841 * 0.7727, 381_559 * 0.7724, 13_819]);
  assert.equal(worthOf(UNREAD.pools, 1e9), 772_700_000);
  const thin = (money: number) => [{ ...UNREAD.pools[0], price: 1, money, coins: 1e9 }];
  assert.deepEqual([worthOf(thin(100_000), 1e9), worthOf(thin(99_999), 1e9), worthOf(thin(1e6), null), worthOf([], 1e9)], [1e9, null, null, null]);
  assert.deepEqual(says(withUnread(row(), LITTLE, undefined, { supply: 1e9, pools: thin(500) }).market), says(row()));
});

test("only a coin that is older than the engine and large, or has next to nothing where the engine looks, is asked about", () => {
  const made = NOW - 3_600;
  assert.deepEqual([row(), row({ 7: 1_650_000, 29: 0 }), row({ 4: 0.0005, 7: 60_000, 29: 0 }), row({ 3: made })].map((market) => mayHave(market, LITTLE)), [true, true, false, false]);
  assert.deepEqual([mayHave(null, null), mayHave(null, LITTLE), mayHave(null, { ...LITTLE, pools: [] })], [undefined, undefined, true]);
});
