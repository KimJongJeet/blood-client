import assert from "node:assert/strict";
import { test } from "node:test";
import type { Launch } from "../src/lib/launch.ts";
import { type Book, joinList, type List, type ListPage, note, type Read, tell } from "../src/lib/list.ts";

// The screener hears all of its list once, and from then on only what is new. What stands in a browser has to be what the server has.

const START = 1_798_600_000_000;
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Numbers that look like chance and are the same every time. */
let seed = 7;
const chance = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
const address = () => Array.from({ length: 44 }, () => LETTERS[chance(LETTERS.length)]).join("");
const MAKER = address();

type Coin = { slot: number; made: number; mint: string; pad: number; trades: number[]; price: number };
/** A node and an engine that follow some coins. Times are milliseconds since the start. */
function world() {
  const coins: Coin[] = [];
  const make = (at: number, pad = 0, mint = address()) => {
    const coin = { slot: Math.floor(at / 400) + 1_000, made: at, mint, pad, trades: [at], price: 1e-6 * (1 + chance(50)) };
    coins.push(coin);
    return coin;
  };
  const trade = (coin: Coin, at: number) => {
    coin.trades.push(at);
    coin.price *= 1 + (chance(41) - 19) / 100;
  };
  const span = (coin: Coin, at: number, lasts: number) => {
    const n = coin.trades.filter((one) => one > at - lasts).length;
    return [n * 1.23456, n, n >> 1, n * 12.3456, n * 7.891, n, 1, 1];
  };
  const row = (coin: Coin, at: number) => [
    coin.mint, `Coin ${coin.slot}`, `C${coin.slot}`, Math.floor((START + coin.made) / 1000), coin.price * 60, coin.price, 1e9, 1_234.5678, coin.trades.length, 12.3456, 0, 1.5, 33.333, 0, null, 0,
    MAKER, 3, 1, 0, Math.floor((START + coin.trades.at(-1)!) / 1000), span(coin, at, 60_000), span(coin, at, 300_000), span(coin, at, 3_600_000), span(coin, at, 21_600_000), span(coin, at, 86_400_000), 1, 2, 0, 0, coin.pad,
  ];
  const launch = (coin: Coin, at: number): Launch => {
    const last = Math.floor((START + at) / 3_000);
    const bars = Array.from({ length: 40 }, (_, i) => coin.trades.filter((one) => Math.floor((START + one) / 3_000) === last - 39 + i).length);
    const first = bars.findIndex((n) => n > 0);
    return [coin.slot, START + coin.made, 5, coin.mint, MAKER, "SOL", `Coin ${coin.slot}`, `C${coin.slot}`, coin.trades.length, first < 0 ? [] : bars.slice(first), 2, ...(coin.pad ? [coin.pad] : [])] as unknown as Launch;
  };
  /** The node hands out the newest and those with the most transactions, and the engine rows of all. */
  const read = (at: number): Read => ({
    at: START + at, minute: 1, late: 5, told: Math.floor((START + at) / 1000), since: 1_798_000_000, sol: 60, followed: 147_000, links: {}, unread: {},
    coins: coins.map((coin) => launch(coin, at)), rows: new Map(coins.map((coin) => [coin.mint, row(coin, at)])),
  });
  return { coins, make, trade, read };
}

const sent = (page: ListPage): ListPage => JSON.parse(JSON.stringify(page));
/** Everything that the server's list says has to stand in the browser, and figures as exactly as the table shows them. */
function same(list: List, book: Book, frame: 22 | 23 | 24 | 25 = 23) {
  assert.equal(list.lacks, false);
  assert.deepEqual([...list.there].sort(), book.now.coins.map((coin) => coin[3]).sort());
  const here = new Map(list.coins.map((coin) => [coin[3], coin]));
  for (const coin of book.now.coins) {
    const [mint, named, bars] = [coin[3], coin[8], coin[9]];
    assert.deepEqual([here.get(mint)?.[7], here.get(mint)?.[8], here.get(mint)?.[9]], [coin[7], named, bars]);
    const [its, mine] = [book.now.rows.get(mint)!, list.rows.get(mint)!];
    assert.ok(Math.abs((mine[4] as number) / (its[4] as number) - 1) < 1e-3, `${mine[4]} is not ${its[4]}`);
    assert.deepEqual([mine[8], (mine[frame] as number[])[1]], [its[8], (its[frame] as number[])[1]]);
  }
}

test("a browser that hears only what is new has the same list as the server", () => {
  const { coins, make, trade, read } = world();
  for (let i = 0; i < 260; i++) make(-600_000 + i * 2_000, i % 5 ? 0 : 1);
  let [book, list]: [Book | null, List | null] = [null, null];
  let [whole, news] = [0, 0];
  for (let turn = 0; turn < 60; turn++) {
    const at = turn * 1_500;
    if (turn % 2) make(at - 200);
    for (let i = 0; i < 25; i++) trade(coins[coins.length - 1 - chance(150)], at - chance(1_000));
    book = note(book, read(at), "aaaa");
    const page = sent(tell(book, list?.next ?? null, "1h"));
    assert.equal(!!page.all, !turn);
    if (turn) news += JSON.stringify(page).length;
    else whole = JSON.stringify(page).length;
    const before = list as List | null;
    ({ list } = joinList(list, page, "1h", turn));
    // Rows of coins that nobody trades may be a quarter of a minute old, and here they do not change.
    same(list, book);
    if (before) assert.deepEqual([...list.came].filter((mint) => !before.came.has(mint)), book.now.coins.map((coin) => coin[3]).filter((mint) => !before.coins.some((coin) => coin[3] === mint)));
  }
  assert.ok(news / 59 < whole / 8, `${Math.round(news / 59)} letters instead of ${whole}`);
  // Nothing new at all.
  const quiet = sent(tell(book!, list!.next, "1h"));
  assert.deepEqual([quiet.coins, quiet.rows, quiet.news, quiet.left], [[], [], [], undefined]);
});

test("two servers of the site that answer in turn do not mislead anybody", () => {
  const { coins, make, trade, read } = world();
  for (let i = 0; i < 260; i++) make(-600_000 + i * 2_000, i % 5 ? 0 : 2);
  const books: (Book | null)[] = [null, null];
  let list: List | null = null;
  let whole = 0;
  for (let turn = 0; turn < 80; turn++) {
    const at = turn * 1_500;
    if (turn % 3 === 0) make(at - 100);
    for (let i = 0; i < 30; i++) trade(coins[coins.length - 1 - chance(220)], at - chance(1_000));
    const which = turn < 8 || chance(2) ? 0 : 1;
    books[which] = note(books[which], read(at), which ? "bbbb" : "aaaa");
    const page = sent(tell(books[which]!, list?.next ?? null, "1h"));
    if (page.all) whole++;
    ({ list } = joinList(list, page, "1h", turn));
    if (list.lacks) {
      ({ list } = joinList(list, sent(tell(books[which]!, null, "1h")), "1h", turn));
      whole++;
    }
    same(list, books[which]!);
  }
  assert.ok(whole < 12, `${whole} times all of it`);
});

test("another stretch of time comes for all coins at once", () => {
  const { make, trade, read } = world();
  const all = Array.from({ length: 120 }, (_, i) => make(-7_000_000 + i * 50_000));
  let book = note(null, read(0), "aaaa");
  let { list } = joinList(null, sent(tell(book, null, "1h")), "1h", 0);
  for (const coin of all.slice(0, 40)) trade(coin, 900);
  book = note(book, read(1_500), "aaaa");
  ({ list } = joinList(list, sent(tell(book, list.next, "5m", true)), "5m", 1));
  same(list, book, 22);
});

test("coins whose addresses begin in the same way are not taken for each other", () => {
  const { make, trade, read } = world();
  const [one, other] = [make(-9_000, 0, `Twins77${"A".repeat(37)}`), make(-8_000, 0, `Twins77${"B".repeat(37)}`)];
  let book = note(null, read(0), "aaaa");
  let { list } = joinList(null, sent(tell(book, null, "1h")), "1h", 0);
  for (const turn of [1, 2, 3, 4]) {
    trade(turn % 2 ? one : other, turn * 1_500 - 100);
    book = note(book, read(turn * 1_500), "aaaa");
    ({ list } = joinList(list, sent(tell(book, list.next, "1h")), "1h", turn));
    same(list, book);
  }
});

test("an answer that is older than the last takes nothing back, and one after a long silence says everything", () => {
  const { make, trade, read } = world();
  const coin = make(-9_000);
  let book = note(null, read(0), "aaaa");
  const old = sent(tell(book, null, "1h"));
  let { list } = joinList(null, old, "1h", 0);
  trade(coin, 1_000);
  book = note(book, read(1_500), "aaaa");
  ({ list } = joinList(list, sent(tell(book, list.next, "1h")), "1h", 1));
  assert.equal(joinList(list, old, "1h", 2).list, list);
  assert.equal(list.coins[0][8], 2);
  book = note(book, read(200_000), "aaaa");
  assert.equal(tell(book, list.next, "1h").all, true);
  // A server that has only just begun cannot know what somebody else has said.
  assert.equal(tell(note(null, read(200_000), "bbbb"), `aaaa.${START + 199_000}`, "1h").all, true);
  assert.equal(tell(book, "nonsense", "1h").all, true);
});

test("what the network went on without is gone, and a coin that was busy a moment ago stays for a while", () => {
  const { coins, make, trade, read } = world();
  for (let i = 0; i < 300; i++) make(-900_000 + i * 2_000);
  const busy = coins[10];
  for (let i = 0; i < 50; i++) trade(busy, -2_000);
  let book = note(null, read(0), "aaaa");
  let { list } = joinList(null, sent(tell(book, null, "1h")), "1h", 0);
  assert.ok(list.there.has(busy.mint));
  const lost = coins.splice(-3, 1)[0];
  busy.trades = [-900_000];
  book = note(book, read(30_000), "aaaa");
  ({ list } = joinList(list, sent(tell(book, list.next, "1h")), "1h", 1));
  assert.ok(!list.coins.some((coin) => coin[3] === lost.mint));
  assert.ok(list.there.has(busy.mint));
  book = note(book, read(60_000), "aaaa");
  ({ list } = joinList(list, sent(tell(book, list.next, "1h")), "1h", 2));
  // It is on no list any more, and whoever has it keeps it.
  assert.ok(!list.there.has(busy.mint) && list.coins.some((coin) => coin[3] === busy.mint));
});
