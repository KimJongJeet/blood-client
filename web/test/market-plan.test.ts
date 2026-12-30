import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { due, extend, join, KEPT, LANES, meet, type Pages, rank, wait } from "../src/lib/market-plan.ts";
import { readTrades } from "../src/lib/market-read.ts";
import type { Trade } from "../src/lib/trades.ts";

const names = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `coin${i + from}`);

test("waits twice as long after each failure, a minute at most", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map((failed) => wait(failed, 2_500)), [2_500, 5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
  assert.deepEqual([0, 1, 2].map((failed) => wait(failed, 30_000)), [30_000, 60_000, 60_000]);
  assert.deepEqual([0, 1, 2, 3].map((failed) => wait(failed, 2_500, 10_000)), [2_500, 5_000, 10_000, 10_000]);
});

test("a coin that many want is asked for once, where it matters most", () => {
  const { fast, slow } = rank([{ mints: names(150) }, { mints: ["coin140", "other"] }, { mints: ["sol", "coin3"], slow: true }]);
  assert.deepEqual(fast.slice(0, 4), ["coin0", "coin140", "coin1", "other"]);
  assert.equal(fast.length, 100);
  assert.equal(slow.length, 52);
  assert.equal(new Set([...fast, ...slow]).size, 152);
  assert.ok(slow.includes("sol") && fast.includes("coin3") && !slow.includes("coin3"));
  const many = rank([{ mints: names(900) }]);
  assert.equal(many.fast.length + many.slow.length, 500);
});

/** Plays the page for some time. Every answer takes `takes` milliseconds. */
function play(mints: string[], seconds: number, takes: number, extra: string[] = []) {
  const asked = new Map<string, number>();
  const heard = new Map<string, number[]>();
  const back = new Map<string, number>();
  const calls: { at: number; lane: string; size: number }[] = [];
  const wanted = rank([{ mints }, { mints: extra, slow: true }]);
  for (let now = 1; now < seconds * 1_000; now += 500) {
    for (const lane of LANES) {
      if ((back.get(lane) ?? 0) > now) continue;
      const list = due(lane, wanted, asked, now);
      if (!list.length) continue;
      calls.push({ at: now, lane, size: list.length });
      back.set(lane, now + takes);
      for (const mint of list) {
        heard.set(mint, [...(heard.get(mint) ?? []), now]);
        asked.set(mint, now);
      }
    }
  }
  const gaps = (mint: string) => (heard.get(mint) ?? []).slice(1).map((at, i) => at - (heard.get(mint) ?? [])[i]);
  return { calls, heard, gaps };
}

test("the first hundred every four seconds, four hundred more in turn, and never more than a hundred at once", () => {
  const { calls, heard, gaps } = play(names(500), 120, 700);
  assert.equal(heard.size, 500);
  assert.ok(calls.every(({ size }) => size <= 100));
  for (const mint of names(100)) for (const gap of gaps(mint)) assert.ok(gap >= 4_000 && gap <= 5_000, `${mint} after ${gap}`);
  for (const mint of names(400, 100)) for (const gap of gaps(mint)) assert.ok(gap >= 8_000 && gap <= 20_000, `${mint} after ${gap}`);
  // One question in two seconds is all it takes.
  assert.ok(calls.length <= 70, `${calls.length} calls in two minutes`);
});

test("slow answers do not pile up", () => {
  const { calls, gaps } = play(names(500), 120, 9_000);
  for (const lane of LANES) {
    const times = calls.filter((call) => call.lane === lane).map(({ at }) => at);
    for (const [i, at] of times.slice(1).entries()) assert.ok(at - times[i] >= 9_000);
  }
  assert.ok(names(500).every((mint) => gaps(mint).every((gap) => gap <= 60_000)));
});

test("the price of SOL rides along and costs no question of its own", () => {
  const { calls, heard } = play(["coin0"], 60, 300, ["sol"]);
  assert.deepEqual(new Set(calls.map(({ lane }) => lane)), new Set(["new", "fast"]));
  assert.ok((heard.get("sol") ?? []).length >= 4);
});

test("a new coin is asked for at once, and alone", () => {
  const wanted = rank([{ mints: ["fresh", ...names(50)] }]);
  const asked = new Map(names(50).map((mint) => [mint, 1_000]));
  assert.deepEqual(due("new", wanted, asked, 1_500), ["fresh"]);
  assert.deepEqual(due("fast", wanted, asked, 1_500), []);
});

const trade = (n: number): Trade => ({ id: `${486_850_000 + n}000001000`, tx: "x", at: 1_000 * n, buy: true, usd: 1, sol: 1, amount: 1, price: 1, trader: "y" });
/** The trades from one number down to another. */
const pages = (from: number, to: number, next: string | null = "older"): Pages => ({ trades: Array.from({ length: from - to + 1 }, (_, i) => trade(from - i)), next });
const numbers = ({ trades }: Pages) => trades?.map(({ at }) => at / 1_000);
const EMPTY: Pages = { trades: null, next: null };

test("new trades go on top, and the old ones stay the same objects", () => {
  const had = join(EMPTY, pages(10, 1, "a"));
  const now = join(had, pages(13, 4, "b"));
  assert.deepEqual(numbers(now), [13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
  assert.equal(now.next, "a");
  assert.equal(now.trades?.[3], had.trades?.[0]);
  assert.equal(join(now, pages(13, 4, "b")), now);
});

test("a trade that was heard of late finds its place", () => {
  const had: Pages = { trades: [trade(5), trade(3)], next: null };
  assert.deepEqual(numbers(join(had, { trades: [trade(5), trade(4), trade(3)], next: null })), [5, 4, 3]);
});

test("if trades are missing between two pages, only the new ones count", () => {
  const had = pages(10, 1, "a");
  const came = pages(50, 41, "b");
  assert.equal(meet(had, came), false);
  assert.deepEqual(join(had, came), came);
  // One more page closes the hole.
  const more = extend(came, pages(40, 9, "c"));
  assert.equal(meet(had, more), true);
  const now = join(had, more);
  assert.equal(now.trades?.length, 50);
  assert.equal(now.next, "a");
  // A page without older ones holds all there are.
  assert.equal(meet(had, { ...came, next: null }), true);
});

test("a coin without a trade is empty and not unknown", () => {
  const none = join(EMPTY, { trades: [], next: null });
  assert.deepEqual(none, { trades: [], next: null });
  assert.deepEqual(numbers(join(none, pages(2, 1, null))), [2, 1]);
});

test("a thousand are kept, and then there is nothing older", () => {
  const full = join(pages(990, 1, "a"), pages(1_010, 981, "b"));
  assert.equal(full.trades?.length, KEPT);
  assert.deepEqual([full.trades?.[0].at, full.trades?.at(-1)?.at, full.next], [1_010_000, 11_000, null]);
  assert.equal(extend(pages(990, 1, "a"), pages(0, -29, "b")).next, null);
});

test("two real pages fit together", () => {
  const fixture = (name: string) => readTrades(JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8")));
  const [newer, older] = [fixture("trades"), fixture("trades-older")];
  const both = extend(newer, older);
  assert.equal(both.trades?.length, newer.trades.length + older.trades.length);
  assert.deepEqual(both.trades?.map(({ id }) => id), [...newer.trades, ...older.trades].map(({ id }) => id));
  assert.equal(both.next, older.next);
});
