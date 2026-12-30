import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { inSight } from "../src/lib/in-sight.ts";

test("the last word counts when a busy page hears of several changes at once", () => {
  const seen = (...all: boolean[]) => inSight(all.map((isIntersecting) => ({ isIntersecting })));
  assert.deepEqual([seen(true), seen(false), seen(false, true), seen(true, false), seen(false, true, false), seen()], [true, false, true, false, false, false]);
});

test("nobody takes the first word of an observer", () => {
  const source = new URL("../src/", import.meta.url);
  const files = (readdirSync(source, { recursive: true }) as string[]).map((name) => name.replaceAll("\\", "/")).filter((name) => /\.tsx?$/.test(name));
  assert.ok(files.length > 100);
  assert.deepEqual(files.filter((name) => /new IntersectionObserver\(\s*\(\[/.test(readFileSync(new URL(name, source), "utf8"))), []);
});
