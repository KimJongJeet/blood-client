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
const { Liftoff } = await import("../src/lib/liftoff.ts");
const { Rocket, ROCKET, shrunk } = await import("../src/lib/rocket.ts");
const { Panorama } = await import("../src/lib/panorama.ts");
const { Stand } = await import("../src/lib/stand.ts");
const { CLEAR, Field, INK, SPILL } = await import("../src/lib/pixels.ts");

const [wide, high] = [393, 108];
const place = { words: { left: 13, top: 13, right: 125, bottom: 68 }, room: { left: 130, top: 13, right: 380, bottom: 95 }, phone: false };

/** The scene as somebody sees it who has been there for some seconds. */
function visit(landed = 0) {
  const scene = new Liftoff();
  scene.landed = landed;
  const [night, field] = [new Panorama(), new Field(wide, high)];
  night.build(field, scene, place);
  let seconds = 100;
  return {
    scene,
    field,
    /** Lets time pass and calls `look` after every picture. */
    wait(long: number, look: () => void = () => {}) {
      for (const end = seconds + long; seconds < end; seconds += 0.05) {
        night.paint(field, seconds, scene);
        look();
      }
    },
  };
}
/** How many pixels of a box are as bright as bone. */
const bright = (field: InstanceType<typeof Field>, left: number, top: number, right: number, foot: number) => {
  let many = 0;
  for (let y = top; y < foot; y++) for (let x = left; x < right; x++) if (field.at[y * field.width + x] >= 11) many++;
  return many;
};

describe("The launchpad's rocket", () => {
  it("stands on its pad with a full tank in the first picture, and is gone within five seconds", () => {
    const { field, wait } = visit();
    const pad = Math.round(wide * 0.655);
    const window = () => field.at[(high - 17 - 5 - ROCKET.high + ROCKET.window.y + 1) * wide + pad - 2];
    wait(0.05);
    // The left stroke of the B in our drop, which is what a rocket without a coin shows.
    assert.equal(window(), 13);
    wait(5.2);
    assert.notEqual(window(), 13);
  });

  it("lights the whole ground with its smoke, from edge to edge", () => {
    const { field, wait } = visit();
    wait(0.05);
    const before = [bright(field, 130, 70, 200, 90), bright(field, 330, 70, 393, 90)];
    let most = [0, 0];
    wait(5, () => (most = [Math.max(most[0], bright(field, 130, 70, 200, 90)), Math.max(most[1], bright(field, 330, 70, 393, 90))]));
    assert.ok(most[0] > before[0] + 60 && most[1] > before[1] + 10, `${before} then ${most}`);
  });

  it("starts at once when a coin is launched, wherever it was in its round", () => {
    for (const late of [0.5, 3, 7, 9, 13]) {
      const { scene, wait } = visit(3);
      wait(late);
      const state = scene as unknown as { flown: number; hurry: boolean };
      const flying = state.flown;
      scene.lift();
      let after = 0;
      let began = -1;
      wait(9, () => {
        after += 0.05;
        // One that is in the air already does not count.
        if (began < 0 && !state.hurry && state.flown >= 0 && (flying < 0 || state.flown < flying)) began = after;
      });
      assert.ok(began > 0 && began < 6.5, `${late}: ${began}`);
    }
  });
});

describe("The launchpad on a phone", () => {
  /** Under the words is the button, 27 pixels high and 75 wide with what is left of it. */
  const [top, foot, button] = [111, 198, { high: 27, right: 75 }];

  it("has the tower, the rocket and the whole moon beside the button, and nothing of them behind the words", () => {
    for (const width of [180, 188, 197, 215]) {
      const scene = new Liftoff();
      new Panorama().build(new Field(width, foot), scene, { words: { left: 8, top: 20, right: width - 45, bottom: top }, room: { left: 8, top, right: width - 8, bottom: foot }, phone: true });
      const { x, ground, moon } = scene as unknown as { x: number; ground: number; moon: { x: number; y: number; r: number } };
      assert.ok(x - 46 > button.right, `${width}: the tower begins at ${x - 46}`);
      assert.ok(moon.x + moon.r < width, `${width}: the moon ends at ${moon.x + moon.r}`);
      const highest = Math.min(ground - 93, moon.y - moon.r);
      assert.ok(highest > top - button.high - 5, `${width}: something is as high as ${highest}`);
    }
  });
});

describe("The tanks beside the launch form", () => {
  /** What stands over them in a window, whose picture has pixels of this size: the box of the first buy, and the words under it. */
  const over = (size: number) => [[242, 327], [180, 350]].map(([right, bottom]) => ({ left: 28 / size, top: 0, right: right / size, bottom: bottom / size }));

  it("never reach up to the words over them, and the large one is always there", () => {
    for (const [size, lowest, highest] of [[4, 98, 116], [5, 94, 111], [6, 95, 103]]) {
      for (let high = lowest; high <= highest; high++) {
        const stand = new Stand();
        [stand.pump, stand.words] = over(size);
        const width = Math.round(1250 / size);
        new Panorama().build(new Field(width, high), stand, { words: { left: 7, top: 6, right: 45, bottom: 14 }, room: { left: 340 / size, top: 0, right: 705 / size, bottom: high }, phone: false });
        const { globes } = (stand as unknown as { gantry: { globes: { x: number; y: number; r: number }[] } }).gantry;
        assert.ok(globes.length > 0 && globes[0].r > 7, `${size} and ${high}: ${JSON.stringify(globes)}`);
        for (const { x, y, r } of globes) {
          for (const { right, bottom } of over(size)) assert.ok(Math.hypot(Math.max(x - right, 0), Math.max(y - bottom, 0)) > r + 1, `${size} and ${high}: one of ${r} at ${x}, ${y} touches ${right}, ${bottom}`);
        }
      }
    }
  });
});

describe("The moon", () => {
  /** Red on the part of the moon that the rocket leaves free. */
  const dots = (field: InstanceType<typeof Field>) => {
    let many = 0;
    for (let y = 16; y < 70; y++) for (let x = 278; x < 322; x++) if (field.at[y * wide + x] === 8 && Math.hypot(x - 291, y - 47) < 32) many++;
    return many / 4;
  };

  it("has a dot for every coin that was launched, 40 at most", () => {
    for (const landed of [0, 1, 7, 40, 500]) {
      const { field, wait } = visit(landed);
      wait(0.05);
      assert.ok(Math.abs(dots(field) - Math.min(landed, 40)) <= Math.min(landed, 40) * 0.06, `${landed}: ${dots(field)}`);
    }
  });
});

describe("A coin's picture in the window", () => {
  const fine = 104;
  const size = ROCKET.window.r * 2 + 1;
  const picture = (ink: (x: number, y: number) => [number, number, number]) => {
    const rgba = new Uint8ClampedArray(fine * fine * 4);
    for (let y = 0; y < fine; y++) for (let x = 0; x < fine; x++) rgba.set([...ink(x, y), 255], (y * fine + x) * 4);
    return shrunk(rgba, fine, size);
  };

  it("keeps its own colours, and no more than a rocket has room for", () => {
    const green = picture((x) => (x < fine / 2 ? [20, 200, 60] : [250, 250, 250]));
    assert.ok([...green.colours].some((colour) => ((colour >> 8) & 255) > 150 && (colour & 255) < 90));
    const loud = picture((x, y) => [(x * 37) % 256, (y * 53) % 256, (x * y) % 256]);
    assert.ok(loud.colours.length <= 48);
    assert.ok(loud.picture.at.every((ink) => ink === CLEAR || ink < loud.colours.length));
  });

  it("leaves our own inks as they are, and two rockets do not mix theirs up", () => {
    const before = [...SPILL.slice(0, INK.length)];
    const field = new Field(120, 90, 0);
    const [red, blue] = [picture(() => [255, 0, 0]), picture(() => [0, 0, 255])];
    [red, blue].forEach((face, berth) => {
      const rocket = new Rocket(berth);
      rocket.wear(face);
      rocket.paint(field, berth * 50, 4, 1);
    });
    assert.deepEqual([...SPILL.slice(0, INK.length)], before);
    const seen = [0, 1].map((berth) => SPILL[field.at[(4 + ROCKET.window.y) * 120 + berth * 50 + ROCKET.middle]] & 0xffffff);
    assert.deepEqual(seen, [0x0000ff, 0xff0000]);
  });
});
