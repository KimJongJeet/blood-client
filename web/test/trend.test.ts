import assert from "node:assert/strict";
import { test } from "node:test";
import { TALL, trend, WIDE } from "../src/components/screener/trend.ts";

const NOW = Date.UTC(2026, 11, 28, 6);
const DAY = 1_440;

/** A coin of that many minutes with its changes over 24 h, 6 h, 1 h and 5 min. */
const coin = (minutes: number | null, ...[day, quarter, hour, five]: (number | null)[]) => ({ made: minutes === null ? null : NOW - minutes * 60_000, "24h": day, "6h": quarter, "1h": hour, "5m": five });
const rowsOf = (...known: Parameters<typeof coin>) => trend(coin(...known), NOW)?.rows ?? [];
/** The row at the start of each of the stretches that are drawn, and the one it ends in. */
const corners = (rows: number[], stretches: number) => Array.from({ length: stretches + 1 }, (_, i) => rows[Math.round((i / stretches) * (WIDE - 1))]);

test("a coin that only rose is drawn from the foot to the top, one that only fell the other way round", () => {
  const [rose, fell] = [rowsOf(DAY * 30, 100, 50, 20, 5), rowsOf(DAY * 30, -50, -40, -20, -5)];
  assert.equal(rose.length, WIDE);
  assert.deepEqual([rose[0], rose.at(-1)], [0, TALL - 1]);
  assert.deepEqual([fell[0], fell.at(-1)], [TALL - 1, 0]);
  assert.ok(rose.every((row, x) => !x || row >= rose[x - 1]));
  assert.ok(fell.every((row, x) => !x || row <= fell[x - 1]));
});

test("it goes through the price at the start of every stretch", () => {
  // Stood at 1 a day ago, at 4 six hours ago, at 1 an hour ago, at 2 five minutes ago, and is at 2 now.
  const rows = rowsOf(DAY * 2, 100, -50, 100, 0);
  assert.deepEqual(corners(rows, 4), [0, TALL - 1, 0, (TALL - 1) / 2, (TALL - 1) / 2]);
});

test("its colour is the one of the longest stretch", () => {
  assert.equal(trend(coin(DAY * 2, -12, 40, 3, 1), NOW)?.change, -12);
  // An hour and a half old: six hours are all its life, and a day says the same again.
  assert.equal(trend(coin(90, 640, 640, -30, 2), NOW)?.change, 640);
});

test("a young coin is drawn from the moment it was made", () => {
  assert.deepEqual(corners(rowsOf(90, 300, 300, 100, 0), 3), [0, (TALL - 1) / 2, TALL - 1, TALL - 1]);
  assert.deepEqual(corners(rowsOf(20, 100, 100, 100, -50), 2), [0, TALL - 1, (TALL - 1) / 2]);
});

test("nothing is drawn where there is not enough", () => {
  assert.equal(trend(coin(DAY, null, null, null, null), NOW), null);
  // Younger than five minutes: all four say the same.
  assert.equal(trend(coin(2, 60, 60, 60, 60), NOW), null);
  assert.equal(trend(coin(DAY * 9, null, null, null, 4), NOW), null);
});

test("without a trade the price stands still", () => {
  const rows = rowsOf(DAY * 9, 100, 100, null, null);
  assert.deepEqual(corners(rows, 4), [0, 0, TALL - 1, TALL - 1, TALL - 1]);
  assert.equal(trend(coin(DAY * 9, null, 8, null, null), NOW)?.change, 8);
});

test("what hardly moves is a line that is nearly flat, in the middle", () => {
  const rows = rowsOf(null, 0.03, 0.01, 0.02, 0);
  assert.ok(rows.every((row) => Math.abs(row - (TALL - 1) / 2) <= 1));
  assert.deepEqual(new Set(rowsOf(null, 0, 0, 0, 0)), new Set([(TALL - 1) / 2]));
});

test("no figure is too wild for it", () => {
  for (const day of [-100, 1e12]) {
    const rows = rowsOf(DAY * 3, day, day, 8e5, -100);
    assert.equal(rows.length, WIDE);
    assert.ok(rows.every((row) => Number.isInteger(row) && row >= 0 && row < TALL));
  }
});
