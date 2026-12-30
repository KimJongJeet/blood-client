import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { readHolders, readTraders } from "../src/lib/market-read.ts";
import { readAbout, readChecked, readMaker, readPools } from "../src/lib/more-read.ts";

// `fixtures/` are pieces of real answers of 28 December 2026.

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
const BLOOD = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";

test("the pools of a coin, the deepest first, without the curve it has left", () => {
  const raw = fixture("pools");
  const { pools, liquidity, people } = readPools(BLOOD, raw);
  assert.deepEqual(pools.map(({ dex, against }) => [dex, against]), [["PumpSwap", "SOL"], [pools[1].dex, pools[1].against]]);
  assert.ok(pools[0].liquidity > pools[1].liquidity && pools[1].liquidity >= 1);
  assert.equal(liquidity, pools[0].liquidity + pools[1].liquidity);
  assert.ok(pools[0].trades > 0 && pools[0].volume > 0 && pools[0].change !== null);
  assert.ok(pools[0].made && pools[0].made < Date.now());
  // The fixture has the last day only.
  const { buyers, sellers, unique_traders: traders } = raw.data.find((one: any) => one.attributes.address === pools[0].address).attributes.transactions.h24;
  assert.deepEqual(people, { "24h": { traders, buyers, sellers } });
  assert.ok(traders > 0 && buyers + sellers >= traders);
  // The answer has a pool in which another coin is sold for this one.
  assert.ok(raw.data.length > pools.length + 1);
  assert.ok(pools.every(({ address }) => raw.data.some((one: any) => one.attributes.address === address)));
});

test("a coin that is still on its curve has the curve as its only pool", () => {
  const raw = fixture("pools");
  const curve = raw.data.find((one: any) => one.relationships.dex.data.id === "pump-fun");
  const { pools, liquidity } = readPools(BLOOD, { ...raw, data: [curve] });
  assert.equal(pools.length, 1);
  assert.equal(pools[0].dex, "pump.fun curve");
  assert.equal(liquidity, null);
});

test("pools out of a broken answer", () => {
  for (const bad of [null, "no", [], {}, { data: "x" }, { data: [null, 5, {}] }]) assert.deepEqual(readPools(BLOOD, bad), { pools: [], liquidity: null, people: {} });
  const raw = fixture("pools");
  raw.data[0].attributes = { address: raw.data[0].attributes.address, reserve_in_usd: "-5", volume_usd: { h24: "NaN" }, transactions: { h24: { buys: -1, sells: 2.5 } }, price_change_percentage: { h24: "-300" }, pool_created_at: "1999-01-01" };
  const [{ against, ...rest }] = readPools(BLOOD, { data: [raw.data[0]] }).pools;
  assert.deepEqual([rest.liquidity, rest.volume, rest.change, rest.made, rest.dex, against], [0, 0, null, null, "Pool", "-"]);
});

test("the checks of a coin", () => {
  const checked = readChecked(fixture("check"));
  assert.deepEqual([checked.score, checked.risks, checked.locked], [1, [], 96.15778410075086]);
  const risky = readChecked({ score_normalised: 71, lpLockedPct: 0, risks: [{ name: "Large Amount of LP Unlocked", description: "Somebody can take it", level: "danger" }, { name: "Low Liquidity", level: "warn" }, { description: "without a name" }, null] });
  assert.deepEqual(risky.risks, [{ name: "Large Amount of LP Unlocked", says: "Somebody can take it", bad: true }, { name: "Low Liquidity", says: "", bad: false }]);
  assert.deepEqual([risky.score, risky.locked], [71, 0]);
  assert.deepEqual(readChecked("no"), { score: null, risks: [], locked: null });
  assert.equal(readChecked({ score_normalised: 900 }).score, null);
});

test("what a wallet has launched", () => {
  const maker = readMaker(fixture("maker"));
  assert.deepEqual([maker.made, maker.bonded, maker.week], [1, 1, 1]);
  assert.deepEqual(maker.coins.map(({ mint, symbol }) => [mint, symbol]), [[BLOOD, "BLOOD"]]);
  assert.deepEqual(readMaker(null), { made: 0, bonded: 0, week: 0, coins: [] });
});

test("what its makers say about a coin", () => {
  assert.equal(readAbout({ data: { attributes: { description: "A node\u202e in Blood" } } }), "A node in Blood");
  for (const none of [null, {}, { data: { attributes: { description: "" } } }, { data: { attributes: { description: 5 } } }]) assert.equal(readAbout(none), null);
});

test("those who made the most, the best one first", () => {
  const raw = fixture("traders");
  const traders = readTraders(raw);
  assert.equal(traders.length, 4);
  const gained = traders.map((one) => one.gained ?? 0);
  assert.ok(gained.every((one, i) => !i || gained[i - 1] >= one));
  const [best] = traders;
  assert.ok(gained[0] > 0 && best.sold > 0 && best.sells > 0);
  assert.deepEqual(readTraders({ holderPnl: { nobody: { totalPnl: 5 }, [best.address]: { totalPnl: "x" } } }), []);
  assert.deepEqual(readTraders(null), []);
});

test("holders with what they made", () => {
  const holders = readHolders(fixture("holders-gain"));
  assert.equal(holders.length, 5);
  assert.ok(holders.some(({ gained }) => typeof gained === "number"));
  // A pool has not made anything.
  assert.equal(holders.find(({ kind }) => kind === "pool")?.gained ?? null, null);
});
