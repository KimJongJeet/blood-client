import assert from "node:assert/strict";
import { test } from "node:test";
import { Echo, pace, readArrivals } from "../src/lib/arrivals.ts";

const set = (set_idx: number, first_shred_us: number, close_us: number) => ({ set_idx, first_shred_us, close_us, turbine_count: 20, repair_count: 12, coding_count: 9, fec_recovered_count: 9, tx_count: 16 });
const passed = (slot: number, born_ns: number) => ({ slot, born_ns, phase: "passed", verify_end_us: 610_000, confirm_us: 650_000, bshm_pub_us: 651_000, tx_count: 32, sets: [set(1, 420_000, 500_000), set(0, 400_000, 600_000)] });

test("a block is read with its sets in the order they came in, on the clock of the node", () => {
  const [block] = readArrivals({ slots: [passed(7, 2e9)] });
  assert.deepEqual(block.sets.map(({ index }) => index), [0, 1]);
  // Of the 32 shreds of a set nine mended a gap, and what was worked out from them never came in.
  assert.deepEqual([block.sets[0].pieces, block.sets[0].coding], [32, 9]);
  assert.deepEqual([block.first, block.whole, block.checked, block.done, block.kept].map((at) => Math.round(at! * 1000)), [2400, 2600, 2610, 2650, 2651]);
});

test("the last shred of a set is one that came in, not one that was worked out", () => {
  const masks = { data_mask: 0xffffffff, fec_mask: 0xc0000001 };
  const [block] = readArrivals({ slots: [{ ...passed(7, 2e9), leader: "Some", sets: [{ ...set(2, 400_000, 600_000), ...masks }] }] });
  assert.deepEqual([block.leader, block.sets[0].shred, block.sets[0].mended], ["Some", 2 * 32 + 29, 9]);
});

test("what has not happened yet has no time", () => {
  const [block] = readArrivals({ slots: [{ slot: 8, born_ns: 3e9, phase: "filling", ends_block_us: null, sets: [set(0, 400_000, 0)] }] });
  assert.deepEqual([block.sets.length, block.whole, block.checked, block.done, block.kept], [0, null, null, null, null]);
  assert.deepEqual(readArrivals(null), []);
  assert.deepEqual(readArrivals({ slots: "none" }), []);
});

test("shreds a second come from whole blocks only, and not from fewer than four", () => {
  const blocks = [0, 1, 2, 3, 4].map((n) => passed(10 + n, 1e9 + n * 2e8));
  // Four blocks of 64 shreds in four fifths of a second; the fifth only says where the fourth ends.
  assert.equal(pace(readArrivals({ slots: blocks })), 320);
  assert.equal(pace(readArrivals({ slots: blocks.slice(0, 3) })), null);
});

test("the echo keeps its distance from the newest time, and moves only a little with an answer that is late", () => {
  const echo = new Echo(2);
  assert.equal(echo.at(5), Infinity);
  const arrivals = readArrivals({ slots: [passed(7, 2e9)] });
  echo.hear(arrivals, 100);
  assert.ok(Math.abs(echo.at(2.651) - 102) < 1e-9);
  echo.hear(arrivals, 100.5);
  assert.ok(Math.abs(echo.at(2.651) - 102.04) < 1e-9);
});
