"use client";

import { candlesAt, FIRST, firstCut } from "./candles";
import { type Market, marketNow } from "./market";
import { readCoins } from "./ours-read";
import { keep } from "./wire";

/** What the page of a coin has brought along, or still brings: what our server says of the coin, its trades, and its first candles with the
 *  address that they are at. See `first-look.ts`. */
export type FirstLook = { row: Promise<string | null>; trades: Promise<string | null>; candles: Promise<[address: string, text: string] | null> };

/** Whoever comes back to a page gets the same one again, and what came along with it is old by then. */
const had = new WeakSet<FirstLook>();

/** Lays it out for whoever on the page asks for it. */
export function bring(mint: string, first: FirstLook) {
  if (!globalThis.document || had.has(first)) return;
  had.add(first);
  keep(`/api/market/of/${mint}`, first.row);
  keep(`/api/market/trades/${mint}`, first.trades);
  // Which candles these are depends on the age of the coin. Whoever knows it, from a list or since its row is here, may ask before they are.
  const [row, candles] = [Promise.resolve(first.row), Promise.resolve(first.candles)];
  let expected: string | null = null;
  const expect = (market: Market | null | undefined) => {
    if (expected || !market) return;
    const address = (expected = candlesAt(firstCut(market), FIRST));
    keep(address, candles.then((one) => (one?.[0] === address ? one[1] : null)));
  };
  expect(marketNow(mint));
  void row.then((text) => text && expect(readCoins(JSON.parse(text))?.coins[0]?.market));
  void candles.then((one) => one && one[0] !== expected && keep(one[0], Promise.resolve(one[1])));
}
