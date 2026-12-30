import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { Arrival } from "../src/lib/arrivals.ts";

type Next = (what: string, context: object) => unknown;
type Hook = (what: string, context: object, next: Next) => unknown;
/** The scenes leave out the endings of the files they need, and one of them has code that Node alone cannot read. */
const { registerHooks } = nodeModule as unknown as { registerHooks: (hooks: { resolve: Hook; load: Hook }) => void };
registerHooks({
  resolve: (specifier, context, next) => next(/^\.\/[\w-]+$/.test(specifier) ? `${specifier}.ts` : specifier, context),
  load: (url, context, next) => {
    if (!url.includes("/src/lib/") || !url.endsWith(".ts")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});
const { Rose, SLOWER } = await import("../src/lib/rose.ts");
const { Field } = await import("../src/lib/pixels.ts");

const set = (index: number) => ({ index, from: 10 + index * 0.01, to: 10.02 + index * 0.01, pieces: 32, coding: 9, mended: 9, transactions: 16, shred: index * 32 + 5 });
const block = (many: number): Arrival => {
  const sets = Array.from({ length: many }, (_, i) => set(i));
  return { slot: 7, leader: "", sets, first: 10, whole: sets.at(-1)!.to, checked: sets.at(-1)!.to + 0.001, done: null, kept: null, transactions: 16 * many };
};
/** The time goes on in steps of a tenth of a second, as it does on the page. */
const wait = (rose: InstanceType<typeof Rose>, from: number, seconds: number) => {
  for (let i = 1; i <= seconds * 10; i++) rose.go(from + i / 10);
  return from + seconds;
};

test("a block takes many times longer than it did, shines for a while, and then asks for the next one once", () => {
  const rose = new Rose();
  let asked = 0;
  rose.onEnd = () => asked++;
  rose.go(100);
  rose.show(block(20));
  let now = wait(rose, 100, 1);
  assert.ok(Math.abs(rose.time - 1 / SLOWER) < 1e-9);
  now = wait(rose, now, Math.ceil(rose.long * SLOWER));
  assert.deepEqual([rose.time, asked], [rose.long, 0]);
  wait(rose, now, 4);
  assert.equal(asked, 1);
});

test("a hand that pulls the time stops it for a moment, and as long as it holds on", () => {
  const rose = new Rose();
  rose.go(100);
  rose.show(block(20));
  rose.pull(9);
  assert.equal(rose.time, rose.long);
  rose.pull(-1);
  assert.equal(rose.time, 0);
  rose.pull(0.1);
  let now = wait(rose, 100, 1);
  assert.equal(rose.time, 0.1);
  now = wait(rose, now, 1);
  assert.ok(rose.time > 0.1);
  rose.held = true;
  const { time } = rose;
  wait(rose, now, 5);
  assert.equal(rose.time, time);
});

test("every piece of a block has a pane, and all of them are lit when it is whole", () => {
  for (const many of [1, 4, 29, 60]) {
    const rose = new Rose();
    const still = new Field(296, 140, 0);
    rose.build(still, { words: { left: 13, top: 13, right: 117, bottom: 82 }, room: { left: 125, top: 13, right: 283, bottom: 127 }, phone: false } as Parameters<typeof rose.build>[1]);
    rose.go(100);
    rose.show(block(many));
    /** Bright pixels in the window at a moment of the block. */
    const bright = (time: number) => {
      const field = new Field(296, 140, 0);
      rose.pull(time);
      rose.paint(field, 100);
      return field.at.reduce((sum, ink) => sum + (ink >= 7 ? 1 : 0), 0);
    };
    const [none, half, all] = [bright(0), bright(rose.long / 2), bright(rose.long)];
    assert.ok(none <= half && half <= all && all > 2_000, `${many} pieces: ${none}, ${half}, ${all}`);
    if (many > 4) assert.ok(none * 4 < half && half * 1.5 < all, `${many} pieces: ${none}, ${half}, ${all}`);
  }
});
