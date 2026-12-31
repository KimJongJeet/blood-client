import assert from "node:assert/strict";
import { after, test } from "node:test";
import { type Page, site } from "./site.ts";

// Where the makers of coins can be found stands beside the rows of a list, so no page has to ask for it coin by coin.

const real = [globalThis.fetch, Date.now] as const;
after(() => {
  [globalThis.fetch, Date.now] = real;
});

const NOW = 1_798_600_000;
const mint = (n: number) => `${"ABCDEFGH"[n]}Coin`.padEnd(40, "z") + "pump";
const row = (n: number) => [mint(n), `Coin ${n}`, `C${n}`, NOW, 0.001, 0.00001, 1e9, 500, 3, 20, 1, 0, 5, 0, null, null, mint(7), 1, 0, 0, NOW, [], [], [], [], [], NOW, 5, 0, 0, 0];
const list = (...numbers: number[]): Page => () => ({ at: NOW, since: 1, sol: 60, rows: numbers.map(row) });
/** What the maker of coin number `n` wrote beside it. */
const wrote = (n: number, what: object): Record<string, Page> => ({
  [`/market/about/${mint(n)}`]: () => ({ mint: mint(n), name: `Coin ${n}`, symbol: `C${n}`, uri: `https://arweave.net/${"a".repeat(42)}${n}` }),
  [`https://arweave.net/${"a".repeat(42)}${n}`]: () => ({ name: `Coin ${n}`, ...what }),
});
const breath = () => new Promise((resolve) => setTimeout(resolve, 30));
type Said = { links?: Record<string, { site: string | null; x: string | null }> };

test("the links of all coins of a list come with it, a moment after the coins, and nobody is asked twice", async () => {
  const { get, asked } = site({ "/market/new": list(1, 2, 3), ...wrote(1, { twitter: "https://x.com/one", website: "https://one.com" }), ...wrote(2, { telegram: "https://t.me/two" }), ...wrote(3, {}) });
  const look = async () => (await get("market/[...path]", { path: ["new"] })).body as Said;
  assert.equal((await look()).links, undefined);
  await breath();
  const { links } = await look();
  assert.deepEqual(Object.keys(links!), [mint(1), mint(2)]);
  assert.deepEqual([links![mint(1)].x, links![mint(1)].site], ["https://x.com/one", "https://one.com/"]);
  await look();
  await breath();
  for (const n of [1, 2, 3]) assert.equal(asked.get(`/market/about/${mint(n)}`), 1);
});

test("a maker's page that does not answer holds nobody up, and is asked again after a minute", async () => {
  let well = false;
  const pages = wrote(1, { twitter: "https://x.com/one" });
  const file = Object.keys(pages)[1];
  const { get, asked } = site({ "/market/new": list(1), ...pages, [file]: () => (well ? { twitter: "https://x.com/one" } : new Response("", { status: 500 })) });
  const look = async () => (await get("market/[...path]", { path: ["new"] })).body as Said;
  await look();
  await breath();
  const tries = asked.get(file);
  assert.equal((await look()).links, undefined);
  await breath();
  assert.equal(asked.get(file), tries);
  well = true;
  Date.now = () => real[1]() + 61_000;
  await look();
  await breath();
  assert.equal((await look()).links![mint(1)].x, "https://x.com/one");
});

const file = (n: number) => `https://arweave.net/${"a".repeat(42)}${n}`;
const [HOUR, DAY] = [3_600_000, 86_400_000];
const listed = async ({ get }: ReturnType<typeof site>) => {
  await get("market/[...path]", { path: ["new"] });
  await breath();
  return ((await get("market/[...path]", { path: ["new"] })).body as Said).links?.[mint(1)]?.x;
};

test("what a maker wrote is asked for once, for all servers of the site and for all that need it, and a publication asks nobody again", async () => {
  const picture = "https://pictures.example.com/one.png";
  const pages = { "/market/new": list(1), ...wrote(1, { twitter: "https://x.com/one", image: picture }) };
  const first = site(pages);
  assert.equal(await listed(first), "https://x.com/one");
  assert.equal(first.asked.get(file(1)), 1);
  const second = site(pages, true);
  assert.equal(await listed(second), "https://x.com/one");
  const { status, body } = await second.get("about/[mint]", { mint: mint(1) });
  assert.deepEqual([status, (body.links as { x: string }).x], [200, "https://x.com/one"]);
  await second.open("coin-image/[mint]", { mint: mint(1) });
  assert.ok(second.asked.get(picture));
  assert.equal(second.asked.get(file(1)), undefined);
});

test("a file that nobody hands out any more takes nothing away", async () => {
  const start = real[1]();
  Date.now = () => start;
  const pages = { "/market/new": list(1), ...wrote(1, { twitter: "https://x.com/one", description: "The first one." }) };
  assert.equal(await listed(site(pages)), "https://x.com/one");
  // Another server, two days later. It asks again, and hears nothing.
  Date.now = () => start + 2 * DAY;
  const later = site({ ...pages, [file(1)]: () => new Response("", { status: 429 }) }, true);
  assert.equal(await listed(later), "https://x.com/one");
  const known = await later.get("about/[mint]", { mint: mint(1) });
  assert.deepEqual([known.status, known.body.description], [200, "The first one."]);
  assert.ok(later.asked.get(file(1))! >= 1);
  // Not even if the file is forgotten where all servers keep it.
  Date.now = () => start + 2 * DAY + 7 * HOUR;
  Object.assign(globalThis, { inCommon: new Map() });
  assert.equal(await listed(later), "https://x.com/one");
});

test("what cannot be read is no answer, so the servers in front of the site keep the last good one", async () => {
  const pages = wrote(1, { twitter: "https://x.com/one" });
  const about = (home: ReturnType<typeof site>) => home.get("about/[mint]", { mint: mint(1) });
  const good = await about(site(pages));
  assert.deepEqual([good.status, good.headers.get("cache-control")], [200, "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400, stale-if-error=604800"]);
  for (const answer of [() => new Response("", { status: 429 }), () => new Response("<html>Too many requests</html>")]) {
    const { status, headers } = await about(site({ ...pages, [file(1)]: answer }));
    assert.deepEqual([status, headers.get("cache-control")], [503, "no-store"]);
  }
  // Nobody knows the coin, because nobody answers at all.
  assert.equal((await about(site({}))).status, 503);
});

test("the browser takes the links from the rows, and lets nothing in that is no web page", async () => {
  const home = site({});
  const { ourCoins } = await home.load<typeof import("../src/lib/ours.ts")>("lib/ours.ts");
  const wanted: string[] = [];
  const links = { [mint(1)]: { site: "javascript:alert(1)", x: "https://x.com/one", telegram: null }, [mint(2)]: { site: "https://me:secret@two.com", x: 7 }, [mint(6)]: { x: "https://x.com/nobody" } };
  globalThis.fetch = (async (path) => {
    wanted.push(String(path));
    return Response.json({ at: NOW, since: 1, sol: 60, rows: [row(1), row(2)], links });
  }) as typeof fetch;
  const said = await ourCoins("new");
  assert.deepEqual(said!.coins.map(({ market }) => market.links), [{ site: null, x: "https://x.com/one", telegram: null, discord: null }, { site: null, x: null, telegram: null }]);
  assert.deepEqual(wanted, ["/api/market/new"]);
});
