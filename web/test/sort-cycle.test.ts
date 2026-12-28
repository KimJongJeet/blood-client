import assert from "node:assert/strict";
import test from "node:test";
import { nextSort } from "../src/components/screener/sort-cycle.ts";

test("non-default numeric column cycles desc -> asc -> neutral on 3rd click", () => {
  const defaultNew = { sort: "age" as const, up: true };

  // Click 1: Mcap descending
  const click1 = nextSort({ sort: null, up: false }, defaultNew, "cap");
  assert.deepEqual(click1, { sort: "cap", up: false });

  // Click 2: Mcap ascending
  const click2 = nextSort(click1, defaultNew, "cap");
  assert.deepEqual(click2, { sort: "cap", up: true });

  // Click 3: Reset back to neutral (tab default)
  const click3 = nextSort(click2, defaultNew, "cap");
  assert.deepEqual(click3, { sort: null, up: false });
});

test("Trending/Watchlist (no default column) cycles desc -> asc -> completely neutral", () => {
  const click1 = nextSort({ sort: null, up: false }, null, "volume");
  assert.deepEqual(click1, { sort: "volume", up: false });

  const click2 = nextSort(click1, null, "volume");
  assert.deepEqual(click2, { sort: "volume", up: true });

  const click3 = nextSort(click2, null, "volume");
  assert.deepEqual(click3, { sort: null, up: false });
});

test("age column on non-New tab cycles asc -> desc -> neutral on 3rd click", () => {
  const click1 = nextSort({ sort: null, up: false }, null, "age");
  assert.deepEqual(click1, { sort: "age", up: true });

  const click2 = nextSort(click1, null, "age");
  assert.deepEqual(click2, { sort: "age", up: false });

  const click3 = nextSort(click2, null, "age");
  assert.deepEqual(click3, { sort: null, up: false });
});

test("clicking the tab's own default column flips and then returns to clean neutral default", () => {
  // On New tab, default is age ascending
  const defaultNew = { sort: "age" as const, up: true };
  const flip = nextSort({ sort: null, up: false }, defaultNew, "age");
  assert.deepEqual(flip, { sort: "age", up: false });

  const reset = nextSort(flip, defaultNew, "age");
  assert.deepEqual(reset, { sort: null, up: false });

  // On Top volume tab, default is volume descending
  const defaultVol = { sort: "volume" as const, up: false };
  const flipVol = nextSort({ sort: null, up: false }, defaultVol, "volume");
  assert.deepEqual(flipVol, { sort: "volume", up: true });

  const resetVol = nextSort(flipVol, defaultVol, "volume");
  assert.deepEqual(resetVol, { sort: null, up: false });
});

test("switching directly to another column starts fresh at click 1", () => {
  const switched = nextSort({ sort: "cap", up: true }, null, "holders");
  assert.deepEqual(switched, { sort: "holders", up: false });
});
