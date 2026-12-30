// Where pages lie that are no more: a graveyard at night, and the stone of the one that somebody just looked for. A bat
// flies its rounds, fog creeps over the ground, and whoever lies there is not quite done yet.

import type { Place, Show } from "./panorama";
import { type Field, mix, noise } from "./pixels";
import { bats, hills, moon, tree } from "./scenery";

const [WIDE, HIGH] = [76, 86];
/** The strokes of a digit are this thick, and a digit is this wide and high. */
const [THICK, DIGIT, TALL] = [5, 16, 25];
const BAT = [
  ["#...........#", "##.........##", "####.#.#.####", ".###########.", "...#######...", ".....###.....", "......#......"],
  [".....#.#.....", "..#.#####.#..", "#############", "###.#####.###", "#.....#.....#"],
  [".....#.#.....", "....#####....", "..#########..", ".####.#.####.", "###.......###", "#...........#"],
];
const HAND = [".#.#.#...", ".#.#.#.#.", ".#.#.#.#.", "##.#.#.#.", "########.", ".#######.", ".######..", "..#####..", "...###...", "...###...", "...#.#...", "...#.#..."];

/** What stands around the stone: how far from it, how far up the picture, its size, and whether it is a cross. */
const GRAVES: [beside: number, up: number, size: number, cross: boolean][] = [
  [-168, 40, 0.7, false], [-146, 44, 0.8, true], [-118, 42, 0.75, false], [-92, 47, 0.7, true], [-66, 44, 0.8, false], [62, 45, 0.8, true], [84, 48, 0.7, false], [104, 44, 0.75, true],
  [-134, 24, 1.15, false], [-78, 26, 1.2, true], [74, 25, 1.25, false], [106, 23, 1.2, true],
];

export class Graveyard implements Show {
  glow = 6;
  stale = false;
  private x = 0;
  private foot = 0;
  private bat = { x: 0, y: 0, wide: 0 };
  private lamp = { x: 0, y: 0 };
  /** Where blood runs out of the number. */
  private wounds: [x: number, y: number, far: number][] = [];
  private eyes: [x: number, y: number][] = [];

  build(still: Field, { room, phone }: Place) {
    const { width, height } = still;
    this.x = Math.round(phone ? width / 2 : (room.left + room.right) / 2);
    this.foot = height - 21;
    const { x, foot } = this;
    const r = phone ? 20 : 26;
    const at = { x: x + (phone ? 34 : 47), y: foot - HIGH - (phone ? 4 : -9) };
    moon(still, at.x, at.y, r);
    this.bat = { x: x + 6, y: foot - HIGH - 6, wide: phone ? 58 : 84 };
    hills(still, foot - 22, 15, 41, 2, 4);
    if (!phone) tree(still, x - 118, foot - 12, 78, 5, 23, 1);
    tree(still, x + (phone ? 74 : 122), foot - 8, phone ? 52 : 70, 5, 8, 1);
    for (const [beside, up, size, cross] of GRAVES.slice(0, 8)) grave(still, x + beside, foot + 21 - up, size, cross, 1);
    const ground = hills(still, foot - 2, 6, 17, 1, 5);
    // The light of the lamp lies on the ground, and grass stands in it.
    this.lamp = { x: x - 52, y: foot + 7 };
    for (let px = 0; px < width; px++) {
      for (let y = ground[px] + 1; y < height; y++) {
        const near = Math.exp(-Math.hypot(px - this.lamp.x, (y - this.lamp.y) * 2.4) / 24);
        const under = Math.exp(-Math.hypot(px - at.x, (y - foot) * 3) / 70);
        still.dot(px, y, mix(1 + near * 4.4 + under * 1.5 + (noise(px * 31 + y * 517) - 0.5) * 0.9, px, y));
      }
      if (noise(px * 7 + 3) > 0.45) for (let k = 0; k < 1 + noise(px * 7 + 4) * 3; k++) still.dot(px, ground[px] - k, k > 1 ? 5 : 3);
    }
    for (const [beside, up, size, cross] of GRAVES.slice(8)) grave(still, x + beside, foot + 21 - up + 6, size, cross, 3);
    this.eyes = [[x - 96, foot - 26], [x + 96, foot - 29], [x - 146, foot - 25], [x + 58, foot - 27]];
    this.stone(still);
    this.mound(still);
    lantern(still, this.lamp.x, this.lamp.y);
    fence(still, phone ? 0 : 12, x - 62, height);
    fence(still, x + 62, width, height);
  }

  /** The stone: round at the top, lit by the moon from the right, cracked, and with the number deep in it. */
  private stone(still: Field) {
    const { x, foot } = this;
    const [half, top] = [WIDE / 2, foot - HIGH];
    const edge = (y: number) => (y >= half ? half : Math.sqrt(half ** 2 - (half - y) ** 2) * 0.98);
    for (let y = 0; y < HIGH + 3; y++) {
      const wide = Math.round(edge(y));
      // Its side, to the left of its face.
      for (let k = 1; k <= 6; k++) still.dot(x - wide - k, top + y, k === 6 ? 0 : k === 1 ? 5 : 1);
      for (let k = -wide; k < wide; k++) {
        const near = Math.min(wide - Math.abs(k + 0.5), y >= half ? 99 : half - Math.hypot(k, half - y));
        const light = (k / half) * 1.1 - (y / HIGH) * 0.9;
        const worn = (noise(Math.floor(k / 2) * 91 + Math.floor((top + y) / 2) * 373) - 0.5) * 1.5;
        const shade = near < 1.6 ? (k > -half * 0.5 || y < 6 ? 12.6 : 8) : near < 4.4 ? 2.2 : 4.9 + light + worn;
        still.dot(x + k, top + y, mix(shade, x + k, top + y, near < 4.4 ? 0.3 : 1));
      }
    }
    for (const [from, to, seed] of [[-30, 26, 3], [22, 70, 9], [-26, 74, 5]]) {
      let px = x + from;
      for (let y = 0; y < 13; y++) {
        px += Math.round((noise(seed * 77 + y) - 0.45) * 2.6);
        still.dot(px, top + to + y, 1);
        still.dot(px + 1, top + to + y, 7);
      }
    }
    const [left, high] = [x - Math.round((DIGIT * 3 + 8) / 2), top + 27];
    this.wounds = [];
    for (const [i, one] of ["4", "0", "4"].entries()) {
      const from = left + i * (DIGIT + 4);
      const cut = (cx: number, cy: number, w: number, h: number) => {
        still.rect(from + cx - 1, high + cy - 1, w + 1, h + 1, 0);
        still.rect(from + cx, high + cy, w, h, 13);
      };
      if (one === "4") {
        cut(0, 0, THICK, 16);
        cut(DIGIT - THICK, 0, THICK, TALL);
        cut(0, 11, DIGIT, THICK);
        still.rect(from + DIGIT - THICK, high, THICK, TALL, 13);
        still.rect(from, high, THICK, 12, 13);
        this.wounds.push([from + 2, high + 16, 14 + i * 5], [from + DIGIT - 3, high + TALL, 9 + i * 4]);
      } else {
        still.rect(from + 1, high - 1, DIGIT - 3, 1, 0);
        still.rect(from - 1, high + 1, 1, TALL - 3, 0);
        still.rect(from + 1, high, DIGIT - 2, TALL, 13);
        still.rect(from, high + 1, DIGIT, TALL - 2, 13);
        still.rect(from + THICK, high + THICK, DIGIT - THICK * 2, TALL - THICK * 2, 1);
        still.rect(from + THICK, high + TALL - THICK - 1, DIGIT - THICK * 2, 1, 6);
        this.wounds.push([from + 5, high + TALL, 17], [from + 11, high + TALL, 8]);
      }
    }
    // The lower half of the number is full of blood.
    for (let y = high + 14; y < high + TALL; y++) for (let k = left; k < left + DIGIT * 3 + 8; k++) {
      const up = Math.round(1.4 * Math.sin(k * 0.55) + 0.9 * Math.sin(k * 0.21));
      if (still.at[y * still.width + k] === 13 && y > high + 16 + up) still.dot(k, y, y === high + 17 + up ? 10 : y > high + TALL - 3 ? 7 : 8);
    }
  }

  private mound(still: Field) {
    const { x, foot } = this;
    for (let dy = -8; dy <= 8; dy++) for (let dx = -44; dx <= 44; dx++) {
      const far = Math.hypot(dx / 44, dy / 8);
      if (far > 1) continue;
      const lump = (noise((x + dx) * 13 + dy * 41) - 0.5) * 1.8;
      still.dot(x + dx, foot + 6 + dy, mix(far > 0.86 && dy < 0 ? 6.5 : 3.1 - dy * 0.17 + lump, x + dx, dy + 64));
    }
  }

  paint(field: Field, seconds: number) {
    const { x, foot, lamp } = this;
    bats(field, seconds, this.bat.x + 30, this.bat.y - 6, 80);
    for (const [i, [ex, ey]] of this.eyes.entries()) {
      if (noise(Math.floor(seconds * 0.24 + i * 0.4) + i * 31) < 0.55 || (seconds * 0.6 + i) % 1 < 0.05) continue;
      field.rect(ex, ey, 2, 1, 9);
      field.rect(ex + 4, ey, 2, 1, 9);
    }
    for (const [i, [wx, wy, far]] of this.wounds.entries()) {
      const way = (seconds * 0.16 + i * 0.37) % 1;
      const long = Math.round(far * Math.min(way * 2.4, 1));
      field.rect(wx, wy, 2, long, 8);
      field.rect(wx, wy, 1, long, 9);
      field.rect(wx - (long === far ? 1 : 0), wy + long, long === far ? 4 : 2, 2, 8);
      if (way > 0.45) {
        const y = wy + far + ((way - 0.45) * 13) ** 2;
        if (y < foot + 4) field.rect(wx, Math.round(y), 2, 3, 8);
      }
    }
    this.hand(field, seconds);
    // The lamp flickers.
    const high = 5 + Math.sin(seconds * 13) + Math.sin(seconds * 29) * 0.6;
    for (let j = 0; j < high; j++) field.rect(lamp.x - (j < 3 ? 1 : 0), lamp.y - 5 - j, j < 3 ? 3 : 1, 1, j < 3 ? 13 : 11);
    this.fog(field, seconds);
    this.fly(field, seconds);
  }

  /** Every ten seconds a hand of bones feels its way out of the ground, waves, and gives up. */
  private hand(field: Field, seconds: number) {
    const way = (seconds + 6) % 10;
    if (way > 4.6) return;
    const out = Math.round(12 * Math.min(way / 0.9, 1, (4.6 - way) / 0.7));
    const [x0, y0] = [this.x + 9, this.foot + 7];
    for (let row = 0; row < out; row++) {
      const lean = Math.round(Math.sin(seconds * 5) * (1 - row / 12) * (way > 1 && way < 3.8 ? 2.4 : 0));
      const line = HAND[row];
      for (let k = 0; k < line.length; k++) if (line[k] === "#") field.dot(x0 + k + lean, y0 - out + row, line[k + 1] === "#" ? 12 : 10);
    }
    for (let k = 0; k < 5; k++) field.dot(x0 - 2 + k * 3, y0 + (k & 1), 5);
  }

  /** Banks of fog behind the stone, thick in the middle and thin at their ends. */
  private fog(field: Field, seconds: number) {
    const all = field.width + 120;
    for (let i = 0; i < 15; i++) {
      const [long, thick] = [44 + Math.floor(noise(i * 9 + 60) * 60), 3 + Math.floor(noise(i * 9 + 64) * 4)];
      const middle = this.foot + 7 - Math.floor(noise(i * 9 + 61) * 26);
      const from = Math.round(((noise(i * 9 + 62) * all + seconds * (2 + noise(i * 9 + 63) * 4)) % all) - 100);
      for (let row = -thick; row <= thick; row++) for (let k = 0; k < long; k++) {
        const dense = 1 - Math.hypot((k / long) * 2 - 1, row / (thick + 1));
        const [px, y] = [from + k, middle + row];
        if (y < this.foot + 2 && px > this.x - WIDE / 2 - 7 && px < this.x + WIDE / 2) continue;
        if (dense > 0.45 ? ((px + y) & 1) === 0 : dense > 0.2 ? (px & 1) + (y & 1) === 0 : dense > 0 && (px & 3) + (y & 3) === 0) field.dot(px, y, 4);
      }
    }
  }

  private fly(field: Field, seconds: number) {
    const [turn, beat] = [seconds * 0.62, seconds * 9];
    const [x0, y0] = [Math.round(this.bat.x + Math.sin(turn) * this.bat.wide), Math.round(this.bat.y + Math.sin(turn * 2) * 17 + Math.sin(beat * 0.7) * 1.5)];
    const wings = BAT[[0, 1, 2, 1][Math.floor(beat) % 4]];
    for (let row = 0; row < wings.length; row++) for (let k = 0; k < wings[row].length; k++) {
      if (wings[row][k] === "#") field.dot(x0 + k - 6, y0 + row - 3, wings[row - 1]?.[k] === "#" ? 0 : 5);
    }
    const head = wings.findIndex((line) => line[5] === "#");
    field.dot(x0 - 1, y0 + head - 2, 9);
    field.dot(x0 + 1, y0 + head - 2, 9);
  }
}

/** A small stone or a cross, dark, with the light of the moon on its right side. */
function grave(still: Field, x: number, foot: number, size: number, cross: boolean, ink: number) {
  const [wide, high] = [Math.round(13 * size), Math.round(19 * size)];
  if (cross) {
    const thick = Math.max(Math.round(3 * size), 2);
    const middle = x + (wide >> 1) - (thick >> 1);
    still.rect(middle, foot - high - 2, thick, high + 4, ink);
    still.rect(x, foot - high + Math.round(4 * size), wide, thick, ink);
    still.rect(middle + thick - 1, foot - high - 2, 1, high + 3, ink + 4);
    still.rect(x, foot - high + Math.round(4 * size), wide, 1, ink + 3);
    return;
  }
  for (let y = 0; y < high + 2; y++) {
    const half = y >= wide / 2 ? wide / 2 : Math.sqrt((wide / 2) ** 2 - (wide / 2 - y) ** 2);
    const [from, to] = [Math.round(x + wide / 2 - half), Math.round(x + wide / 2 + half)];
    for (let px = from; px < to; px++) still.dot(px, foot - high + y, px === to - 1 || y === 0 ? ink + 4 : mix(ink + 0.4, px, y));
  }
  still.rect(x + Math.round(wide * 0.3), foot - Math.round(high * 0.55), Math.round(wide * 0.45), 1, 0);
  still.rect(x + Math.round(wide * 0.3), foot - Math.round(high * 0.38), Math.round(wide * 0.45), 1, 0);
}

function lantern(still: Field, x: number, y: number) {
  still.rect(x - 4, y - 12, 9, 13, 0);
  still.rect(x - 3, y - 11, 7, 9, 6);
  still.rect(x - 2, y - 10, 5, 8, 8);
  still.rect(x - 5, y - 13, 11, 2, 5);
  still.rect(x - 2, y - 15, 5, 2, 5);
  still.rect(x - 5, y, 11, 2, 5);
  still.rect(x - 5, y - 13, 11, 1, 10);
  still.line(x - 3, y - 16, x, y - 19, 6);
  still.line(x + 3, y - 16, x, y - 19, 6);
}

/** Iron bars with points, right before the eye. */
function fence(still: Field, from: number, to: number, height: number) {
  for (let x = from; x < to; x += 9) {
    const top = height - 25 - ((x / 9) & 1);
    still.rect(x, top, 2, height - top, 0);
    still.rect(x - 1, top + 2, 4, 2, 0);
    still.rect(x, top - 3, 1, 3, 0);
    still.dot(x + 1, top - 1, 6);
    still.rect(x + 1, top + 4, 1, height - top, 3);
  }
  for (const y of [height - 18, height - 6]) {
    still.rect(from, y, to - from, 2, 0);
    still.rect(from, y, to - from, 1, 3);
  }
}
