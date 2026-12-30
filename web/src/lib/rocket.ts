// The rocket of the launchpad: a glass tank that fills with blood, a nose of bone with blood running down it, three fins, and
// a round window in the middle that shows the picture of a coin.

import { CLEAR, drawn, Field, mix, noise } from "./pixels";

/** How large it is with its dark outline. `middle` is the column of its needle, `engine` the row its fire begins at. */
export const ROCKET = { wide: 37, high: 75, middle: 18, engine: 69, window: { y: 43, r: 5 } };

const NOSE = [6, 26];
const TANK = [29, 58];
const HALF = 10;

/** Something round with the moon on its right: bone, blood behind glass, and the red paint of the fins. */
const BONE = [5, 7, 8, 9, 10, 11, 11, 12, 12, 12, 13, 13, 13, 12, 10];
const RED = [3, 4, 5, 6, 7, 7, 8, 8, 8, 8, 9, 9, 10, 9, 7];
const FULL = [4, 5, 5, 6, 6, 7, 7, 7, 7, 7, 8, 8, 8, 8, 8, 8, 9, 9, 8, 7, 7];
const round = (inks: number[], u: number) => inks[Math.min(Math.max(Math.round(((u + 1) / 2) * (inks.length - 1)), 0), inks.length - 1)];

/** How far the blood runs down the nose: middle, half width and last row of every run. */
const RUNS: [middle: number, half: number, end: number][] = [[-6, 0.8, 21], [-3, 1, 17], [0, 1, 23], [3, 0.7, 18], [5, 1, 25], [8, 0.7, 21]];

/** Our own drop, for a rocket that carries no coin. */
const DROP = drawn(`
.....9.....
....899....
....a99....
...8a999...
..8a99999..
.89dddd998.
.89d999d98.
.89dddd998.
.89d999d98.
..8dddd98..
...78877...`);

export class Rocket {
  /** How full its tank is, from 0 to 1. */
  level = 1;
  private readonly hull = new Field(ROCKET.wide, ROCKET.high);
  /** The pixels of the tank: column from the middle, row. */
  private readonly glass: Int8Array;
  private face: Field = DROP;

  constructor() {
    const { hull } = this;
    const { middle, window } = ROCKET;
    const row = (y: number, half: number, ink: (u: number, x: number) => number) => {
      const wide = Math.round(half);
      for (let x = -wide; x <= wide; x++) hull.dot(middle + x, y, ink(x / Math.max(half, 1), x));
    };
    // The fins at both sides, behind the body.
    const fin = (side: number) => {
      const at = (x: number) => middle + side * x;
      for (let y = 49; y < ROCKET.high - 1; y++) {
        const t = (y - 49) / (ROCKET.high - 50);
        const [inner, outer] = [y < 66 ? 7 : 7 + (y - 65) * 0.9, 9 + 7.4 * Math.min(t * 1.35, 1) ** 0.8];
        for (let x = Math.round(inner); x <= Math.round(outer); x++) {
          const edge = x === Math.round(outer);
          hull.dot(at(x), y, side > 0 ? (edge ? 11 : x > outer - 3 ? 9 : 8) : edge ? 8 : x > outer - 3 ? 6 : 5);
        }
      }
    };
    fin(-1);
    fin(1);
    // The needle and the nose.
    for (let y = 1; y < NOSE[0]; y++) hull.dot(middle, y, y < 3 ? 13 : 11);
    for (let y = NOSE[0]; y <= NOSE[1]; y++) {
      const half = HALF * Math.sin((Math.PI / 2) * ((y - NOSE[0] + 1) / (NOSE[1] - NOSE[0] + 1))) ** 1.12;
      row(y, half, (u, x) => {
        const run = RUNS.find(([at, wide, end]) => Math.abs(x - at) <= wide && y <= end);
        const wet = y < 14 + Math.round(1.4 * Math.cos(x * 1.3)) || run;
        return wet ? (run && y === run[2] ? 9 : round(RED, u)) : round(BONE, u);
      });
    }
    // The rings that hold the glass.
    for (const y of [NOSE[1] + 1, TANK[1] + 2]) {
      row(y, HALF, (u) => round(BONE, u) - 1);
      row(y - 1 + (y > 40 ? 0 : 2), HALF, (u) => Math.max(round(BONE, u) - 6, 1));
    }
    // The engine: a skirt that narrows, and a bell.
    for (let y = TANK[1] + 3; y < 66; y++) row(y, HALF - (y - TANK[1] - 2) * 0.5, (u) => round(BONE, u) - (y % 3 === 0 ? 3 : 0));
    for (let y = 66; y < ROCKET.engine; y++) row(y, 3.6 + (y - 66) * 0.9, (u) => Math.max(round(BONE, u) - 5, 1));
    // The third fin points at us.
    for (let y = 56; y < ROCKET.high - 1; y++) for (let x = -1; x <= 1; x++) if (y > 57 || x === 0) hull.dot(middle + x, y, x > 0 ? 11 : x ? 6 : 8);

    const glass: number[] = [];
    for (let y = TANK[0]; y <= TANK[1]; y++) for (let x = -HALF; x <= HALF; x++) if (Math.hypot(x, y - window.y) > window.r + 2.3) glass.push(x, y);
    this.glass = Int8Array.from(glass);
    // The window's ring.
    for (let y = -7; y <= 7; y++) {
      for (let x = -7; x <= 7; x++) {
        const far = Math.hypot(x, y);
        if (far > 7.4 || far <= window.r + 0.5) continue;
        hull.dot(middle + x, window.y + y, far < window.r + 1.2 ? 2 : round(BONE, (x - y) / 10 + 0.1));
      }
    }
    this.outline();
  }

  /** The picture its window shows from now on, or our own drop. */
  wear(face: Field | null) {
    this.face = face ?? DROP;
  }

  /** Paints it with its upper left corner at `x` and `y`. While it is `filling`, blood falls into the tank. */
  paint(field: Field, x: number, y: number, seconds: number, filling = false) {
    const { glass, level, face } = this;
    const middle = x + ROCKET.middle;
    const high = TANK[1] - TANK[0] + 1;
    // Even a full one keeps a little air under its ring.
    const top = TANK[1] + 1 - level * (high - 3);
    for (let k = 0; k < glass.length; k += 2) {
      const [dx, dy] = [glass[k], glass[k + 1]];
      const [px, py] = [middle + dx, y + dy];
      if (px < 0 || px >= field.width || py < 0 || py >= field.height) continue;
      const behind = field.at[py * field.width + px];
      const over = dy - Math.round(top + 0.9 * Math.sin(seconds * 4 + dx * 0.55));
      // The moon shines through the glass, and through the blood.
      let ink = over < 0 ? (behind > 9 ? 8 : behind > 6 ? 5 : 2) : over === 0 ? 11 : over === 1 ? 9 : FULL[dx + HALF] + (behind > 9 ? 1 : 0);
      if (dx === -HALF) ink = over < 0 ? 4 : 3;
      else if (dx === HALF) ink = over < 0 ? 9 : 7;
      else if (dx === 6 && (dy < 34 || dy > 52) && dy > 30) ink = 12;
      else if (dx === 7 && dy > 31 && dy < 36) ink = 11;
      else if (dx === -8 && dy > 31 && dy < 55 && over > 1) ink = 7;
      field.at[py * field.width + px] = ink;
    }
    // Bubbles, and the blood that falls in.
    if (level > 0.15) {
      for (let i = 0; i < 9; i++) {
        const rise = (seconds * (0.22 + noise(i * 7 + 3) * 0.2) + noise(i * 7 + 1)) % 1;
        const dx = Math.round(noise(i * 7 + 2) * 16 - 8);
        const dy = Math.round(TANK[1] - rise * (level * high - 3));
        if (Math.hypot(dx, dy - ROCKET.window.y) > 8) field.dot(middle + dx, y + dy, 10);
      }
    }
    if (filling) for (let dy = TANK[0]; dy < top; dy++) field.dot(middle - 8, y + dy, (dy + Math.floor(seconds * 24)) % 5 ? 9 : 11);
    field.lay(this.hull, x, y);
    const { window } = ROCKET;
    for (let j = -window.r; j <= window.r; j++) {
      for (let i = -window.r; i <= window.r; i++) {
        if (Math.hypot(i, j) > window.r + 0.5) continue;
        const ink = face.at[(j + window.r) * face.width + i + window.r];
        field.dot(middle + i, y + window.y + j, ink === CLEAR ? 1 : ink);
      }
    }
  }

  /** A dark line around it, so that bone stands out before the moon. */
  private outline() {
    const { hull, glass } = this;
    const solid = new Uint8Array(hull.at.length);
    for (let i = 0; i < hull.at.length; i++) solid[i] = hull.at[i] === CLEAR ? 0 : 1;
    for (let k = 0; k < glass.length; k += 2) solid[glass[k + 1] * hull.width + ROCKET.middle + glass[k]] = 1;
    for (let y = -ROCKET.window.r; y <= ROCKET.window.r; y++) for (let x = -ROCKET.window.r; x <= ROCKET.window.r; x++) solid[(ROCKET.window.y + y) * hull.width + ROCKET.middle + x] = 1;
    for (let y = 0; y < hull.height; y++) {
      for (let x = 0; x < hull.width; x++) {
        if (solid[y * hull.width + x]) continue;
        const beside = (x > 0 && solid[y * hull.width + x - 1]) || (x < hull.width - 1 && solid[y * hull.width + x + 1]) || (y > 0 && solid[(y - 1) * hull.width + x]) || (y < hull.height - 1 && solid[(y + 1) * hull.width + x]);
        if (beside) hull.dot(x, y, 1);
      }
    }
  }
}

/** The fire under the engine, `long` pixels of it, its upper end at `x` and `y`. */
export function fire(field: Field, x: number, y: number, long: number, seconds: number, wide = 5) {
  const beat = Math.floor(seconds * 18);
  for (let k = 0; k < long; k++) {
    const t = k / long;
    const half = wide * (0.8 + 0.5 * Math.sin(Math.min(t * 3.2, 1) * 1.6)) * (1 - t) ** 0.62 + noise(beat * 31 + k * 7) * 1.4 - 0.4;
    for (let i = -Math.ceil(half); i <= Math.ceil(half); i++) {
      const u = Math.abs(i + (noise(beat * 17 + k * 3) - 0.5) * 1.2) / Math.max(half, 0.6);
      if (u > 1) continue;
      field.dot(x + i, y + k, mix(13.4 - 4.4 * u - 4.6 * t, x + i, y + k, 0.9));
    }
  }
}

/** A coin's picture in our inks and small enough for the window, or null if its pixels may not be read. */
export function reduced(face: HTMLImageElement): Field | null {
  const size = ROCKET.window.r * 2 + 1;
  // Four times as fine first: a picture made this small in one go is a matter of luck.
  const fine = size * 4;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = fine;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    context.imageSmoothingQuality = "high";
    const cut = Math.min(face.naturalWidth, face.naturalHeight);
    if (!cut) return null;
    context.drawImage(face, (face.naturalWidth - cut) / 2, (face.naturalHeight - cut) / 2, cut, cut, 0, 0, fine, fine);
    return inked(context.getImageData(0, 0, fine, fine).data, fine, size);
  } catch {
    return null;
  }
}

/** `size` x `size` pixels in our inks from a picture of `fine` x `fine` in full colour. The darkest of it becomes black and the
 *  lightest bone, so that a dull picture is seen too. */
export function inked(rgba: ArrayLike<number>, fine: number, size: number): Field {
  const light = new Float32Array(size * size);
  const step = fine / size;
  for (let y = 0; y < fine; y++) {
    for (let x = 0; x < fine; x++) {
      const i = (y * fine + x) * 4;
      const clear = rgba[i + 3] / 255;
      light[Math.floor(y / step) * size + Math.floor(x / step)] += ((rgba[i] * 0.3 + rgba[i + 1] * 0.59 + rgba[i + 2] * 0.11) * clear) / 255 / (step * step);
    }
  }
  const [low, high] = [Math.min(...light), Math.max(...light)];
  const field = new Field(size, size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) field.dot(x, y, Math.round(1 + 12 * ((light[y * size + x] - low) / Math.max(high - low, 0.12))));
  return field;
}
