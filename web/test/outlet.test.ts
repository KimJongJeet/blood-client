import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { describe, it } from "node:test";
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
const { Outlet } = await import("../src/lib/outlet.ts");
const { CLEAR, Field } = await import("../src/lib/pixels.ts");

const KINDS = ["creator", "holders", "burn"] as const;
const [HIGH, GROUND] = [92, 82];
/** The room beside the rocket on a desktop and on a phone. */
const ROOMS = [{ left: 118, right: 192 }, { left: 72, right: 94 }];

function visit(room: (typeof ROOMS)[number], kind: (typeof KINDS)[number]) {
  const outlet = new Outlet(new Field(room.right, HIGH, 0), room.left, room.right, GROUND);
  outlet.kind = kind;
  const field = new Field(room.right, HIGH);
  let seconds = 50;
  return {
    outlet,
    field,
    /** Lets time pass and calls `look` after every picture. */
    wait(long: number, look: () => void = () => {}) {
      for (const end = seconds + long; seconds < end; seconds += 0.05) {
        field.at.fill(CLEAR);
        outlet.paint(field, seconds, 0.05);
        look();
      }
    },
  };
}
const count = (field: InstanceType<typeof Field>, of: (ink: number, x: number, y: number) => boolean) => field.at.reduce((many, ink, at) => many + Number(ink !== CLEAR && of(ink, at % field.width, Math.floor(at / field.width))), 0);

describe("Where the fees go", () => {
  it("stays below the boxes of the form, whatever is chosen and on every screen", () => {
    for (const room of ROOMS) {
      for (const kind of KINDS) {
        const { field, outlet, wait } = visit(room, kind);
        const inside = () => {
          // Sparks may fly higher.
          assert.equal(count(field, (ink, x, y) => y < GROUND - 24 && ![8, 10, 12].includes(ink)), 0, `${kind} is too high`);
          assert.equal(count(field, (_, x) => x < room.left - 3), 0, `${kind} stands on the rocket's table`);
        };
        wait(3, inside);
        outlet.kind = KINDS[(KINDS.indexOf(kind) + 1) % 3];
        wait(1, inside);
      }
    }
  });

  it("shows something else within half a second of the choice, and nothing of the old one is left", () => {
    for (const room of ROOMS) {
      for (const [i, kind] of KINDS.entries()) {
        const { field, outlet, wait } = visit(room, kind);
        const other = visit(room, KINDS[(i + 1) % 3]);
        wait(2);
        outlet.kind = KINDS[(i + 1) % 3];
        wait(0.6);
        other.wait(2.6);
        // The two differ in how full the figures are, but not in where something stands.
        const top = GROUND - 6;
        const shape = (at: InstanceType<typeof Field>) => count(at, (_, x, y) => y < top);
        assert.ok(Math.abs(shape(field) - shape(other.field)) < 12, `${kind}: ${shape(field)} and ${shape(other.field)}`);
      }
    }
  });

  it("fills one figure or many, drop by drop, and every drop makes the fire flare up", () => {
    const blood = (field: InstanceType<typeof Field>) => count(field, (ink, _, y) => ink >= 7 && ink <= 9 && y < GROUND - 4);
    for (const kind of ["creator", "holders"] as const) {
      const { field, outlet, wait } = visit(ROOMS[0], "burn");
      wait(1);
      outlet.kind = kind;
      wait(0.7);
      const before = blood(field);
      wait(14);
      assert.ok(blood(field) > before + 30, `${kind}: ${before} then ${blood(field)}`);
    }
    const { field, wait } = visit(ROOMS[0], "burn");
    const bright: number[] = [];
    wait(6, () => bright.push(count(field, (ink) => ink >= 12)));
    const middle = (Math.max(...bright) + Math.min(...bright)) / 2;
    const flares = bright.filter((many, i) => i && many > middle && bright[i - 1] <= middle).length;
    assert.ok(flares >= 4 && flares <= 8, `${flares} flares in six seconds`);
  });
});
