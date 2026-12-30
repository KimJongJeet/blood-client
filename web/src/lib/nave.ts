// A cathedral at night, looked at from its nave: the wall with the round window, the pillars, the benches, and somebody who
// stands before it. It is painted twice, once in the dark and once in the light of the window.

import type { Place } from "./panorama";
import { type Field, drawn, mix, noise } from "./pixels";

/** The window, the line where the floor begins, the feet of who stands there, and the flames of the candles. */
export type Nave = { x: number; y: number; r: number; floor: number; foot: number; flames: [x: number, y: number][] };

/** From behind: the hair, the high collar, and a cape down to the floor. */
const COUNT = drawn(`
.........666.........
.......6611166.......
......611111116......
......611111116......
......611111116......
..6...611111116...6..
..66...6111116...66..
..616..6111116..616..
..61166.61116.66116..
..61111661116611116..
...611111666111116...
....6111111111116....
...611111111111116...
..61111111111111116..
..61112111111121116..
..61112111111121116..
.6111211111111121116.
.6111211112111121116.
.6111211112111121116.
.6111211112111121116.
.6111211112111121116.
.6111211112111121116.
611121111212111121116
611121111212111121116
611121111212111121116
611121111212111121116
611121111212111121116
611121111212111121116
.1111111111111111111.
`);

export function nave(still: Field, { words, room, phone }: Place, light: number): Nave {
  const { width, height } = still;
  const r = phone ? 43 : 41;
  const x = phone ? width >> 1 : Math.round((room.left + room.right) / 2) + 4;
  const y = phone ? room.top + 47 : 56;
  const floor = y + r + 14;
  const here: Nave = { x, y, r, floor, foot: floor + 17, flames: [] };
  wall(still, here, light);
  if (!phone) for (const aside of [-116, -172]) bay(still, x + aside, here.floor, light, words.right);
  for (const side of [-1, 1]) pillar(still, here, side, light);
  if (phone) vault(still, Math.min(words.bottom, room.top - 12), room.top - 4);
  gallery(still, here, light);
  ground(still, here, light);
  for (const side of [-1, 1]) candles(still, here, x + side * 47, light);
  for (let row = 0; row < (phone ? 4 : 2); row++) bench(still, here, row, light);
  const [left, top] = [x - (COUNT.width >> 1), here.foot - COUNT.height];
  // Whoever stands in the light throws a shadow, and the light goes round them.
  if (light) for (let j = here.foot; j < height; j++) for (let i = -shadow(here, j); i <= shadow(here, j); i++) still.dot(x + i, j, (i + j) % 2 ? 1 : 0);
  still.lay(COUNT, left, top);
  if (light) for (let j = 0; j < COUNT.height; j++) for (let i = 0; i < COUNT.width; i++) if (COUNT.at[j * COUNT.width + i] === 6) still.dot(left + i, top + j, j < 10 ? 12 : 10);
  return here;
}

/** Half as wide as the light is missing on a line of the floor. */
export const shadow = ({ foot }: Nave, y: number) => 10 + Math.round(Math.max(y - foot, 0) * 0.35);

/** How far a point is inside the pointed arch that is `half` wide on both sides and begins to bend at `spring`. */
function inside(aside: number, y: number, half: number, spring: number): number {
  const off = Math.abs(aside);
  return y >= spring ? half - off : Math.sqrt(Math.max(4 * half * half - (spring - y) ** 2, 0)) - half - off;
}

/** Courses of stone, and around the wall the arch with its many edges. */
function wall(still: Field, { x, y, r, floor }: Nave, light: number) {
  const { width } = still;
  const EDGES = light ? [9, 5, 2, 7, 3, 6, 2, 4, 1, 3] : [5, 3, 1, 4, 1, 3, 1, 2, 0, 2];
  for (let j = 0; j < floor; j++) {
    const course = Math.floor(j / 6);
    for (let i = 0; i < width; i++) {
      const deep = inside(i - x, j, 60, y + 14);
      if (deep < 0) {
        still.dot(i, j, -deep < EDGES.length ? EDGES[Math.floor(-deep)] : 0);
        continue;
      }
      const from = i + (course % 2) * 6 + 600;
      const joint = j % 6 === 0 || from % 12 === 0;
      const far = Math.max(Math.hypot(i - x, j - y) - r - 6, 0);
      const stone = (noise(Math.floor(from / 12) * 91 + course * 17) - 0.5) * 0.9;
      still.dot(i, j, joint ? (light && far < 16 ? 2 : 0) : mix(1.15 + stone + light * 3.8 * Math.exp(-far / 21), i, j, 0.8));
    }
  }
  // What the window stands in.
  const RINGS = light ? [3, 10, 7, 2, 6, 1] : [1, 5, 3, 0, 3, 0];
  for (let j = -r - 7; j <= r + 7; j++) {
    for (let i = -r - 7; i <= r + 7; i++) {
      const far = Math.hypot(i, j) - r;
      if (far < RINGS.length) still.dot(x + i, y + j, far < 0 ? 0 : RINGS[Math.floor(far)]);
    }
  }
}

/** On a phone the words stand over the window: up there everything is lost in the dark. */
function vault(still: Field, from: number, to: number) {
  for (let j = 0; j < to; j++) for (let i = 0; i < still.width; i++) still.dot(i, j, mix(still.at[j * still.width + i] * Math.max((j - from) / (to - from), 0), i, j));
}

/** One of the arches along the nave, and the window in the dark behind it. */
function bay(still: Field, x: number, floor: number, light: number, most: number) {
  const [half, spring] = [23, floor - 62];
  const EDGES = [3, 1, 2, 0, 1];
  for (let j = 0; j < floor; j++) {
    for (let i = x - half - 6; i <= x + half + 6; i++) {
      const deep = inside(i - x, j, half, spring);
      if (deep < 0) {
        if (-deep < EDGES.length) still.dot(i, j, Math.min(EDGES[Math.floor(-deep)] + (light && i < x ? 2 : 0), i < most ? 3 : 5));
        continue;
      }
      // Behind it a tall window with two lights and a rose above them.
      const [off, high] = [Math.abs(i - x), j - spring];
      const glass = high > -14 && high < 44 && off < 9 && off > 0.5 && inside(off - 4.6, j, 3.6, spring + 4) > 0;
      const eye = Math.hypot(i - x, high + 12) < 4.4;
      still.dot(i, j, glass || eye ? ((i + j) % 2 ? 1 : 2) : 0);
    }
  }
}

/** A bundle of thin columns, as high as the picture. */
function pillar(still: Field, { x, y, floor }: Nave, side: number, light: number) {
  const NIGHT = [2, 4, 3, 1, 0, 3, 5, 3, 1, 0, 2, 3, 2, 1, 0];
  const DAY = [6, 10, 7, 3, 1, 6, 9, 5, 2, 0, 4, 6, 3, 1, 0];
  const from = 62;
  for (let j = 0; j < floor + 3; j++) {
    for (let k = 0; k < NIGHT.length; k++) {
      const lit = light && j > y - 44;
      still.dot(x + side * (from + k), j, (lit ? DAY : NIGHT)[k]);
    }
  }
  // Capitals and feet.
  for (const [at, high] of [[y + 11, 4], [floor - 3, 6]]) {
    for (let j = 0; j < high; j++) {
      for (let k = -2; k < NIGHT.length + 1; k++) still.dot(x + side * (from + k), at + j, j === 0 ? (light ? 10 : 5) : j === high - 1 ? 0 : (light ? 5 : 2) - (k > 8 ? 1 : 0));
    }
  }
}

/** A row of small arches between the window and the floor. */
function gallery(still: Field, { x, y, r, floor }: Nave, light: number) {
  const top = y + r + 7;
  still.rect(x - 59, top - 1, 119, 1, light ? 8 : 4);
  still.rect(x - 59, top, 119, floor - top, light ? 3 : 1);
  for (let k = -5; k <= 5; k++) {
    for (let j = top + 1; j < floor; j++) for (let i = -4; i <= 4; i++) if (inside(i, j, 4.4, top + 6) > 0) still.dot(x + k * 11 + i, j, 0);
    still.rect(x + k * 11 + 5, top + 1, 1, floor - top - 1, light ? 7 : 3);
  }
}

/** Slabs that get wider towards us. */
function ground(still: Field, { x, floor }: Nave, light: number) {
  const { width, height } = still;
  for (let j = floor; j < height; j++) {
    const near = (j - floor + 7) / 7;
    const row = Math.floor(9 / near + 40);
    for (let i = 0; i < width; i++) {
      const slab = Math.floor((i - x) / (6 * near) + 0.5 * (row % 2) + 100) + row;
      const far = Math.abs(i - x) / (40 + 14 * near);
      still.dot(i, j, j === floor ? (light ? 6 : 3) : mix((slab % 2 ? 1.7 : 0.8) + light * 2 * Math.exp(-far * far), i, j, 0.7));
    }
  }
}

function candles(still: Field, here: Nave, x: number, light: number) {
  const { floor, flames } = here;
  const top = floor - 12;
  still.rect(x, top, 1, 18, light ? 8 : 6);
  still.rect(x - 5, top, 11, 1, light ? 9 : 7);
  still.rect(x - 2, floor + 6, 5, 1, light ? 8 : 5);
  for (const [aside, high] of [[-5, 5], [0, 8], [5, 5]]) {
    still.rect(x + aside, top - high, 1, high, 11);
    flames.push([x + aside, top - high - 1]);
  }
  for (let j = -16; j < 14; j++) {
    for (let i = -16; i <= 16; i++) {
      const at = (top - 9 + j) * still.width + x + i;
      if (x + i < 0 || x + i >= still.width || still.at[at] > 6) continue;
      still.dot(x + i, top - 9 + j, mix(still.at[at] + 2.6 * Math.exp(-Math.hypot(i, j) / 5), x + i, top - 9 + j, 0.9));
    }
  }
}

/** The benches on both sides of the way, seen from behind. */
function bench(still: Field, { x, floor }: Nave, row: number, light: number) {
  const { width } = still;
  const near = 1 + row * 0.55;
  const y = Math.round(floor + 6 + row * 8 + row * row);
  const high = Math.round(5 * near) + 2;
  const way = Math.round(27 + row * 9);
  for (const side of [-1, 1]) {
    for (let k = way; x + side * k >= 0 && x + side * k < width; k++) {
      const i = x + side * k;
      const end = k < way + 3;
      for (let j = end ? -2 : 0; j < high; j++) {
        const rim = j === (end ? -2 : 0);
        const bright = Math.max((light ? 9 : 4) - Math.floor((k - way) / (light ? 9 : 24)), 2);
        still.dot(i, y + j, rim ? bright : end && k === way ? (light ? 7 : 3) : j === 2 && !end ? 2 : (k - way) % Math.round(13 * near) === 0 && !end ? 0 : 1);
      }
    }
  }
}
