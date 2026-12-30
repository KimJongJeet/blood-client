import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { offMarket, offNow } from "../src/lib/off-market.ts";
import { SOL_MINT, type Token } from "../src/lib/token.ts";

// A pool of ours is worth less than a cent and gives 672,667 BLOOD for a SOL, while the market gives 154,000. Whoever swaps
// the other way round there pays four times too much.

const token = (mint: string, symbol: string, decimals: number): Token => ({ mint, symbol, decimals, name: symbol, image: null, newer: false, price: null });
const [SOL, BLOOD] = [token(SOL_MINT, "SOL", 9), token("SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump", "BLOOD", 6)];
const PRICE = 60;
const COIN = PRICE / 154_000;
const buy = (blood: number, impact = 0, fee = 0) => ({ from: SOL, to: BLOOD, pays: 10n ** 9n, out: BigInt(Math.round(blood * 1e6)), impact, fee });
const sell = (sol: number, impact = 0, fee = 0) => ({ from: BLOOD, to: SOL, pays: 154_000_000_000n, out: BigInt(Math.round(sol * 1e9)), impact, fee });
const near = (a: number | null, b: number) => assert.ok(a !== null && Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

const site = globalThis.fetch;
afterEach(() => void (globalThis.fetch = site));

test("says how far a price is from the market, in either direction", () => {
  near(offMarket(buy(154_000), PRICE, COIN), 0);
  near(offMarket(buy(77_000), PRICE, COIN), 0.5);
  near(offMarket(sell(154_000 / 672_667), COIN, PRICE), 1 - 154_000 / 672_667);
  near(offMarket(buy(184_800), PRICE, COIN), -0.2);
});

test("what a swap loses by its size and to the fees is not the fault of the price", () => {
  near(offMarket(buy(154_000 * 0.7 * 0.988, 0.3, 0.012), PRICE, COIN), 0);
  near(offMarket(buy(154_000 * 0.5 * 0.7 * 0.988, 0.3, 0.012), PRICE, COIN), 0.5);
  // A price that is better before the swap, and worse by all that the swap itself does to it, is no better one.
  near(offMarket(buy(0.026, 0.99999996), PRICE, COIN), 0);
});

test("nothing is said without both of the prices", () => {
  assert.equal(offMarket(buy(77_000), null, COIN), null);
  assert.equal(offMarket(buy(77_000), PRICE, null), null);
  assert.equal(offMarket(buy(77_000), PRICE, 0), null);
  assert.equal(offMarket({ ...buy(77_000), pays: 0n }, PRICE, COIN), null);
});

test("asks what the two cost now, and believes what it knew only if that is far off", async () => {
  const asked: string[] = [];
  const prices: Record<string, number> = { [SOL.mint]: PRICE, [BLOOD.mint]: COIN / 1.05 };
  globalThis.fetch = (async (url: string) => {
    asked.push(url);
    return Response.json({ token: { price: prices[url.split("/")[3].split("?")[0]] } });
  }) as typeof fetch;
  const { signal } = new AbortController();
  // The page thought it was five percent off, and that was the coin going down.
  near(await offNow(buy(161_700), -0.05, signal), 0);
  assert.equal(asked.length, 2);
  assert.ok(asked.every((url) => /\?\d+$/.test(url)));
  globalThis.fetch = (async () => Response.json({ error: "The token cannot be read right now." }, { status: 502 })) as typeof fetch;
  assert.equal(await offNow(buy(161_700), -0.05, signal), null);
  assert.equal(await offNow(buy(77_000), 0.5, signal), 0.5);
});
