import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { after, test } from "node:test";
import type { View } from "../src/components/screener/view.ts";
import { joinLaunches, type Launch, type LaunchPage } from "../src/lib/launch.ts";
import { readCoins, stillOnCurve } from "../src/lib/ours-read.ts";
import { launchpadPage, resolveVenueMeta } from "../src/lib/venue-meta.ts";
import { type Page, site } from "./site.ts";

// Coins of Meteora DBC and Raydium LaunchLab stand in the same lists as those of pump.fun, and each says where it comes from.

const real = [globalThis.fetch, Date.now] as const;
after(() => {
  [globalThis.fetch, Date.now] = real;
});

const MAKER = "83astBRguLMdt2h5U1Tpdq5tjFoJ6noeGwaY3mDLVcri";
const [DBC, LAB] = ["ZXCt9RP5K1ZRct15nwXqoGuExdV2JmcwiUVz7fALzec", "HS2RsRFLqsQMwoagytaXr6DTrw8tH2J5cwGttKUUa5Nd"];
const POOL = "BotTG3x8ZwNw6xYCjV1ATPh6CB1cpDumtMfAcdJKNMhr";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

const quiet = [0, 0, 0, 0, 0, 0, 0, 0];
/** A row of the engine as it is since it follows other launchpads. */
const row = (mint: string, pad: number | undefined, { made = 1_800_000_500, curve = 40, bonded = 0, pool = null as string | null } = {}) =>
  [mint, "Coin", "COIN", made, 0.00001, 0.0000002, 1_000_000_000, 6_000, 12, 20, 3, 5, curve, bonded, pool, null, MAKER, 1, 0, 0, 1_800_003_990, quiet, quiet, quiet, quiet, quiet, 1_800_004_000, 400_000_000, 0, 0, ...(pad === undefined ? [] : [pad])];
const read = (...rows: unknown[][]) => readCoins({ at: 1_800_004_000, since: 1_800_000_000, sol: 60, rows })!.coins;

test("every coin names the launchpad that it was made on", () => {
  const coins = read(row(DBC, 0), row(DBC, 1), row(LAB, 2), row(DBC, undefined)).map((one) => one.market);
  assert.deepEqual(coins.map(({ launchpad }) => launchpad), ["pump.fun", "Meteora DBC", "Raydium LaunchLab", "pump.fun"]);
  // Only pump.fun gives every coin six digits and nobody the right to make more. Elsewhere that stands in the mint.
  assert.deepEqual(coins.map(({ decimals, mintable, freezable }) => [decimals, mintable, freezable]), [[6, false, false], [null, null, null], [null, null, null], [6, false, false]]);
  // One that no launchpad has made has none, whatever stands at the end of its row.
  const [stranger] = read([...row(DBC, 0, { made: 0 }).map((cell, i) => (i === 12 || i === 16 ? null : cell))]);
  assert.deepEqual([stranger.market.launchpad, stranger.market.decimals], [null, null]);
});

test("a coin is on its curve until it has bonded, wherever it was made", () => {
  const [young, moved] = read(row(DBC, 1), row(LAB, 2, { curve: 100, bonded: 1_800_003_000, pool: POOL }));
  assert.equal(stillOnCurve(young, null), true);
  assert.equal(stillOnCurve(moved, null), false);
  assert.deepEqual(["Meteora DBC", "Raydium LaunchLab"].map((pad) => resolveVenueMeta(null, pad, null).id), ["dbc", "launchlab"]);
  assert.equal(resolveVenueMeta(null, moved.market.launchpad, moved.market.bonded).graduated, true);
});

test("the mark of a coin leads to the place that it comes from, and nowhere if that has no page for it", () => {
  assert.equal(launchpadPage(DBC, "pump.fun", null), `https://pump.fun/coin/${DBC}`);
  assert.equal(launchpadPage(LAB, "Raydium LaunchLab", null), `https://raydium.io/launchpad/token/?mint=${LAB}`);
  assert.equal(launchpadPage(DBC, "Meteora DBC", null), null);
  assert.equal(launchpadPage(DBC, "Meteora DBC", POOL), `https://app.meteora.ag/dammv2/${POOL}`);
  assert.equal(launchpadPage(DBC, null, POOL), null);
});

test("Raydium and Meteora have their own logos, not drawings after them", () => {
  const icons = readFileSync(new URL("../src/components/icons/BrandIcons.tsx", import.meta.url), "utf8");
  assert.ok(existsSync(new URL("../public/tokens/raydium.png", import.meta.url)));
  assert.ok(icons.includes('const RAYDIUM = "/tokens/raydium.png";') && icons.includes("M114.349 48.6615"));
  assert.doesNotMatch(icons, /LaunchLabMark|isDbc/);
});

const NOW = Date.now();
const mint = (n: number) => `coin${n}`;
const ofPump = (n: number, named = 1): Launch => [n, NOW - (1_000 - n) * 400, 300, mint(n), MAKER, null, `Coin ${n}`, `C${n}`, named, [named], 1];
/** The engine says seconds, and a coin that is older than itself has neither a slot nor a time. */
const ofOthers = (n: number, pad: number, slot = n, named = 5): Launch => [slot, slot ? NOW - (1_000 - slot) * 400 : 0, 0, mint(n), MAKER, "SOL", `Other ${n}`, `O${n}`, named, [named], 3, pad];
const range = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => from - i);

function lists(pads: Page) {
  const nodes = [...range(1_000, 851)].map((n) => ofPump(n, n === 860 ? 90 : 1));
  return site({ "/coins": () => ({ at: Date.now(), coins: nodes }), "/market/pads": pads });
}
const page = async (home: ReturnType<typeof site>, search = "") => (await home.timed("coins", {}, search)) as unknown as { status: number; body: LaunchPage; ms: number };

test("new coins of all launchpads stand in one list, by their age", async () => {
  const others = [ofOthers(2_000, 1, 999), ofOthers(2_001, 2, 950), ofOthers(2_002, 1, 0, 700), ofOthers(2_003, 2, 860)];
  const home = lists(() => ({ at: Math.floor(Date.now() / 1000), since: 1, sol: 60, coins: others }));
  const { body } = await page(home);
  assert.equal(body.newest.length, 100);
  assert.deepEqual(body.newest.slice(0, 3).map((coin) => [coin[0], coin[3], coin[11]]), [[1_000, mint(1_000), undefined], [999, mint(999), undefined], [999, mint(2_000), 1]]);
  assert.ok(body.newest.some((coin) => coin[3] === mint(2_001) && coin[11] === 2));
  // The older ones of the others are all there, because the engine has chosen them.
  assert.ok([2_002, 2_003].every((n) => body.busiest.some((coin) => coin[3] === mint(n))));
  assert.equal(body.busiest[0][3], mint(860));
  // Only our node says how long it took to hear of a coin.
  assert.equal(body.late, 300);
  assert.equal(body.minute, [...range(1_000, 851)].filter((n) => NOW - (1_000 - n) * 400 > body.at - 60_000).length + 3);
  const few = await page(home, "?newest");
  assert.equal(few.body.newest.length, 12);
  assert.ok(few.body.newest.some((coin) => coin[3] === mint(2_000)));
});

test("a name that somebody gave to a coin or to its pair hides nothing", async () => {
  const sly = ofOthers(2_000, 1, 999).with(5, "ZE\u202eC").with(6, "\u200bNice\u202e") as Launch;
  const { body } = await page(lists(() => ({ at: Math.floor(Date.now() / 1000), coins: [sly.with(7, "\u200b")] })));
  const coin = body.newest.find((one) => one[3] === mint(2_000))!;
  assert.deepEqual([coin[5], coin[6], coin[7]], ["ZEC", "Nice", "?"]);
});

test("the coins of pump.fun never wait for the others, and the others stand while the engine is away", async () => {
  // An engine that does not know the page yet.
  const before = await page(lists(() => new Response("", { status: 404 })));
  assert.deepEqual([before.status, before.body.newest.length, before.body.newest.some((coin) => coin[11])], [200, 100, false]);
  // One whose page ends in the middle.
  const torn = await page(lists(() => new Response('{"at":1800000000,"coins":[[1,')));
  assert.deepEqual([torn.status, torn.body.newest.length], [200, 100]);
  // One that takes the question and never says anything.
  const mute = await page(lists(() => new Promise(() => undefined)));
  assert.equal(mute.status, 200);
  assert.ok(mute.ms < 800, `${mute.ms} ms`);
  // One that answered a moment ago and does not any more.
  let away = false;
  const home = lists(() => (away ? new Response("", { status: 503 }) : { at: Math.floor(Date.now() / 1000), coins: [ofOthers(2_000, 1, 999)] }));
  await page(home);
  away = true;
  Date.now = () => real[1]() + 3_000;
  const { body } = await page(home);
  Date.now = real[1];
  assert.ok(body.newest.some((coin) => coin[3] === mint(2_000)));
});

const told = (at: number, newest: Launch[], busiest: Launch[] = []): LaunchPage => ({ at, minute: 1, late: 5, newest, busiest });
const names = (coins: Launch[]) => coins.map((coin) => coin[3]);

test("a page that is behind with one kind of coins takes none of them back", () => {
  const all = [ofPump(50), ofOthers(149, 1, 49), ofPump(48), ofOthers(147, 2, 47), ofPump(46)];
  let had = joinLaunches(null, told(1_000, all), true, 1);
  // The next server has heard of one more coin of pump.fun, but not of the last one of Meteora's.
  had = joinLaunches(had, told(2_000, [ofPump(51), ofPump(50), ofPump(48), ofOthers(147, 2, 47), ofPump(46)]), true, 2);
  assert.deepEqual(names(had.coins), [mint(51), mint(50), mint(149), mint(48), mint(147), mint(46)]);
  // None of the others is on the page at all.
  had = joinLaunches(had, told(3_000, [ofPump(52), ofPump(51), ofPump(50), ofPump(48)]), false, 3);
  assert.equal(had.coins.length, 7);
  // It tells of a newer one now and not of that one: the network went on without its block.
  had = joinLaunches(had, told(4_000, [ofOthers(153, 1, 53), ofPump(52), ofPump(51), ofPump(50), ofPump(48), ofOthers(147, 2, 47), ofPump(46)]), true, 4);
  assert.ok(!names(had.coins).includes(mint(149)));
  assert.ok(names(had.coins).includes(mint(153)));
});

test("a coin that is older than the engine stays, however many new ones there are", () => {
  const old = [ofOthers(5_000, 1, 0, 40), ofOthers(5_001, 2, 0, 30)];
  let had = joinLaunches(null, told(1_000, range(9_000, 8_901).map((n) => ofPump(n)), old), true, 1);
  for (let i = 1; i <= 8; i++) {
    const newest = range(9_000 + i * 100, 8_901 + i * 100).map((n) => ofPump(n));
    had = joinLaunches(had, told(1_000 + i * 2_000, newest.slice(0, 12)), false, i * 2);
    assert.ok(old.every((coin) => names(had.coins).includes(coin[3])), `without it at ${i}`);
    had = joinLaunches(had, told(2_000 + i * 2_000, newest, old), true, i * 2 + 1);
    assert.equal(names(had.coins).at(-1), mint(5_001));
  }
  assert.equal(had.coins.length, 600);
});

test("a row says what its coin comes from and trades against before the engine's figures are there", async () => {
  const { load } = site({});
  const { ourLine } = await load<typeof import("../src/components/screener/lines.ts")>("components/screener/lines.ts");
  const line = (coin: Launch) => ourLine(coin, undefined, "1h", new Map());
  assert.deepEqual([ofPump(9), ofOthers(9, 1), ofOthers(9, 2)].map((coin) => line(coin).launchpad), ["pump.fun", "Meteora DBC", "Raydium LaunchLab"]);
  const pairs = [null, "SOL", "USDC", USDC, "ZEC", "Xsa6...", DBC, "A very long name that somebody chose"];
  assert.deepEqual(pairs.map((pair) => line(ofOthers(9, 1).with(5, pair) as Launch).against), [null, null, "USDC", "USDC", "ZEC", "Xsa6…", "ZXCt…", "A very long …"]);
  // Nobody has seen it being made, so it has no age.
  assert.equal(line(ofOthers(9, 1, 0)).made, null);
  const [market] = read(row(DBC, 1)).map((one) => one.market);
  assert.deepEqual([ourLine(ofOthers(9, 1), market, "1h", new Map())].map(({ launchpad, curve, bonded, decimals }) => [launchpad, curve, bonded, decimals]), [["Meteora DBC", 40, null, null]]);
});

test("a coin that nobody saw being made does not count as new, and stands in the other tabs", async () => {
  const { load } = site({});
  const { ourLine, pick } = await load<typeof import("../src/components/screener/lines.ts")>("components/screener/lines.ts");
  const { NONE } = await load<typeof import("../src/components/screener/view.ts")>("components/screener/view.ts");
  const lines = [ofPump(9), ofOthers(8, 1, 0)].map((coin) => ourLine(coin, undefined, "1h", new Map()));
  const shown = (tab: View["tab"]) => pick(lines, { ...NONE, tab, frame: "1h", sort: null, up: false }, 0).map(({ mint }) => mint);
  assert.deepEqual([shown("new"), shown("active").length], [[mint(9)], 2]);
});

test("the table shows the coins of the launchpads that somebody picks, and of all if he picks none", async () => {
  const { load } = site({});
  const { ourLine, pick } = await load<typeof import("../src/components/screener/lines.ts")>("components/screener/lines.ts");
  const { NONE } = await load<typeof import("../src/components/screener/view.ts")>("components/screener/view.ts");
  const lines = [ofPump(9), ofOthers(8, 1), ofOthers(7, 2)].map((coin) => ourLine(coin, undefined, "1h", new Map()));
  const shown = (...pads: View["pads"]) => pick(lines, { ...NONE, tab: "new", frame: "1h", sort: null, up: false, pads }, 0).map(({ launchpad }) => launchpad);
  assert.deepEqual([shown().length, shown("Meteora DBC"), shown("pump.fun", "Raydium LaunchLab").sort()], [3, ["Meteora DBC"], ["Raydium LaunchLab", "pump.fun"]]);
});

test("the search says how many digits a coin has only if its mint says so", async () => {
  const rows = [row(DBC, 1), row(LAB, 2)];
  const asset = (id: string, decimals: number) => ({ slot: 1, found: true, id, name: "Coin", symbol: "COIN", uri: "", decimals, supply: "1000000000000000000", priceUsd: 0.00001, tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" });
  const home = site({
    "/market/find/coin": () => ({ at: 1_800_004_000, since: 1_800_000_000, sol: 60, rows }),
    "/market/of/*": () => ({ at: 1_800_004_000, since: 1_800_000_000, sol: 60, rows }),
    [`/market/rpc/asset/${DBC}`]: () => asset(DBC, 9),
    "/market/*": () => new Response("", { status: 404 }),
  });
  const { status, body } = await home.get("tokens/search", {}, "?q=coin");
  // Coins that the site knows by itself stand beside them.
  const tokens = (body.tokens as { mint: string; decimals: number }[]).filter(({ mint }) => mint === DBC || mint === LAB);
  // Nobody can read the mint of the second one right now. It is left out, and not sold with a wrong number of digits.
  assert.deepEqual([status, tokens.map(({ mint, decimals }) => [mint, decimals])], [200, [[DBC, 9]]]);
});
