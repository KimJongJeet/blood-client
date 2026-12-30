import assert from "node:assert/strict";
import { test } from "node:test";
import { pace } from "../src/lib/block.ts";
import type { Past } from "../src/lib/feed-types.ts";
import { took } from "../src/lib/format.ts";

test("a block that is verified 31 ms after it was made does not take 0.0 s", () => {
  const past = Array.from({ length: 32 }, (_, i): Past => [i, "id", [1, "leader", 0], 600, 1_000, 1_100, 400 * i, i % 8 ? 31 : 900, i - 1]);
  assert.equal(took(pace(past)!.late).join(""), "31 ms");
  assert.equal(took(999.4).join(""), "999 ms");
  assert.equal(took(999.6).join(""), "1 s");
  assert.equal(took(2_340).join(""), "2.3 s");
});
