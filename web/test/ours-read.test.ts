import assert from "node:assert/strict";
import { test } from "node:test";
import { traded } from "../src/lib/market-read.ts";
import { both, priced, readAboutCoin, readCoins, readOurCandles, readOurHolders, readOurPools, readOurTraders, readOurTrades, stillOnCurve } from "../src/lib/ours-read.ts";
import type { Market } from "../src/lib/market.ts";

const MINT = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const POOL = "7xH9W2u7EJdvoDxmheTrCL46TMByQAVMNXrAEUy77Bbi";
const MAKER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const FAN = "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8";
const SIG = "2".repeat(88);

const stat = [12.5, 4, 2, 320, 110, 5, 8.2, 4.1];
const emptyStat = [0, 0, 0, 0, 0, 0, 0, 0];

test("reads coins from our node's row layout", () => {
  const page = readCoins({
    at: 1_800_004_000,
    since: 1_800_000_000,
    sol: 60.5,
    rows: [
      [MINT, "Blood", "BLOOD", 1_800_000_500, 0.0005, 0.000008, 1_000_000_000, 12_000, 42, 18.5, 4.2, 9.1, 100, 1_800_001_000, POOL, null, MAKER, 2, 1, 1, 1_800_003_990, stat, stat, stat, emptyStat, emptyStat],
      // Adopted (older) coin: made = 0 -> whole = false, only frames shorter than uptime (4000s -> 5m, 1h) are full.
      [POOL, "Old", "OLD", 0, 0.002, 0.000033, 1_000_000_000, 50_000, null, null, null, null, 100, 0, null, null, MAKER, 1, 0, 0, 1_800_003_900, emptyStat, stat, stat, stat, stat],
    ],
  });
  assert.ok(page);
  assert.equal(page.sol, 60.5);
  assert.equal(page.coins.length, 2);
  const [fresh, adopted] = page.coins;
  assert.equal(fresh.whole, true);
  assert.deepEqual(fresh.full, ["5m", "1h", "6h", "24h"]);
  assert.equal(fresh.market.mint, MINT);
  assert.equal(fresh.market.cap, 500_000);
  assert.equal(fresh.market.holders, 42);
  assert.equal(fresh.market.snipers, 9.1);
  assert.equal(fresh.market.mayhem, true);
  assert.equal(fresh.market.stats["5m"].buys, 4);
  assert.equal(fresh.market.stats["6h"].change, null);

  assert.equal(adopted.whole, false);
  assert.deepEqual(adopted.full, ["5m", "1h"]);
  assert.equal(adopted.market.holders, null);
  assert.equal(adopted.market.made, null);
});

test("shows no market cap if next to no money lies behind the price", () => {
  const row = (hollow: number) => [MINT, "Jupiter", "JUP", 0, 0.19, 0.0032, 6_860_000_000, 3_071, null, null, null, null, null, 0, null, null, null, 0, 0, 0, 1_800_003_990, stat, stat, stat, stat, stat, 1_800_004_000, 400_000_000, 0, hollow];
  const [real, hollow] = readCoins({ at: 1_800_004_000, since: 1_800_000_000, sol: 60.5, rows: [row(0), row(1)] })!.coins.map((one) => one.market);
  assert.ok(Math.abs(real.cap! - 1_303_400_000) < 1 && real.fdv === real.cap);
  assert.equal(hollow.cap, null);
  assert.equal(hollow.fdv, null);
  // Everything else about it stays.
  assert.deepEqual({ ...hollow, cap: real.cap, fdv: real.fdv }, real);
});

test("a coin costs what the latest block says, whichever answer that came with", () => {
  const read = (price: number | null, own: number | null, ...slot: number[]) =>
    readCoins({ at: 1_800_004_000, since: 1_800_000_000, sol: 50, rows: [[MINT, "Blood", "BLOOD", 0, price, own, 1_000_000_000, 12_000, null, null, null, null, 100, 0, null, null, null, 0, 0, 0, 1_800_003_990, stat, stat, stat, stat, stat, 1_800_004_000, ...slot]] })!.coins[0];
  const { latest } = readOurCandles({ whole: 1, supply: 1_000_000_000, sol: 50, knownSlot: 400_000_007, candles: [[1_800_003_900, 0.00001, 0.00002, 0.00001, 0.000011, 10, 49], [1_800_003_960, 0.000011, 0.000013, 0.00001, 0.000012, 10, 50]] }, { what: "cap", unit: "sol" })!;
  assert.deepEqual(latest, { price: 0.000012, slot: 400_000_007 });

  const row = read(0.0005, 0.00001, 400_000_000);
  const { market, ...rest } = priced(row, latest);
  assert.deepEqual([market.price, market.cap, market.fdv].map((worth) => Number(worth?.toPrecision(12))), [0.0006, 600_000, 600_000]);
  assert.deepEqual([market.liquidity, market.stats, rest.latest], [row.market.liquidity, row.market.stats, latest]);
  // An answer of the same block, or of one before, takes nothing back.
  for (const slot of [400_000_007, 400_000_008]) { const own = read(0.0005, 0.00001, slot); assert.equal(priced(own, latest), own); }
  // A coin whose price nobody can tell has none because of its candles either.
  assert.equal(priced(read(null, 0.00001, 400_000_000), latest).market.price, null);
  for (const own of [read(0.0005, null, 400_000_000), read(0.0005, 0.00001)]) assert.equal(priced(own, latest), own);
  assert.equal(readOurCandles({ whole: 0, supply: 1, sol: 50, knownSlot: 400_000_007, candles: [] }, { what: "cap", unit: "usd" })!.latest, null);
});

test("merges our live figures over external metadata and respects timeframe coverage", () => {
  const page = readCoins({
    at: 1_800_001_000,
    since: 1_800_000_000,
    sol: 60,
    rows: [[MINT, "Blood", "BLOOD", 0, 0.0009, 0.000015, 1_000_000_000, 20_000, null, null, null, null, 100, 0, POOL, null, MAKER, 1, 1, 0, 1_800_000_999, stat, stat, stat, emptyStat, emptyStat]],
  })!;
  const [ours] = page.coins;
  const theirs: Market = {
    mint: MINT,
    name: "Blood Client",
    symbol: "BLOOD",
    decimals: 6,
    price: 0.0008,
    cap: 800_000,
    fdv: 800_000,
    liquidity: 18_000,
    holders: 120,
    top: 22,
    dev: 3,
    curve: 100,
    launchpad: "pump.fun",
    bonded: 1_799_000_000_000,
    pool: POOL,
    made: 1_798_000_000_000,
    supply: 1_000_000_000,
    maker: MAKER,
    makerCoins: 5,
    makerBonded: 2,
    mintable: false,
    freezable: false,
    links: { site: "https://bloodclient.app", x: "https://x.com/bloodclientapp", telegram: null },
    stats: {
      "5m": { change: 1, buys: 1, sells: 1, bought: 10, sold: 10, traders: 2, holders: 0, liquidity: 0 },
      "1h": { change: 5, buys: 20, sells: 10, bought: 500, sold: 250, traders: 18, holders: 2, liquidity: 3 },
      "6h": { change: 9, buys: 30, sells: 15, bought: 900, sold: 400, traders: 25, holders: 4, liquidity: 5 },
      "24h": { change: 20, buys: 60, sells: 30, bought: 2000, sold: 1000, traders: 40, holders: 10, liquidity: 12 },
    },
  };
  const merged = both(ours, theirs)!;
  // Our price, liquidity, and 5m stats win (node uptime 1000s >= 300s).
  assert.equal(merged.price, 0.0009);
  // Both sides of the pool, as the list of the pools counts them.
  assert.equal(merged.liquidity, 40_000);
  assert.equal(merged.stats["5m"].buys, 4);
  // 1h stats stay theirs because node uptime (1000s) < 3600s and coin is not whole.
  assert.equal(merged.stats["1h"].buys, 20);
  // External links, holders, and larger maker history stay intact.
  assert.equal(merged.links.site, "https://bloodclient.app");
  assert.equal(merged.holders, 120);
  assert.equal(merged.makerCoins, 5);
});

test("both merges links from ours and theirs", () => {
  const page = readCoins({
    at: 1_800_004_000,
    since: 1_800_000_000,
    sol: 60,
    rows: [[MINT, "Blood", "BLOOD", 1_800_000_500, 0.0005, 0.000008, 1_000_000_000, 12_000, 42, 18.5, 4.2, 9.1, 100, 1_800_001_000, POOL, null, MAKER, 2, 1, 0, 1_800_003_990, stat, stat, stat, emptyStat, emptyStat]],
  })!;
  const [base] = page.coins;
  const ours = {
    ...base,
    market: {
      ...base.market,
      links: {
        site: "https://ours.example.com",
        x: null,
        telegram: "https://t.me/bloodours",
        discord: "https://discord.gg/bloodours",
      },
    },
  };
  const theirs: Market = {
    ...base.market,
    name: "Blood Client",
    symbol: "BLOOD",
    links: {
      site: null,
      x: "https://x.com/bloodtheirs",
      telegram: null,
      discord: null,
    },
  };
  const merged = both(ours, theirs)!;
  assert.deepEqual(merged.links, {
    site: "https://ours.example.com",
    x: "https://x.com/bloodtheirs",
    telegram: "https://t.me/bloodours",
    discord: "https://discord.gg/bloodours",
  });
});

test("reads trades, holders, traders, candles and about from our node", () => {
  const trades = readOurTrades({
    at: 1_800_000_100,
    since: 1_800_000_000,
    sol: 50,
    whole: 1,
    trades: [[42, SIG, 1_800_000_050, 1, 100, 2, 200_000, 0.0005, FAN]],
  });
  assert.ok(trades && trades.whole && trades.trades.length === 1);
  assert.deepEqual([trades.trades[0].id, trades.trades[0].buy, trades.trades[0].sol, trades.trades[0].trader], ["42", true, 2, FAN]);

  const walletsPage = {
    at: 1_800_000_100,
    since: 1_800_000_000,
    sol: 50,
    whole: 1,
    supply: 1_000_000_000,
    price: 0.001,
    wallets: [
      [POOL, 2, 500_000_000, 0, 0, 0, 0, 0, 0, 0],
      [FAN, 0, 100_000, 50, 20, 150_000, 50_000, 2, 1, 2],
    ],
  };
  const holders = readOurHolders(walletsPage)!;
  assert.equal(holders.length, 2);
  assert.deepEqual([holders[0].kind, holders[0].name], ["pool", "PumpSwap"]);
  assert.deepEqual([holders[1].marks, holders[1].gained], [["sniper"], 70]);
  // Non-whole coins return null for holders/traders so older coins fall back cleanly.
  assert.equal(readOurHolders({ ...walletsPage, whole: 0 }), null);

  const traders = readOurTraders(walletsPage)!;
  assert.equal(traders.length, 1);
  assert.equal(traders[0].gained, 70);

  // Without a price nobody knows what somebody who still has coins has made of them.
  const unpriced = { ...walletsPage, price: null, wallets: [...walletsPage.wallets, [MAKER, 0, 0, 50, 80, 150_000, 150_000, 1, 1, 0]] };
  assert.deepEqual(readOurTraders(unpriced)!.map(({ address, gained, gain }) => [address, gained, gain]), [[MAKER, 30, 60], [FAN, null, null]]);
  assert.deepEqual(readOurHolders(unpriced)!.map(({ gained }) => gained), [null, null]);

  // A page out of the accounts knows what everybody holds, but not what anybody has made.
  const held = {
    ...{ whole: 0, held: 1, supply: 1_000, price: 0.5 },
    wallets: [[POOL, 2, 500, null, null, null, null, null, null, 0, 90, "Raydium CPMM"], [MAKER, 1, 200, null, null, null, null, null, null, 0, null, null], [FAN, 0, 100, null, null, null, null, null, null, 0, 1.5, null]],
  };
  assert.deepEqual(readOurHolders(held)!.map(({ kind, name, share, sol, gained }) => [kind, name, share, sol, gained]), [["pool", "Raydium CPMM", 50, 90, null], ["curve", "pump.fun curve", 20, null, null], ["wallet", null, 10, 1.5, null]]);
  assert.equal(readOurTraders(held), null);

  const candles = readOurCandles(
    { at: 1_800_000_100, since: 1_800_000_000, sol: 50, whole: 1, supply: 1_000_000_000, candles: [[1_800_000_000, 0.00001, 0.00002, 0.00001, 0.000015, 10, 50]] },
    { what: "cap", unit: "usd" },
  )!;
  assert.ok(candles.whole && candles.candles.length === 1);
  assert.ok(Math.abs(candles.candles[0].open - 500_000) < 1e-6);
  assert.equal(candles.candles[0].volume, 500);

  const about = readAboutCoin({ at: 1, since: 1, sol: 50, whole: 1, name: "Blood", symbol: "BLOOD", uri: "https://example.com/m.json" });
  assert.deepEqual(about, { name: "Blood", symbol: "BLOOD", uri: "https://example.com/m.json" });
});

test("reads multi-DEX pools from our node, sorted deepest first and filtering empty curves", () => {
  const CURVE = "4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf";
  const RAY_POOL = "58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2";
  const CPMM_POOL = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
  const DAMM_POOL = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";

  const parsed = readOurPools({
    at: 1_798_453_375,
    since: 1_798_453_281,
    sol: 58.7,
    pools: [
      // Graduated empty pump.fun curve (< $1 liquidity) should be filtered out when open pools exist.
      [CURVE, "pump.fun curve", "SOL", 0, 1_500, 12, -5.2, 1_798_440_000],
      [RAY_POOL, "Raydium", "SOL", 10_000, 25_000, 80, 4.5, 1_798_445_000],
      // Tied liquidity with Raydium, higher volume -> must sort before Raydium.
      [CPMM_POOL, "Raydium CPMM", "USDC", 10_000, 60_000, 210, null, 0],
      [POOL, "PumpSwap", "SOL", 45_000.5, 120_000, 540, 18.25, 1_798_450_000],
      [DAMM_POOL, "Meteora DAMM v2", "SOL", 5_250.25, 9_100, 31, -12.5, 1_798_451_000],
    ],
  });

  assert.ok(parsed);
  assert.deepEqual(
    parsed.pools.map(({ address, dex, against }) => [address, dex, against]),
    [
      [POOL, "PumpSwap", "SOL"],
      [CPMM_POOL, "Raydium CPMM", "USDC"],
      [RAY_POOL, "Raydium", "SOL"],
      [DAMM_POOL, "Meteora DAMM v2", "SOL"],
    ],
  );
  assert.equal(parsed.liquidity, 45_000.5 + 10_000 + 10_000 + 5_250.25);
  assert.deepEqual(parsed.people, {});
  assert.equal(parsed.pools[0].made, 1_798_450_000_000);
  assert.equal(parsed.pools[0].change, 18.25);
  assert.equal(parsed.pools[0].trades, 540);
  assert.equal(parsed.pools[1].change, null);
  assert.equal(parsed.pools[1].made, null);
});

test("keeps a pump.fun curve when it is the only pool or all pools are below $1", () => {
  const CURVE = "4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf";
  const active = readOurPools({
    at: 1_798_453_375,
    since: 1_798_453_281,
    sol: 58.7,
    pools: [[CURVE, "pump.fun curve", "SOL", 8_420, 19_000, 95, 32.1, 1_798_452_000]],
  });
  assert.ok(active);
  assert.equal(active.pools.length, 1);
  assert.equal(active.pools[0].dex, "pump.fun curve");
  assert.equal(active.liquidity, 8_420);

  const drained = readOurPools({
    at: 1_798_453_375,
    since: 1_798_453_281,
    sol: 58.7,
    pools: [[CURVE, "pump.fun curve", "SOL", 0.4, 120, 3, -99, 1_798_452_000]],
  });
  assert.ok(drained);
  assert.equal(drained.pools.length, 1);
  assert.equal(drained.pools[0].address, CURVE);
  assert.equal(drained.liquidity, null);
  assert.deepEqual(drained.people, {});
});

test("the liquidity of a coin is that of all its pools, as soon as the engine tells it", () => {
  const of = (inside: number | null, ...all: unknown[]) => readCoins({
    at: 1_800_000_000,
    since: 1_798_453_281,
    sol: 60,
    rows: [[MINT, "Blood", "BLOOD", 1_799_900_000, 0.0005, 0.000008, 1_000_000_000, inside, 42, null, null, null, 100, 0, POOL, null, MAKER, 1, 0, 0, 1_799_999_990, stat, stat, stat, stat, stat, 1_800_000_000, 5, 0, 0, 0, 1.5, ...all]],
  })!.coins[0].market.liquidity;
  assert.deepEqual([of(12_000), of(12_000, null), of(12_000, 15_000), of(null, null)], [24_000, 24_000, 30_000, null]);
});

test("a stretch of time that lacks trades says so, and nothing seen in it does not count as nothing", () => {
  // The engine was away until three hours ago. It says who holds a coin only if it has all other trades.
  const of = (holders: number | null, back: number, stat5m = stat) => readCoins({
    at: 1_800_000_000,
    since: 1_798_453_281,
    sol: 60,
    rows: [[MINT, "Blood", "BLOOD", 1_799_900_000, 0.0005, 0.000008, 1_000_000_000, 12_000, holders, null, null, null, 100, 0, POOL, null, MAKER, 1, 0, 0, 1_799_999_990, stat, stat5m, stat, stat, stat, 1_800_000_000, 5, back]],
  })!.coins[0];
  const parts = ({ market }: ReturnType<typeof of>) => (["5m", "1h", "6h", "24h"] as const).map((frame) => market.stats[frame].part ?? false);
  assert.deepEqual([parts(of(42, 0)), parts(of(42, 1_800_000_000 - 10_800)), parts(of(null, 0))], [[false, false, false, false], [false, false, true, true], [true, true, true, true]]);
  assert.deepEqual([of(42, 0).market.minute?.part, of(null, 0).market.minute?.part], [undefined, true]);
  // The engine knows by itself how far the price has come, and says nothing if it does not.
  assert.deepEqual([of(null, 0).full, of(null, 0).market.stats["24h"].change], [["5m", "1h", "6h", "24h"], 12.5]);

  const lately = (holders: number | null, stat5m: number[]) => traded(of(holders, 0, stat5m).market.stats["5m"]);
  assert.deepEqual([lately(42, emptyStat)?.buys, lately(null, emptyStat), lately(null, stat)?.buys, traded(undefined)], [0, null, 4, null]);
});

test("a coin whose curve is full is not on it any more, even if nobody saw it leave", () => {
  const coin = (curve: number | null, bonded: number) =>
    readCoins({ at: 1_800_004_000, since: 1_800_000_000, sol: 60.5, rows: [[MINT, "Blood", "BLOOD", 0, 0.0005, 0.000008, 1_000_000_000, 12_000, null, null, null, null, curve, bonded, POOL, null, MAKER, 1, 0, 0, 1_800_003_990, stat, stat, stat, stat, stat]] })!.coins[0];
  const pools = (...rows: [dex: string, liquidity: number][]) => readOurPools({ pools: rows.map(([dex, liquidity]) => [POOL, dex, "SOL", liquidity, 0, 0, 0, 0]) });
  assert.equal(stillOnCurve(coin(40, 0), pools(["pump.fun curve", 8_000])), true);
  assert.equal(stillOnCurve(coin(100, 0), pools(["PumpSwap", 40_000])), false);
  assert.equal(stillOnCurve(coin(100, 1_800_001_000), null), false);
  assert.equal(stillOnCurve(coin(null, 0), pools(["PumpSwap", 40_000])), false);
  assert.equal(stillOnCurve(null, pools(["pump.fun curve", 8_000])), true);
  assert.equal(stillOnCurve(null, pools(["pump.fun curve", 0])), false);
  assert.equal(stillOnCurve(null, null), false);
});

test("rejects malformed pool rows, sanitizes bad fields, and returns null on empty lists", () => {
  for (const empty of [null, undefined, "bad", [], {}, { pools: "bad" }, { pools: [] }, { pools: [null, 42, {}, ["not-an-address", "PumpSwap", "SOL", 100, 50, 1, 0, 1000]] }]) {
    assert.equal(readOurPools(empty), null);
  }

  const parsed = readOurPools({
    at: 1_798_453_375,
    since: 1_798_453_281,
    sol: 58.7,
    pools: [
      null,
      ["bad", "PumpSwap", "SOL", 9_999, 9_999, 10, 5, 1_798_450_000],
      [POOL, "", "", -50, Number.NaN, -3, -250, -10],
      [FAN, "A".repeat(45), "B".repeat(25), 500, 100, 4.6, 15, 0],
    ],
  });
  assert.ok(parsed);
  // Only the >= $1 pool (FAN) remains in open; POOL had sanitized liquidity 0.
  assert.equal(parsed.pools.length, 1);
  assert.equal(parsed.pools[0].address, FAN);
  assert.equal(parsed.pools[0].dex, "A".repeat(30));
  assert.equal(parsed.pools[0].against, "B".repeat(14));
  assert.equal(parsed.pools[0].trades, 5);
  assert.equal(parsed.pools[0].made, null);
  assert.equal(parsed.liquidity, 500);

  // Verify default fallbacks on a single row whose numeric fields are invalid.
  const fallback = readOurPools({
    pools: [[POOL, null, 123, -50, Number.NaN, -3, -250, 0]],
  });
  assert.ok(fallback);
  assert.deepEqual(fallback.pools[0], {
    address: POOL,
    dex: "Pool",
    against: "-",
    liquidity: 0,
    volume: 0,
    trades: 0,
    change: null,
    made: null,
  });
  assert.equal(fallback.liquidity, null);
});
