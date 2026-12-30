// How our coin moved in 24 hours, as the front page says it: from our own engine, and only if that has seen all of them.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { site } from "./site.ts";

const { fetch: realFetch } = globalThis;
after(() => void (globalThis.fetch = realFetch));

const BLOOD = "SNKYX2Lf3g146FMDXri48Cqi9cWi3SStbno74Ndpump";
const DAY = 86_400;
/** What the engine said of our coin on 30 December 2026, two and a half days after it had begun to count. */
const [AT, SINCE] = [1_798_667_515, 1_798_453_281];
const MOVED = [147.1043, 7599, 5721, 260_970.62, 241_784.55, 2542, 115.61462, 69.12931];
const row = (day: number[]) => [
  BLOOD, "Blood Client", "BLOOD", 0, 0.00022776966, 3.8378157e-6, 956_129_660, 15_715.565, null, null, null, null, 100, 0, "7xH9W2u7EJdvoDxmheTrCL46TMByQAVMNXrAEUy77Bbi",
  null, "PLaT9j1G4fh8iKeeevYCtmSy6yt1ZTdRCmDgjd9QAeE", 0, 0, 0, 1_798_667_474,
  [-0.87775654, 0, 2, 0, 74.06521, 2, -0.15384616, -0.46440172], [-0.953988, 1, 7, 29.580372, 110.014145, 8, -0.0769823, -0.5035271],
  [-6.01123, 88, 101, 2190.4785, 2707.4656, 111, -0.4601227, -3.2088108], [-29.129356, 1899, 1494, 52_082.156, 54_899.914, 850, -3.7805781, -16.261318], day,
  1_798_667_515, 487_950_533, 0, 0, 0,
];
const change = async (since: number, day = MOVED) => {
  const { status, body } = await site({ [`/market/of/${BLOOD}`]: () => ({ at: AT, since, sol: 59.348774, rows: [row(day)] }) }).get("coin", {});
  const coin = body.coin as { cap: number; stage: string; change: number | null };
  assert.deepEqual([status, coin.stage, Math.round(coin.cap)], [200, "pool", 217_777]);
  return coin.change;
};

test("the change of a day comes from the engine, and nobody says one who has not seen the whole day", async () => {
  assert.equal(await change(SINCE), 147.1043);
  assert.equal(await change(AT - DAY), 147.1043);
  assert.equal(await change(AT - DAY + 1), null, "a second of it is missing");
  assert.equal(await change(SINCE, [0, 0, 0, 0, 0, 0, 0, 0]), null, "nobody has traded");
});
