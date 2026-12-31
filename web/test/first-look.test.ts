import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { FirstLook } from "../src/lib/brought.ts";
import { took } from "./clock.ts";
import { mute, type Page, site } from "./site.ts";

// What the page of a coin asks for first comes along with the page. Its scripts find it there and do not ask again.

const COIN = "8Nushf96rj4Sk9B1YkGP67mgfJpXrqp8gEyogQeepump";
const HOUR = 3_600;
const now = () => Math.floor(Date.now() / 1000);

const real = [globalThis.fetch, globalThis.document] as const;
afterEach(() => {
  [globalThis.fetch, globalThis.document] = real;
});

/** The engine's row of a coin that is so many seconds old. */
const row = (old: number | null, supply: number | null = 1e9) => {
  const one: unknown[] = [COIN, "Meow", "MEOW", old === null ? null : now() - old, 0.00002, 1e-7, supply, 5_000, 40, 12, 0, 3, 0.3];
  return Object.assign(Array.from({ length: 31 }, () => null as unknown), one);
};
const rowsOf = (one: unknown[]): Page => () => ({ at: now(), since: now() - 9 * HOUR, sol: 200, rows: [one] });
const candle = [now() - 60, 1, 2, 1, 2, 5, 1, 2, 1, 2, 5];
const engine = (one: unknown[]): Record<string, Page> => ({
  "/market/of/*": rowsOf(one),
  "/market/candles/*": () => ({ at: now(), sol: 200, supply: 1e9, whole: 1, candles: [candle], rows: [candle] }),
  "/market/trades/*": () => ({ at: now(), whole: 1, trades: [] }),
});

type Server = { firstLook: (mint: string) => FirstLook };
type Wire = typeof import("../src/lib/wire.ts");
type Browser = Pick<Wire, "wire" | "ahead"> & { bring: typeof import("../src/lib/brought.ts").bring };

const look = async (pages: Record<string, Page>) => {
  const home = site(pages);
  const { firstLook } = await home.load<Server>("lib/first-look.ts");
  return { asked: home.asked, first: firstLook(COIN) };
};
/** The page in a browser. `asked` is what it asks our server for itself. */
async function browser(): Promise<Browser & { asked: string[] }> {
  const { load } = site({});
  const asked: string[] = [];
  globalThis.document = { hidden: false, addEventListener: () => undefined } as unknown as Document;
  globalThis.fetch = (async (input: string) => {
    // The server that was here before may still be busy with something of its own.
    if (input.startsWith("/")) asked.push(input);
    return Response.json("asked");
  }) as typeof fetch;
  const [{ wire, ahead }, { bring }] = await Promise.all([load<Wire>("lib/wire.ts"), load<Browser>("lib/brought.ts")]);
  return { wire, ahead, bring, asked };
}
const told = async (answer: Promise<{ json: () => Promise<unknown> }>) => (await answer).json();

test("the coin, its trades and the candles for its age come along with the page, and the page asks for none of them", async () => {
  for (const [old, step] of [[300, "1s"], [1_200, "15s"], [5 * HOUR, "1m"], [300 * HOUR, "15m"], [900 * HOUR, "15m"]] as const) {
    const { first } = await look(engine(row(old)));
    const [said, trades, candles] = await Promise.all([first.row, first.trades, first.candles]);
    if (!said || !trades || !candles) return assert.fail("Something has not come along");
    assert.ok(said.includes(COIN) && trades.includes("trades"));
    assert.equal(candles[0], `/api/candles/${COIN}?step=${step}&count=500&what=cap&unit=usd`);
    const { wire, bring, asked } = await browser();
    bring(COIN, first);
    await Promise.resolve();
    assert.deepEqual(await told(wire(`/api/market/of/${COIN}`)), JSON.parse(said));
    assert.deepEqual(await told(wire(`/api/market/trades/${COIN}`)), JSON.parse(trades));
    assert.deepEqual(await told(wire(candles[0])), JSON.parse(candles[1]));
    assert.deepEqual(asked, []);
  }
});

test("nobody asks for candles that are still on their way once the coin is here", async () => {
  const { first } = await look(engine(row(5 * HOUR)));
  const [said, candles] = await Promise.all([first.row, first.candles]);
  if (!said || !candles) return assert.fail("Something has not come along");
  const { wire, bring, asked } = await browser();
  await took(async () => {
    const later = new Promise<typeof candles>((give) => setTimeout(give, 900, candles));
    bring(COIN, { row: Promise.resolve(said), trades: Promise.resolve(null), candles: later });
    await told(wire(`/api/market/of/${COIN}`));
    assert.deepEqual(await told(wire(candles[0])), JSON.parse(candles[1]));
    // Somebody who has chosen another step does not wait for these.
    assert.equal(await told(wire(candles[0].replace("step=1m", "step=5m"))), "asked");
    assert.deepEqual(asked, [candles[0].replace("step=1m", "step=5m")]);
  });
});

test("a coin without a market cap has candles of its price, and one that nobody knows has none", async () => {
  const bare = await (await look(engine(row(5 * HOUR, null)))).first.candles;
  assert.match(bare?.[0] ?? "", /what=price/);
  const gone = await look({ ...engine(row(60)), "/market/of/*": () => ({ at: now(), since: 0, sol: 200, rows: [] }) });
  assert.equal(await gone.first.candles, null);
  assert.equal(gone.asked.get(`/market/candles/${COIN}/60/500`), undefined);
});

test("what our server could not tell the page asks for itself", async () => {
  const { first } = await look({});
  assert.deepEqual(await Promise.all([first.row, first.trades, first.candles]), [null, null, null]);
  const { wire, bring, asked } = await browser();
  bring(COIN, first);
  assert.equal(await told(wire(`/api/market/of/${COIN}`)), "asked");
  assert.deepEqual(asked, [`/api/market/of/${COIN}`]);
});

test("what came along is for the first who asks and for a few seconds, and nobody waits long for the rest of the page", async () => {
  const { wire, bring, asked } = await browser();
  const [of, trades] = [`/api/market/of/${COIN}`, `/api/market/trades/${COIN}`];
  const never = new Promise<null>(() => undefined);
  const first: FirstLook = { row: Promise.resolve('"brought"'), trades: never, candles: never };
  await took(async () => {
    bring(COIN, first);
    assert.equal(await told(wire(of)), "brought");
    assert.equal(await told(wire(of)), "asked");
    // The connection of the page has died in the middle of it.
    const begun = Date.now();
    assert.equal(await told(wire(trades)), "asked");
    assert.ok(Date.now() - begun >= 2_400 && Date.now() - begun < 3_000);
    assert.deepEqual(asked.splice(0), [of, trades]);
    // Whoever comes back to this page later gets the same one again, and somebody who opens it behind another tab looks at it much later.
    bring(COIN, first);
    assert.equal(await told(wire(of)), "asked");
    bring(COIN, { ...first });
    await new Promise((later) => setTimeout(later, 4_500));
    assert.equal(await told(wire(of)), "asked");
    assert.deepEqual(asked, [of, of]);
  });
});

test("what somebody needs in a moment is asked for once, and not at all if the page brings it", async () => {
  const { wire, ahead, bring, asked } = await browser();
  const candles = `/api/candles/${COIN}?step=15s&count=500&what=price&unit=sol`;
  await took(async () => {
    ahead(candles);
    ahead(candles);
    // By the time that there is something to draw them on, they are here.
    await new Promise((later) => setTimeout(later, 1_200));
    assert.equal(await told(wire(candles)), "asked");
    assert.deepEqual(asked.splice(0), [candles]);
    bring(COIN, { row: Promise.resolve(null), trades: Promise.resolve(null), candles: Promise.resolve([candles, '"brought"']) });
    await new Promise((later) => setTimeout(later, 10));
    ahead(candles);
    assert.equal(await told(wire(candles)), "brought");
    assert.deepEqual(asked, []);
  });
});

test("a coin that the engine cannot tell for long does not hold back its trades", async () => {
  await took(async () => {
    const begun = Date.now();
    const { first } = await look({ ...engine(row(60)), "/market/of/*": mute });
    assert.ok((await first.trades)?.includes("trades"));
    assert.equal(Date.now(), begun);
    assert.deepEqual([await first.row, await first.candles], [null, null]);
  });
});
