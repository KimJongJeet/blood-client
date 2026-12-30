import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

type Next = (what: string, context: object) => unknown;
type Hook = (what: string, context: object, next: Next) => unknown;
/** The scenes leave out the endings of the files they need, and some of them have code that Node alone cannot read. */
const { registerHooks } = nodeModule as unknown as { registerHooks: (hooks: { resolve: Hook; load: Hook }) => void };
registerHooks({
  resolve: (specifier, context, next) => next(/^\.\/[\w-]+$/.test(specifier) ? `${specifier}.ts` : specifier, context),
  load: (url, context, next) => {
    if (!url.includes("/src/lib/") || !url.endsWith(".ts")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(fileURLToPath(url), "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});
const { Gathering, HIGH, RUNS } = await import("../src/lib/rounds-scene.ts");
const { CLEAR, Field } = await import("../src/lib/pixels.ts");

const ROOM = 54;
/** A phone, the tab at 1280 and at 1573, and a very wide one. */
const WIDTHS = [114, 118, 158, 174, 500];

function visit(width: number, kind: "burn" | "holders", done = true) {
  const scene = new Gathering(width, kind, done);
  const field = new Field(width, HIGH);
  let seconds = 50;
  return {
    field,
    /** Lets time pass, and says after every picture how many pixels of the tube are full. */
    wait(long: number, share: number, last: number): number[] {
      const all: number[] = [];
      for (const end = seconds + long; seconds < end; seconds += 1 / 12) {
        field.at.fill(CLEAR);
        scene.paint(field, seconds, share, last);
        // The row in the middle of the tube.
        all.push(field.at.slice(18 * width, 18 * width + width - ROOM).filter((ink) => ink >= 5 && ink !== CLEAR).length / (width - ROOM));
      }
      return all;
    },
  };
}
const about = (is: number, want: number) => assert.ok(Math.abs(is - want) < 0.06, `${is} instead of ${want}`);

test("the tube is as full as the next round is, on every screen and from the first picture on", () => {
  for (const width of WIDTHS) {
    for (const share of [0, 0.25, 0.62, 1]) {
      const all = visit(width, "burn").wait(1, share, 7);
      for (const full of all) about(full, share);
    }
  }
});

test("what comes in rises slowly", () => {
  const { wait } = visit(158, "burn");
  wait(0.5, 0.2, 7);
  const all = wait(3, 0.8, 7);
  assert.ok(all[0] < 0.4);
  about(all.at(-1)!, 0.8);
});

test("a round empties the tube into the furnace, which blazes, and then it fills again", () => {
  const { wait, field } = visit(158, "burn");
  const bright = () => field.at.filter((ink, i) => ink >= 12 && ink !== CLEAR && i % 158 > 158 - ROOM + 8).length;
  wait(2, 0.97, 7);
  const calm = bright();
  const runs = wait(RUNS - 0.1, 0.3, 8);
  assert.ok(runs.every((full, i) => !i || full <= runs[i - 1] + 0.05), "it only gets emptier");
  about(runs.at(-1)!, 0);
  assert.ok(bright() > calm, "the fire is larger than before");
  about(wait(4, 0.3, 8).at(-1)!, 0.3);
});

test("the holders stand there empty until the first round, and full from then on", () => {
  const blood = ({ field }: ReturnType<typeof visit>) => field.at.filter((ink, i) => ink >= 7 && ink <= 9 && i % 158 > 158 - ROOM + 9 && i > 14 * 158).length;
  const [first, later] = [visit(158, "holders", false), visit(158, "holders")];
  first.wait(1, 0.9, 0);
  later.wait(1, 0.9, 7);
  const empty = blood(first);
  assert.ok(empty < blood(later) / 4, `${empty} pixels of blood in empty glass`);
  first.wait(RUNS + 4, 0.1, 8);
  assert.ok(blood(first) > empty * 3);
});
