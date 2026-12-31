import assert from "node:assert/strict";
import { test } from "node:test";
import { Pairs, readChain, readRun, SHOWN } from "../src/lib/rerun.ts";

// What /replay shows: the count of our engine, and two hashes that come from two places. The answers are real ones of 31 December 2026.

const DOOR = {
  slot: 488230364, bankHash: "7WtUgvbaFfbjVBzwHMp6QQoxizQo3S5Q1byAm77MfvV3", inARow: 15580, since: 488214777, startSlot: 488214776, starts: 4, behindBlocks: 0, meanMs: 44.7, mostMs: 499,
  accounts: 2040493, memoryBytes: 12162793472, layersChecked: 57, stakeAccountsReady: true, stakeAccountsLoaded: 1410437, lastDifference: null, lastRestart: null,
};
const LIVE = {
  bankHash: "7WtUgvbaFfbjVBzwHMp6QQoxizQo3S5Q1byAm77MfvV3",
  blocks: [[488230363, "x"], [488230364, "y", [1, "z", 3], 1120, 654, 680, 1798728024343, 109, 488230363]],
  block: { slot: 488230355, bankHash: "E2gT2z7eTbgmr1Ya6GzArRuxSSdYZhgsctiiuVybRXN6" },
};

test("the count, and nothing that the server did not say", () => {
  const run = readRun(DOOR)!;
  assert.deepEqual([run.slot, run.inARow, run.longest, run.meanMs, run.accounts, run.layers, run.last], [488230364, 15580, null, 44.7, 2040493, 57, []]);
  for (const nothing of [null, undefined, "", [], {}, { error: "not found" }, { ...DOOR, slot: 0 }, { ...DOOR, inARow: undefined }, { ...DOOR, inARow: -1 }]) assert.equal(readRun(nothing), null);
  // Right after a start there is no block yet, and no time for one either.
  const fresh = readRun({ ...DOOR, inARow: 0, meanMs: 0, mostMs: 0 })!;
  assert.deepEqual([fresh.inARow, fresh.meanMs, fresh.mostMs], [0, null, null]);
});

test("the last blocks as the server lists them, oldest first, and none without both hashes", () => {
  const [ours, other] = [DOOR.bankHash, LIVE.block.bankHash];
  const run = readRun({ ...DOOR, longest: 22845, last: [[488230364, ours, ours, 44], [488230363, other, other], [488230362, ours, null, 40], [488230361, "<b>", ours, 40], "x"] })!;
  assert.deepEqual(run.last, [[488230363, other, other, null], [488230364, ours, ours, 44]]);
  assert.equal(run.longest, 22845);
  assert.equal(readRun({ ...DOOR, last: Array.from({ length: 90 }, (_, i) => [i + 1, ours, ours, 1]) })!.last.length, SHOWN);
});

test("our node's own reading of the blocks stands beside it", () => {
  assert.deepEqual(readChain(LIVE), [[488230364, LIVE.bankHash], [488230355, LIVE.block.bankHash]]);
  assert.deepEqual(readChain(null), []);
  assert.deepEqual(readChain({ blocks: [], bankHash: LIVE.bankHash, block: null }), []);
});

test("a block is shown when both sides are known, whichever came first", () => {
  const pairs = new Pairs();
  const at = (slot: number, ours: string, inARow = 10) => ({ slot, inARow, ours });
  const [a, b, c] = [DOOR.bankHash, LIVE.block.bankHash, "4Roc3Dgha2keeuzTbEoQx3RVR5xEvTJUkXgapMmAnGhs"];
  assert.deepEqual(pairs.meet(at(100, a), []), []);
  assert.deepEqual(pairs.meet(at(104, b), [[104, b]]), [[104, b, b, null]]);
  // The table of our node trails behind.
  assert.deepEqual(pairs.meet(at(108, c), [[109, a], [100, a]]), [[100, a, a, null], [104, b, b, null]]);
  // One that differs is never one of those in a row.
  assert.deepEqual(pairs.meet(at(112, a), [[108, b]]), [[100, a, a, null], [104, b, b, null]]);
  pairs.forget();
  assert.deepEqual(pairs.meet(at(113, a, 0), []), []);
  assert.deepEqual(pairs.meet(at(114, a, 1), [[114, a]]), [[114, a, a, null]]);
});
