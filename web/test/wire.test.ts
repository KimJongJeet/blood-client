import assert from "node:assert/strict";
import { after, test } from "node:test";
import { took } from "./clock.ts";
import { mute, type Page, site } from "./site.ts";

// What a page asks again and again is one question, and a page that nobody looks at asks for nothing.

type Wire = typeof import("../src/lib/wire.ts");
type Polled = typeof import("../src/lib/polled.ts");
const COIN = "8Nushf96rj4Sk9B1YkGP67mgfJpXrqp8gEyogQeepump";

const real = [globalThis.fetch, globalThis.document] as const;
after(() => {
  [globalThis.fetch, globalThis.document] = real;
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A window that can be put away, in front of a server that says `answer` to what stands in each question. */
function open(answer: (path: string) => unknown) {
  const { load } = site({});
  const watchers = new Set<() => void>();
  const view = { hidden: false, addEventListener: (_: string, watcher: () => void) => void watchers.add(watcher) };
  globalThis.document = view as unknown as Document;
  const asked: string[] = [];
  globalThis.fetch = (async (input: string) => {
    asked.push(input);
    const { pathname, searchParams } = new URL(input, "https://bloodclient.app");
    if (pathname !== "/api/now") return Response.json((await answer(input)) ?? "at last");
    return Response.json(await Promise.all(searchParams.getAll("q").map(async (path) => {
      const said = await answer(`/api/${path}`);
      return said === undefined ? [202, null] : [200, said];
    })));
  }) as typeof fetch;
  const hide = (hidden: boolean) => {
    view.hidden = hidden;
    for (const watcher of watchers) watcher();
  };
  return { load, asked, hide };
}
const told = async (answer: Promise<{ json: () => Promise<unknown> }>) => (await answer).json();

test("what is due at the same time is one question, and nothing is asked twice", async () => {
  const { load, asked } = open((path) => ({ path }));
  await took(async () => {
    const { wire } = await load<Wire>("lib/wire.ts");
    // The first question goes out by its own address, where the CDN may have the answer. Two who want to know the same ask once.
    assert.deepEqual(await Promise.all([told(wire("/api/fees")), told(wire("/api/fees")), told(wire("/api/coin"))]), [{ path: "/api/fees" }, { path: "/api/fees" }, { path: "/api/coin" }]);
    assert.deepEqual(asked.splice(0), ["/api/fees", "/api/coin"]);
    const [row, candles] = [`/api/market/of/${COIN},${COIN}`, `/api/candles/${COIN}?step=1m&count=7`];
    assert.deepEqual(await Promise.all([told(wire(row, 0)), told(wire(candles, 0)), told(wire(row, 0))]), [{ path: row }, { path: candles }, { path: row }]);
    assert.deepEqual(asked.splice(0), [`/api/now?q=candles/${COIN}?step=1m%26count=7&q=market/of/${COIN},${COIN}`]);
  });
});

test("what can wait goes along with the next question, and by itself if there is none", async () => {
  const { load, asked } = open((path) => path);
  await took(async () => {
    const { wire } = await load<Wire>("lib/wire.ts");
    const start = performance.now();
    // Nobody has asked for anything lately, so there is nothing to wait for.
    await wire("/api/coin", 4_000);
    assert.ok(performance.now() - start < 50);
    const calm = wire("/api/coin", 4_000);
    await sleep(1_000);
    assert.equal(asked.length, 1);
    await Promise.all([wire("/api/market/new", 0), calm]);
    assert.ok(performance.now() - start < 1_100);
    assert.deepEqual(asked.splice(0), ["/api/now?q=coin", "/api/now?q=coin&q=market/new"]);
    const alone = performance.now();
    await wire("/api/coin", 2_000);
    assert.equal(Math.round(performance.now() - alone), 2_000);
  });
});

test("much goes in several questions, whose addresses are not too long", async () => {
  const { load, asked } = open((path) => path);
  await took(async () => {
    const { wire, MOST, LONGEST } = await load<Wire>("lib/wire.ts");
    const few = Array.from({ length: 30 }, (_, i) => `/api/market/pools/${i}`);
    assert.deepEqual(await Promise.all(few.map((path) => told(wire(path, 0)))), few);
    assert.equal(asked.splice(0).length, Math.ceil(30 / MOST));
    const long = Array.from({ length: 9 }, (_, i) => `/api/market/of/${i}${COIN.repeat(32)}`);
    assert.deepEqual(await Promise.all(long.map((path) => told(wire(path, 0)))), long);
    assert.equal(asked.length, 3);
    assert.ok(asked.every((one) => one.length < LONGEST + 100));
  });
});

test("a page that nobody looks at asks for nothing, and asks at once when it is back", async () => {
  const { load, asked, hide } = open(() => 1);
  await took(async () => {
    const [{ wire }, { polled }] = [await load<Wire>("lib/wire.ts"), await load<Polled>("lib/polled.ts")];
    const store = polled<number>(1_000, 0, async () => {
      await wire("/api/live", 0);
      return (had) => had + 1;
    });
    const leave = store.watch("blocks", () => undefined);
    await sleep(3_500);
    assert.equal(asked.splice(0).length, 4);
    hide(true);
    // Somebody asks all the same, just when the page goes away.
    const late = wire("/api/coin", 0);
    await sleep(600_000);
    assert.deepEqual(asked, []);
    const back = performance.now();
    hide(false);
    await late;
    assert.ok(performance.now() - back < 50);
    assert.deepEqual(asked, ["/api/now?q=coin&q=live"]);
    leave();
    await sleep(60_000);
    assert.equal(asked.length, 1);
  });
});

test("an answer that is lost stops nothing", async () => {
  let line = true;
  const { load, asked } = open((path) => (line ? path : Promise.reject(new TypeError("Failed to fetch"))));
  await took(async () => {
    const [{ wire }, { polled }] = [await load<Wire>("lib/wire.ts"), await load<Polled>("lib/polled.ts")];
    const ask = (path: string) => async () => {
      await wire(path, 0);
      return (had: number) => had + 1;
    };
    const [trades, candles] = [polled<number>(1_500, 0, ask("/api/market/trades"), 10_000), polled<number>(2_500, 0, ask("/api/candles"), 10_000)];
    trades.watch("a", () => undefined);
    candles.watch("a", () => undefined);
    await sleep(100);
    assert.deepEqual([trades.get("a"), candles.get("a")], [1, 1]);
    line = false;
    await sleep(60_000);
    assert.deepEqual([trades.get("a"), candles.get("a")], [1, 1]);
    assert.ok(asked.length < 30, `${asked.length}`);
    line = true;
    await sleep(10_100);
    assert.ok(trades.get("a") > 1 && candles.get("a") > 1);
    // As often as before.
    const [had] = [trades.get("a")];
    await sleep(15_000);
    assert.equal(trades.get("a") - had, 10);
  });
});

test("an answer that never comes is given up", async () => {
  const { load } = open(() => 1);
  const never = globalThis.fetch;
  await took(async () => {
    const { wire } = await load<Wire>("lib/wire.ts");
    globalThis.fetch = ((_: string, init: RequestInit) => new Promise((_, fail) => init.signal!.addEventListener("abort", () => fail(init.signal!.reason)))) as typeof fetch;
    await assert.rejects(Promise.all([wire("/api/live", 0), wire("/api/coin", 0)]));
    globalThis.fetch = never;
    assert.equal(await told(wire("/api/live", 0)), 1);
  });
});

test("what the server still looks for comes later, and in the end by itself", async () => {
  const waits = new Set(["/api/pools"]);
  const { load, asked } = open((path) => (waits.has(path) ? undefined : path));
  await took(async () => {
    const { wire } = await load<Wire>("lib/wire.ts");
    const pools = told(wire("/api/pools", 0));
    assert.equal(await told(wire("/api/live", 0)), "/api/live");
    await sleep(1_000);
    waits.clear();
    void wire("/api/live", 0);
    assert.equal(await pools, "/api/pools");
    assert.deepEqual(asked.splice(0), ["/api/now?q=live&q=pools", "/api/now?q=live&q=pools"]);
    waits.add("/api/pools");
    const last = told(wire("/api/pools", 0));
    await sleep(60_000);
    assert.equal(await last, "at last");
    assert.deepEqual([asked.length, asked.at(-1)], [6, "/api/pools"]);
  });
});

test("whoever is in the greatest hurry sets the pace for all who look at the same", async () => {
  const { load } = open(() => 1);
  await took(async () => {
    const { polled } = await load<Polled>("lib/polled.ts");
    let asked = 0;
    const store = polled<number>(10_000, 0, async () => {
      asked++;
      return (had) => had + 1;
    });
    const during = async (seconds: number) => {
      const before = asked;
      await sleep(seconds * 1_000);
      return asked - before;
    };
    const calm = [store.watch("map", () => undefined, 60_000), store.watch("map", () => undefined, 60_000)];
    assert.equal(await during(130), 3);
    // Somebody opens the tab: at once, and then every ten seconds.
    const close = store.watch("map", () => undefined);
    assert.equal(await during(1), 1);
    assert.equal(await during(30), 3);
    close();
    assert.ok((await during(120)) <= 3);
    for (const leave of calm) leave();
    assert.equal(await during(600), 0);
  });
});

const trade = (n: number) => [n, String(n).replaceAll("0", "A").padStart(88, "1"), 1_798_600_000 + n, 1, 60, 0.001, 1_000, 0.06, COIN, 0, 0, 0];
const NODE: Record<string, Page> = {
  [`/market/trades/${COIN}`]: () => ({ at: 1_798_600_100, since: 1, sol: 60, whole: 0, trades: Array.from({ length: 100 }, (_, i) => trade(200 - i)) }),
  "/live": () => ({ slot: 7 }),
};

test("the server answers each part of a question by itself, in the order of the question", async () => {
  const { get } = site(NODE);
  const { status, body, headers } = await get("now", {}, `?q=live&q=market/trades/${COIN}/after/198&q=market/nothing&q=../../etc/passwd&q=${encodeURIComponent("//elsewhere.example/")}`);
  const [live, trades, ...others] = body as unknown as [number, { trades?: [number][]; slot?: number }][];
  assert.deepEqual([status, live], [200, [200, { slot: 7 }]]);
  assert.deepEqual(trades[1].trades!.map(([n]) => n), [200, 199, 198]);
  assert.deepEqual(others, [[400, null], [400, null], [400, null]]);
  assert.equal(headers.get("cache-control"), "no-store");
  const good = await get("now", {}, "?q=live");
  // An answer that is a second old may be handed out, but never one that is older.
  assert.equal(good.headers.get("cache-control"), "public, max-age=0, s-maxage=1");
  for (const search of ["", `?${"q=live&".repeat(13)}`]) assert.equal((await get("now", {}, search)).status, 400);
});

test("what changes slowly holds up nobody", async () => {
  const { timed } = site({ ...NODE, "/market/rpc/fees": mute });
  const slow = await timed("now", {}, "?q=fees&q=live");
  assert.deepEqual(slow.body, [[202, null], [200, { slot: 7 }]]);
  assert.ok(slow.ms <= 260, `${slow.ms}`);
  // By itself it takes its time.
  const alone = await timed("now", {}, "?q=tokens");
  assert.equal((alone.body as unknown as [number][])[0][0], 200);
});
