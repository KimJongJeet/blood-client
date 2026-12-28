import assert from "node:assert/strict";
import { test } from "node:test";
import { both, readAboutCoin, readCoins, readOurCandles, readOurHolders, readOurTraders, readOurTrades } from "../src/lib/ours-read.ts";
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
    icon: "https://example.com/blood.png",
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
  assert.equal(merged.liquidity, 20_000);
  assert.equal(merged.stats["5m"].buys, 4);
  // 1h stats stay theirs because node uptime (1000s) < 3600s and coin is not whole.
  assert.equal(merged.stats["1h"].buys, 20);
  // External icon, links, holders, and larger maker history stay intact.
  assert.equal(merged.icon, theirs.icon);
  assert.equal(merged.links.site, "https://bloodclient.app");
  assert.equal(merged.holders, 120);
  assert.equal(merged.makerCoins, 5);
});

test("both preserves non-null icon and merges links from ours and theirs", () => {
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
      icon: "https://cdn.example.com/ours.png",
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
    icon: "https://cdn.example.com/theirs.png",
    links: {
      site: null,
      x: "https://x.com/bloodtheirs",
      telegram: null,
      discord: null,
    },
  };
  const merged = both(ours, theirs)!;
  assert.equal(merged.icon, "https://cdn.example.com/ours.png");
  assert.deepEqual(merged.links, {
    site: "https://ours.example.com",
    x: "https://x.com/bloodtheirs",
    telegram: "https://t.me/bloodours",
    discord: "https://discord.gg/bloodours",
  });

  // Also preserves ours icon when theirs has null icon.
  const mergedNoTheirIcon = both(ours, { ...theirs, icon: null })!;
  assert.equal(mergedNoTheirIcon.icon, "https://cdn.example.com/ours.png");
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
