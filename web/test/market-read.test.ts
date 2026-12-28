import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isAddress, merge, read, readAll, readHolders, readTrade, readTrades, SOL, writtenAt } from "../src/lib/market-read.ts";

// `fixtures/` are pieces of real answers of 28 December 2026.

type Raw = Record<string, any>;
const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
const BLOOD = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const coins: Raw[] = fixture("coins");
const [blood, sol, fresh, untraded] = readAll(coins, true);

test("reads a coin that has left its curve", () => {
  assert.equal(blood.mint, BLOOD);
  assert.equal(blood.symbol, "BLOOD");
  assert.equal(blood.curve, 100);
  assert.equal(blood.bonded, Date.parse("2026-12-28T02:16:50Z"));
  assert.equal(blood.made, Date.parse("2026-12-28T02:06:58Z"));
  assert.ok(isAddress(blood.pool) && isAddress(blood.maker));
  assert.equal(blood.holders, 96);
  assert.deepEqual([blood.makerCoins, blood.makerBonded, blood.mintable, blood.freezable], [1, 1, false, false]);
  assert.deepEqual([blood.stats["5m"].buys, blood.stats["5m"].sells, blood.stats["5m"].traders], [17, 16, 23]);
  assert.ok(blood.price && blood.price < 0.0001 && blood.cap && blood.cap > 7_000);
  assert.deepEqual(blood.links, { site: "https://bloodclient.app/", x: "https://x.com/bloodclientapp", telegram: null, discord: null });
  assert.ok(blood.minute?.buys === 6 && blood.fees && blood.newer && blood.paid);
});

test("reads SOL and calls it by its name", () => {
  assert.deepEqual([sol.mint, sol.name, sol.symbol, sol.decimals], [SOL, "Solana", "SOL", 9]);
  assert.deepEqual([sol.curve, sol.bonded, sol.launchpad, sol.maker, sol.dev, sol.newer], [null, null, null, null, null, false]);
  // Listed in 2024, traded since 2021.
  assert.equal(sol.made, Date.parse("2021-03-29T10:05:48Z"));
});

test("a coin on its curve: what is left out is zero once its holders are counted", () => {
  assert.equal(fresh.curve, 0);
  assert.equal(fresh.bonded, null);
  assert.equal(fresh.mayhem, true);
  assert.deepEqual([fresh.dev, fresh.snipers, fresh.insiders], [0, 0, 0]);
  assert.equal(fresh.makerCoins, 2_760);
});

test("nothing is made up for a coin without a trade", () => {
  assert.deepEqual([untraded.price, untraded.cap, untraded.liquidity], [null, null, null]);
  assert.deepEqual(untraded.stats["24h"], { change: null, buys: 0, sells: 0, bought: 0, sold: 0, traders: 0, holders: null, liquidity: null });
});

test("the documented address knows less, and what an earlier answer knew stays", () => {
  const [less] = readAll(fixture("coins-documented"));
  assert.deepEqual([less.fees, less.minute, less.snipers], [null, undefined, null]);
  const both = merge(blood, less);
  assert.equal(both.fees, blood.fees);
  assert.equal(both.snipers, blood.snipers);
  assert.equal(both.minute, undefined);
  const onCurve = merge({ ...blood, bonded: null, curve: 41.5 }, { ...less, bonded: null, curve: null });
  assert.equal(onCurve.curve, 41.5);
});

test("the same figures are the same object, and a missing one is not a dash", () => {
  assert.equal(merge(fresh, readAll(coins, true)[2]), fresh);
  const later = merge(fresh, { ...fresh, price: null, holders: null, icon: null, links: { site: null, x: null, telegram: null } });
  assert.deepEqual([later.price, later.holders, later.icon, later.links.x], [fresh.price, fresh.holders, fresh.icon, fresh.links.x]);
  assert.equal(merge(fresh, { ...fresh, price: 1 }).price, 1);
  // A creator who sold everything does not keep his old share.
  assert.equal(merge({ ...fresh, dev: 5 }, fresh).dev, 0);
});

test("nonsense is left out", () => {
  const bad = read({
    ...coins[0],
    usdPrice: Number.NaN,
    mcap: -5,
    fdv: 1e40,
    liquidity: "12",
    holderCount: -1,
    bondingCurve: 250,
    graduatedAt: "tomorrow",
    graduatedPool: "<script>",
    createdAt: "1999-01-01T00:00:00Z",
    firstPool: null,
    decimals: 6,
    audit: { topHoldersPercentage: 4_000, devBalancePercentage: 100.4 },
    stats5m: { priceChange: -250, numBuys: -3, numSells: 2.4, buyVolume: Number.POSITIVE_INFINITY, holderChange: "x" },
    stats1h: "no",
  });
  assert.deepEqual([bad.price, bad.cap, bad.fdv, bad.liquidity, bad.holders], [null, null, null, null, null]);
  assert.deepEqual([bad.curve, bad.bonded, bad.pool, bad.made], [100, null, null, null]);
  assert.deepEqual([bad.top, bad.dev, bad.mintable], [null, 100, true]);
  assert.deepEqual([bad.stats["5m"].change, bad.stats["5m"].buys, bad.stats["5m"].sells, bad.stats["5m"].bought, bad.stats["5m"].holders], [null, 0, 2, 0, null]);
  assert.equal(bad.stats["1h"].buys, 0);
  for (const answer of [null, "x", 7, {}, [null, 1, "x", {}, { id: "short", decimals: 6 }, { id: BLOOD }]]) assert.deepEqual(readAll(answer), []);
  assert.equal(writtenAt(coins[0]), Date.parse(coins[0].updatedAt));
});

test("names stay in their line", () => {
  const named = (name: unknown, symbol: unknown) => read({ ...coins[0], name, symbol });
  const bent = named("\u202eevil\u202c\n  co\u200bin", "A\u0301\u0301\u0301\u0301\u0301\u0301B");
  assert.equal(bent.name, "evil coin");
  assert.equal(bent.symbol, "A\u0301\u0301B");
  assert.equal(named("\u3164\u2800", " ").name, "SNKY…pump");
  assert.equal(named("\u3164\u2800", " ").symbol, "SNKY…pump");
  assert.equal(named("x".repeat(500), "y".repeat(500)).name.length, 60);
  // The cut does not leave half a character behind.
  assert.ok(named(`${"x".repeat(59)}😀`, "Z").name.isWellFormed());
  assert.equal(named({}, 7).symbol, "SNKY…pump");
});

test("links lead where their sign says, over http", () => {
  const linked = (raw: Raw) => read({ ...coins[0], website: undefined, twitter: undefined, telegram: undefined, ...raw });
  assert.equal(linked({ website: "javascript:alert(1)" }).links.site, null);
  assert.equal(linked({ website: "https://user:word@bank.com" }).links.site, null);
  assert.equal(linked({ website: 7 }).links.site, null);
  assert.equal(linked({ website: `https://example.com/${"x".repeat(600)}` }).links.site, null);
  assert.equal(linked({ website: "Https://www.Example.com" }).links.site, "https://www.example.com/");
  assert.equal(linked({ twitter: "https://x.com.evil.io/coin" }).links.x, null);
  assert.equal(linked({ twitter: "https://twitter.com/coin" }).links.x, "https://twitter.com/coin");
  // Another page of the maker's in the place for X is a site, unless there is one.
  assert.deepEqual(linked({ twitter: "https://tiktok.com/@coin" }).links, { site: "https://tiktok.com/@coin", x: null, telegram: null, discord: null });
  assert.equal(linked({ twitter: "https://tiktok.com/@coin", website: "https://coin.xyz" }).links.site, "https://coin.xyz/");
  assert.equal(linked({ telegram: "https://t.me/coin" }).links.telegram, "https://t.me/coin");
  assert.equal(linked({ telegram: "https://t.me.evil.io/coin" }).links.telegram, null);
  assert.equal(linked({ icon: "http://pictures.com/a.png" }).icon, null);
  assert.equal(linked({ icon: "data:image/svg+xml,x" }).icon, null);
});

test("reads a page of trades and the way to older ones", () => {
  const page = fixture("trades");
  const { trades, next } = readTrades(page);
  assert.equal(trades.length, page.txs.length);
  const [first] = trades;
  assert.deepEqual([first.id, first.tx, first.trader, first.amount], [page.txs[0].actionId, page.txs[0].txHash, page.txs[0].traderAddress, page.txs[0].amount]);
  assert.equal(first.at, Date.parse(page.txs[0].timestamp));
  assert.equal(next, `offset=${page.next}&offsetTs=${encodeURIComponent(page.txs.at(-1).timestamp)}`);
  assert.deepEqual(readTrades({ txs: [] }), { trades: [], next: null });
  assert.deepEqual(readTrades(null), { trades: [], next: null });
  assert.equal(readTrades({ ...page, next: "1&evil=1" }).next, null);
});

test("half a trade is none", () => {
  const [whole] = fixture("trades").txs;
  assert.ok(readTrade(whole));
  for (const broken of [{ type: "burn" }, { amount: 0 }, { amount: Number.NaN }, { traderAddress: "me" }, { txHash: "../x" }, { timestamp: "soon" }]) assert.equal(readTrade({ ...whole, ...broken }), null);
  // The server leaves out a zero, and the price follows from the rest.
  assert.equal(readTrade({ ...whole, usdVolume: undefined })?.usd, 0);
  assert.equal(readTrade({ ...whole, usdPrice: undefined, usdVolume: 10, amount: 4 })?.price, 2.5);
  assert.deepEqual(readTrade({ ...whole, holderTags: ["sniper", "<b>"], walletCategories: ["influencer", 7] })?.marks, ["sniper", "influencer"]);
});

test("holders: the curve, the pool and exchanges are told apart from wallets", () => {
  const [curve, wallet] = readHolders(fixture("holders-curve"));
  assert.deepEqual([curve.name, curve.kind], ["pump.fun curve", "curve"]);
  assert.deepEqual([wallet.name, wallet.kind], [null, "wallet"]);
  assert.deepEqual([readHolders(fixture("holders-pool"))[0].name, readHolders(fixture("holders-pool"))[0].kind], ["PumpSwap pool", "pool"]);
  const names = new Map(readHolders(fixture("holders-exchanges")).map(({ name, kind }) => [name, kind]));
  for (const name of ["Binance", "Bithumb", "OKX", "Bybit", "CoinSpot", "Crypto.com", "MEXC"]) assert.equal(names.get(name), "exchange", name);
  assert.deepEqual([names.get("Wintermute"), names.get("Jupiter Lock"), names.get("Jupiter Team Cold Wallet")], ["maker", "lock", "wallet"]);
});

test("holders come sorted, a hundred at most, and nonsense stays out", () => {
  const { holders } = fixture("holders-curve");
  const many = Array.from({ length: 150 }, (_, i) => ({ ...holders[1], amount: i + 1 }));
  const read = readHolders({ holders: [...many, { ...holders[1], amount: -1 }, { address: "x", amount: 5 }, null] });
  assert.equal(read.length, 100);
  assert.deepEqual([read[0].amount, read[99].amount], [150, 51]);
  assert.equal(readHolders({ holders: [{ ...holders[1], usernames: { pump: { username: "some\u202eone" } } }] })[0].who, "someone");
  assert.deepEqual(readHolders("no"), []);
});
