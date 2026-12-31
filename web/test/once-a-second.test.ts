import assert from "node:assert/strict";
import { after, test } from "node:test";
import { joinLaunches, type Launch, type LaunchPage } from "../src/lib/launch.ts";
import type { List, ListPage } from "../src/lib/list.ts";
import { join, meet, type Pages } from "../src/lib/market-plan.ts";
import { type Page, site } from "./site.ts";

// What a page asks for every second or two. Everybody gets the same small answer out of the CDN, so no server stays open for anybody.

const real = [globalThis.fetch, Date.now, performance.now.bind(performance)] as const;
after(() => {
  [globalThis.fetch, Date.now, performance.now] = real;
});

const [COIN, ME, NOW] = ["8Nushf96rj4Sk9B1YkGP67mgfJpXrqp8gEyogQeepump", "83astBRguLMdt2h5U1Tpdq5tjFoJ6noeGwaY3mDLVcri", 1_798_600_000];
/** Moves both clocks on by so many seconds. */
const pass = (seconds: number) => {
  Date.now = () => real[1]() + seconds * 1_000;
  performance.now = () => real[2]() + seconds * 1_000;
};

/** A site with a browser in front of it. `wanted` is what the browser has asked for. */
function browser(pages: Record<string, Page>) {
  const home = site(pages);
  const node = globalThis.fetch;
  const wanted: string[] = [];
  globalThis.fetch = (async (input, init) => {
    if (!String(input).startsWith("/api/")) return node(input, init);
    wanted.push(String(input));
    const { pathname, search } = new URL(String(input), "https://bloodclient.app");
    const [, , route, ...path] = pathname.split("/");
    return route === "market" ? home.open("market/[...path]", { path }, search) : home.open(route, {}, search);
  }) as typeof fetch;
  return { ...home, wanted };
}

const trade = (n: number, at: number) => [n, String(n).replaceAll("0", "A").padStart(88, "1"), at, 1, 60, 0.001, 1_000, 0.06, ME, 0, 0, 0];

test("the page of a coin asks for the trades after its last one, and none is ever missing", async () => {
  const page = `/market/trades/${COIN}`;
  let [at, trades] = [NOW, Array.from({ length: 100 }, (_, i) => trade(1_000 - i, NOW - 60 - i))];
  const { load, get, wanted } = browser({ [page]: () => ({ at, since: 1, sol: 60, whole: 0, trades: trades.slice(0, 100) }) });
  const { newest } = await load<typeof import("../src/lib/trades.ts")>("lib/trades.ts");
  let had: Pages = { trades: null, next: null };
  const look = async () => {
    const came = await newest(COIN, had);
    had = join(had, came);
    return came.trades!.map(({ id }) => Number(id));
  };
  const down = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => from - i);
  assert.deepEqual(await look(), down(1_000, 901));

  // Two trades in the next seconds: those, and the one before them.
  pass(3);
  at += 3;
  trades = [trade(1_002, NOW + 2), trade(1_001, NOW + 1), ...trades];
  assert.deepEqual(await look(), [1_002, 1_001, 1_000]);
  // Nothing at all since then.
  pass(33);
  at += 30;
  assert.deepEqual(await look(), [1_002]);
  assert.equal(had.trades!.length, 102);

  // The window was hidden for a while.
  pass(93);
  at += 60;
  trades = [...Array.from({ length: 50 }, (_, i) => trade(1_052 - i, at - i)), ...trades];
  assert.deepEqual(await look(), down(1_052, 1_002));
  assert.deepEqual(had.trades!.map(({ id }) => Number(id)), down(1_052, 901));
  const after = (id: number) => `/api/now?q=market/trades/${COIN}/after/${id}`;
  assert.deepEqual(wanted, [`/api${page}`, after(1_000), after(1_002), after(1_002)]);

  // It was hidden for so long that the newest page does not reach back to those that are here. Then the page before it is asked for.
  pass(1_000);
  at += 900;
  trades = [...Array.from({ length: 130 }, (_, i) => trade(1_182 - i, at - i)), ...trades];
  const came = await newest(COIN, had);
  assert.deepEqual([came.trades!.length, came.next, meet(had, came)], [100, "1083", false]);

  const answer = (...path: string[]) => get("market/[...path]", { path: ["trades", COIN, ...path] });
  const { status, headers } = await answer("after", "1182");
  assert.deepEqual([status, headers.get("cache-control")], [200, "public, max-age=0, s-maxage=1, stale-if-error=600"]);
  // Another server was a moment ahead of this one.
  assert.deepEqual((await answer("after", "1190")).body.trades, trades.slice(0, 1));
  // So asks a window that was opened before there was an "after".
  assert.equal(((await answer("last")).body.trades as unknown[]).length, 100);
});

const mint = (n: number) => `${String(n).replaceAll("0", "A")}Coin`.padEnd(44, "1");
/** The coin number `n`, made in the slot of that number, with so many transactions in the last three seconds. */
const coin = (n: number, named = 1): Launch => [n, NOW * 1_000 + n * 400, 5, mint(n), ME, null, `Coin ${n}`, `C${n}`, named, [named]];
const coins = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => coin(from - i));

test("the screener asks for all of its coins once, and from then on only for what is new, prices and pictures too", async () => {
  let all = coins(1_000, 701);
  const span = [5, 3, 1, 30, 9, 2, 1, 1];
  const row = (n: number) => [mint(n), `Coin ${n}`, `C${n}`, NOW, 0.0001 * n, 0.000001 * n, 1e9, 900, 7, 12, 0, 1, 40, 0, null, 0, ME, 1, 0, 0, NOW + (n > 1_000 ? 9 : 0), span, span, span, span, span, 1, 1, 0, 0, 0];
  const told = (rows: unknown[][]) => ({ at: Math.floor(Date.now() / 1_000), since: 1, sol: 60, rows });
  const picture = `<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><rect width="9" height="9" fill="red"/></svg>`;
  const { load, open, wanted, asked } = browser({
    "/coins": () => ({ at: Date.now(), coins: all }),
    "/market/pads": () => ({ at: Date.now() / 1_000, coins: [] }),
    "/market/new": () => told(all.slice(0, 150).map(([n]) => row(n))),
    "/market/of/*": () => told(all.slice(150).map(([n]) => row(n))),
    "/market/state": () => ({ coins: 147_716 }),
    "/market/about/*": () => ({ mint: mint(1), name: "Coin", symbol: "C", uri: "https://coins.example/file" }),
    "https://coins.example/file": () => ({ image: "https://coins.example/picture" }),
    "https://coins.example/picture": () => new Response(picture),
  });
  const { nextLaunches } = await load<typeof import("../src/lib/launches.ts")>("lib/launches.ts");
  let had: List | null = null;
  for (let turn = 0; turn < 4; turn++) {
    pass(200 + turn * 2);
    if (turn) all = [coin(1_000 + turn), ...all];
    had = (await nextLaunches(had))();
    assert.equal(had.coins[0][3], mint(1_000 + turn));
    assert.equal(had.rows.get(mint(1_000 + turn))?.[4], Number((0.0001 * (1_000 + turn)).toPrecision(4)));
  }
  assert.deepEqual([wanted[0], wanted.length], ["/api/list", 4]);
  assert.ok(wanted.slice(1).every((one) => /^\/api\/now\?q=list\?next=\w{4}\.\d+%26time=1h$/.test(one)), wanted.join("\n"));
  assert.deepEqual([had!.followed, had!.lacks], [147_716, false]);
  assert.deepEqual([...had!.came], [mint(1_003), mint(1_002), mint(1_001)]);
  // The hundred newest, and the busiest of the others.
  assert.ok(had!.coins.length >= 160 + 3, `${had!.coins.length}`);
  assert.equal(asked.get("/coins"), 4);

  // Whoever sees them come gets the picture of a coin as soon as it is drawn, and never twice.
  const list = async (search: string) => (await (await open("list", {}, search)).json()) as ListPage;
  let [next, size] = [had!.next, 0];
  const brought: string[] = [];
  for (let turn = 0; !brought.includes(mint(1_004)); turn++) {
    assert.ok(turn < 100, "the picture never came");
    await new Promise((later) => setTimeout(later, 30));
    pass(220 + turn * 2);
    if (!turn) all = [coin(1_004), ...all];
    assert.equal((await list(`?next=${next}&time=1h`)).faces, undefined);
    const page = await list(`?next=${next}&time=1h&faces`);
    for (const [one, face] of Object.entries(page.faces ?? {})) {
      assert.match(String(face), /^data:image\/png;base64,/);
      brought.push(one);
    }
    [next, size] = [page.next, page.size];
  }
  assert.ok(brought.includes(mint(1_003)));
  assert.equal(new Set(brought).size, brought.length);
  const answer = await open("list", {}, "");
  assert.equal(answer.headers.get("cache-control"), "public, max-age=0, s-maxage=2, stale-while-revalidate=30, stale-if-error=600");
  // One that was busy leaves the list 45 seconds later, so how many there are depends on how long the picture took.
  assert.equal(((await answer.json()) as ListPage).size, size);
  assert.ok(size >= 160 + 3 && size <= had!.there.size + 1, `${size}`);

  // So asks a window that was opened before there was `/api/list`.

  const page = await open("coins", {}, "?newest");
  assert.equal(page.headers.get("cache-control"), "public, max-age=0, s-maxage=1, stale-while-revalidate=10, stale-if-error=60");
  const text = await page.text();
  assert.equal((JSON.parse(text) as LaunchPage).newest.length, 12);
  assert.ok(text.length < 2_000, `${text.length}`);
});

test("a page out of the cache that is older than the last one takes nothing back", () => {
  const page = (at: number, newest: Launch[], busiest: Launch[] = []): LaunchPage => ({ at, minute: newest.length, late: 5, newest, busiest });
  const first = page(9_000, coins(50, 41), [coin(9, 30), coin(3, 80)]);
  let had = joinLaunches(null, first, true, 1);
  had = joinLaunches(had, page(10_000, [coin(52), coin(51), coin(50, 7), ...coins(49, 47)]), false, 2);
  const slots = () => had.coins.map(([slot]) => slot);
  assert.deepEqual(slots(), [52, 51, 50, 49, 48, 47, 46, 45, 44, 43, 42, 41, 9, 3]);
  const before = had;
  had = joinLaunches(had, first, true, 3);
  assert.deepEqual([slots(), had.at, had.got, had.minute], [before.coins.map(([slot]) => slot), 10_000, 2, 6]);
  assert.equal(had.coins[2][8], 7);
  assert.deepEqual([...had.came], [mint(52), mint(51)]);

  // The network went on without the block of the coin 52, and nobody buys the coin 9 any more.
  had = joinLaunches(had, page(18_000, [...coins(55, 53), ...coins(51, 48)], [coin(3, 90)]), true, 4);
  assert.deepEqual([slots(), had.at], [[55, 54, 53, 51, 50, 49, 48, 47, 46, 45, 44, 43, 42, 41, 9, 3], 18_000]);
  assert.deepEqual(had.coins.find(([slot]) => slot === 9)![9], [30, 0, 0, 0]);
});

test("however many streams are open on a server, it asks the node once in a beat", async () => {
  const block = [500, 499, NOW, 1, 10, 10, 9, 5, 0, 1, 0, 0];
  const { open, asked } = site({ "/market/rpc/stream": () => ({ slot: 501, at: NOW, sol: 60, blocks: [[501, 500, ...block.slice(2)], block], swaps: [], spoofs: [], fundings: [] }) });
  const heard = await Promise.all(["", "", "&since=500"].map(async (since) => {
    const reader = (await open("stream", {}, `?channels=blocks${since}`)).body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (!text.includes('"slot":501')) text += (await reader.read()).value;
    await reader.cancel();
    return [...text.matchAll(/^id: blk-(\d+)$/gm)].map(([, slot]) => Number(slot));
  }));
  assert.deepEqual(heard, [[500, 501], [500, 501], [501]]);
  assert.equal(asked.get("/market/rpc/stream"), 1);
});
