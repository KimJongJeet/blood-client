import assert from "node:assert/strict";
import { test } from "node:test";
import { FORGERY } from "../src/lib/art-verify.ts";
import { KINDS } from "../src/lib/verify-page.ts";

test("every way to forge an answer has its picture, and no picture is left over", () => {
  const kinds = new Set(Object.values(KINDS).flatMap((ways) => ways.map(({ id }) => id)));
  assert.deepEqual(Object.keys(FORGERY).sort(), [...kinds].sort());
  for (const [id, art] of Object.entries(FORGERY)) {
    const rows = art.trim().split("\n");
    assert.equal(rows.length, 22, id);
    assert.ok(rows.every((row) => /^[0-9a-d.]{24}$/.test(row)), id);
  }
});
