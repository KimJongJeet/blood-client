import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Bubble, Group, Knot, Link, Picture } from "../src/lib/forensics/judge.ts";
import { TIES_BY_WEIGHT } from "../src/lib/forensics/judge.ts";
import { fit, keep, lay, type Map2D } from "../src/lib/forensics/lay.ts";
import { type Aim, numberAt, paint, type Scene, seen, under } from "../src/lib/forensics/paint.ts";

// The browser throws at a circle with a radius below zero, and one such circle once took the whole page of a coin with it.
// So the map is painted here on a canvas that is as strict as the browser and stricter, at every size that the page has.

type Recorded = { name: string; bubbles: [held: number | null, peak: number, group: number, maker: number][]; groups: [proven: number, wallets: number[]][]; knots: [tie: number, group: number][]; links: [from: number, to: number, tie: number][] };
const RECORDED: Recorded[] = JSON.parse(readFileSync(new URL("./fixtures/bubble-maps.json", import.meta.url), "utf8"));
const COLOURS = ["#ec3f4d", "#3a8ff0", "#ff9a2e", "#27c2a4"];

function pictureOf({ name, bubbles, groups, knots, links }: Recorded): Picture {
  const idOf = (i: number) => (i < 0 ? `knot:${-1 - i}` : `${name}${i}`);
  return {
    mint: name,
    bubbles: bubbles.map(([held, peak, group, maker], i) => ({ address: idOf(i), held, peak, group: group < 0 ? null : `group:${group}`, maker: maker === 1 }) as Bubble),
    groups: groups.map(([proven, wallets], i) => ({ id: `group:${i}`, name: `Group ${i + 1}`, colour: COLOURS[i] ?? "#a9a9b2", proven: proven === 1, wallets: wallets.map(idOf), held: wallets.reduce((sum, one) => sum + (bubbles[one][0] ?? 0), 0) }) as Group),
    knots: knots.map(([tie, group], i) => ({ id: idOf(-1 - i), group: `group:${group}`, tie: TIES_BY_WEIGHT[tie] }) as Knot),
    links: links.map(([from, to, tie]) => ({ from: idOf(from), to: idOf(to), tie: TIES_BY_WEIGHT[tie] }) as Link),
  } as Picture;
}

/** Every kind of knot and line at once, a group that holds nothing, one of crumbs, and wallets of which nobody knows what they have. */
const ODD: Recorded = {
  name: "odd",
  bubbles: [[0, 0, 0, 1], [0, 0.0001, 0, 0], [null, 0, 0, 0], [40, 40, 1, 0], [0.0001, 0.0001, 1, 0], [null, 2, 1, 0], [3, 3, 2, 0], [2, 9, 2, 0], [1, 1, -1, 0], [0.00001, 0.00001, -1, 0]],
  groups: [[1, [0, 1, 2]], [0, [3, 4, 5]], [0, [6, 7]]],
  knots: [[1, 0], [0, 0], [3, 1], [4, 1], [5, 2]],
  links: [[0, -1, 1], [1, -1, 1], [-1, -2, 0], [2, -2, 0], [3, -3, 3], [4, -3, 3], [4, -4, 4], [5, -4, 4], [-5, 6, 5], [-5, 7, 5], [6, 7, 2]],
};
const NOBODY: Recorded = { name: "nobody", bubbles: [], groups: [], knots: [], links: [] };
const ONE: Recorded = { name: "one", bubbles: [[0.002, 0.002, -1, 0]], groups: [], knots: [], links: [] };
const WHALE: Recorded = { name: "whale", bubbles: [[100, 100, -1, 1]], groups: [], knots: [], links: [] };
const PICTURES = [...RECORDED, ODD, NOBODY, ONE, WHALE].map(pictureOf);

/** Where the radii stand among what these are called with. */
const RADII: Record<string, number[]> = { arc: [2], arcTo: [4], ellipse: [2, 3], createRadialGradient: [2, 5], roundRect: [4] };
/** A canvas that throws at everything that is no number, and at every radius below zero. */
function strict() {
  const calls = new Map<string, number>();
  const texts: [text: string, x: number, y: number][] = [];
  const context = new Proxy({} as Record<string, unknown>, {
    get: (_, name: string) => (...given: unknown[]) => {
      calls.set(name, (calls.get(name) ?? 0) + 1);
      if (name === "fillText") texts.push(given as [string, number, number]);
      given.flat().forEach((one, i) => {
        if (typeof one === "number" && !Number.isFinite(one)) throw new TypeError(`${name}: argument ${i} is ${one}`);
        if (typeof one === "number" && one < 0 && RADII[name]?.includes(i)) throw new RangeError(`IndexSizeError: ${name}: the radius provided (${one}) is negative`);
      });
      return name === "measureText" ? { width: String(given[0]).length * 7 } : undefined;
    },
    set: (_, name: string, value: unknown) => {
      if (/NaN|Infinity|undefined/.test(String(value)) || (name === "lineWidth" && !((value as number) > 0))) throw new TypeError(`${name} is ${value}`);
      return true;
    },
  });
  return { context: context as unknown as CanvasRenderingContext2D, calls, texts };
}

type Look = Pick<Scene, "aim" | "group" | "tied" | "shares">;
const PLAIN: Look = { aim: null, group: null, tied: false, shares: null };
/** Everything that somebody can do to a map: point at each kind of thing, look at a group, hide the others, look back in time. */
function looks({ bubbles, knots, links, groups }: Picture): Look[] {
  const aims: Aim[] = [...bubbles.slice(0, 1).map(({ address }) => ({ id: address })), ...knots.slice(0, 1).map(({ id }) => ({ id })), ...(links.length ? [{ link: 0 }, { link: links.length - 1 }] : []), { id: "nobody" }, { link: 9_999 }];
  const half = new Map(bubbles.map(({ address, peak }, i) => [address, i % 3 ? peak / 2 : 0]));
  return [PLAIN, ...aims.map((aim) => ({ ...PLAIN, aim })), ...groups.slice(0, 1).map(({ id }) => ({ ...PLAIN, group: id })), { ...PLAIN, tied: true }, { ...PLAIN, shares: half }, { ...PLAIN, shares: new Map() }];
}

function draw(picture: Picture, map: Map2D, width: number, height: number, words: boolean, turn: number, some: Look): Map<string, number> {
  const { context, calls } = strict();
  const { x, y, zoom } = fit(map, width, height, words);
  const camera = { x, y, zoom: zoom * turn };
  const scene: Scene = { picture, map, camera, width, height, font: words ? "Inter" : "", words, ...some };
  paint(context, scene);
  for (const [x, y] of [[0, 0], [width / 2, height / 2], [width, height]]) under(scene, x, y);
  return calls;
}

/** The small map in the rail has no words. The others are the phone, the tab low and high, and the full screen. */
const SIZES: [width: number, height: number, words: boolean][] = [[300, 130, false], [264, 60, false], [40, 24, false], [341, 300, true], [505, 200, true], [505, 420, true], [1_190, 760, true], [30, 30, true]];

test("nothing on the map is ever smaller than nothing, at any size, in any state and however close one looks", () => {
  assert.ok(RECORDED.length >= 10 && RECORDED.some(({ bubbles }) => bubbles.length >= 300));
  for (const picture of PICTURES)
    for (const [width, height, words] of SIZES) {
      const map = lay(picture, width, height, words);
      for (const turn of [0.6, 1, 2.6, 16])
        for (const some of turn === 1 ? looks(picture) : [PLAIN]) {
          assert.doesNotThrow(() => draw(picture, map, width, height, words, turn, some), `${picture.mint}, ${width} by ${height}, ${turn} times, ${JSON.stringify({ ...some, shares: some.shares?.size })}`);
        }
    }
});

test("while newcomers grow into the map, and after trades that moved nobody, it can be painted as well", () => {
  for (const picture of PICTURES) {
    const map = lay(picture, 300, 130, false);
    for (const share of [0, 0.001, 0.5]) {
      const growing = { ...map, spots: new Map([...map.spots].map(([id, spot]) => [id, { ...spot, r: spot.r * share }])) };
      assert.doesNotThrow(() => draw(picture, growing, 300, 130, false, 1, PLAIN), `${picture.mint} at ${share}`);
    }
    const sold = { ...picture, bubbles: picture.bubbles.map((one) => ({ ...one, held: 0, peak: 0 })) };
    const after = keep(map, sold, 300 / 130, false);
    if (after) assert.doesNotThrow(() => draw(sold, after, 300, 130, false, 1, PLAIN), `${picture.mint}, all sold`);
  }
});

test("the number of a wallet lies in what it has, or beside a dot that is too small for it, and never on it", () => {
  // The creator has next to nothing left of 6 %, the second still has all, and the third next to nothing of 6 %.
  const picture = pictureOf({ name: "dots", bubbles: [[0.02, 6, 0, 1], [6, 6, 0, 0], [0.03, 6, 0, 0], [0.04, 0.05, 0, 0]], groups: [[0, [0, 1, 2, 3]]], knots: [], links: [[0, 1, 2], [2, 1, 2], [3, 1, 2]] });
  const map = lay(picture, 505, 420, true);
  const { context, texts } = strict();
  const scene: Scene = { picture, map, camera: fit(map, 505, 420, true), width: 505, height: 420, font: "Inter", words: true, ...PLAIN };
  paint(context, scene);
  const far = (i: number, text: string) => {
    const [, x, y] = texts.find(([one]) => one === text)!;
    const spot = seen(scene, map.spots.get(`dots${i}`)!);
    assert.ok(Math.abs(x - spot.x) < 1 && Math.abs(y - spot.y) + 5 < spot.r, `${text} lies in the ring`);
    return y - spot.y;
  };
  assert.ok(far(0, "0.02%") < -8, "the creator's stands above, for the star lies below");
  assert.ok(far(2, "0.03%") > 8);
  assert.ok(Math.abs(far(1, "6.0%")) < 2);
  assert.equal(texts.some(([text]) => text === "0.04%"), false);
  for (let inner = 1; inner < 60; inner += 0.5)
    for (let ring = inner; ring < 90; ring += 0.5) {
      const place = numberAt(5, inner, ring);
      if (place?.off) assert.ok(place.off - place.size * 0.37 >= inner + 2.9 && place.off + place.size * 0.37 < ring);
      else if (place) assert.ok(5 * place.size * 0.56 <= inner * 1.72);
    }
});

test("everybody who holds the coin is drawn, and every group has its sign", () => {
  const picture = pictureOf(RECORDED.find(({ name }) => name === "BLOOD")!);
  const calls = draw(picture, lay(picture, 1_190, 760), 1_190, 760, true, 1, PLAIN);
  assert.ok(calls.get("arc")! >= picture.bubbles.filter(({ held }) => held).length);
  assert.ok(calls.get("fillText")! >= picture.groups.length * 2);
});
