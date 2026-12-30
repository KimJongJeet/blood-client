// The rocket of the launchpad: a glass tank that fills with blood, a nose of bone with blood running down it, three fins, and
// a round window in the middle that shows the picture of a coin.

import { CLEAR, drawn, Field, INK, mix, noise, SPILL } from "./pixels";

/** How large it is with its dark outline. `middle` is the column of its needle, `engine` the row its fire begins at. */
export const ROCKET = { wide: 39, high: 75, middle: 19, engine: 69, window: { y: 44, r: 6 } };

const NOSE = [6, 26];
const TANK = [29, 58];
const HALF = 11;

/** Something round with the moon on its right: bone, blood behind glass, and the red paint of the fins. */
const BONE = [5, 7, 8, 9, 10, 11, 11, 12, 12, 12, 13, 13, 13, 12, 10];
const RED = [3, 4, 5, 6, 7, 7, 8, 8, 8, 8, 9, 9, 10, 9, 7];
const FULL = [4, 5, 5, 6, 6, 6, 7, 7, 7, 7, 7, 8, 8, 8, 8, 8, 8, 8, 9, 9, 8, 7, 7];
const round = (inks: number[], u: number) => inks[Math.min(Math.max(Math.round(((u + 1) / 2) * (inks.length - 1)), 0), inks.length - 1)];

/** How far the blood runs down the nose: middle, half width and last row of every run. */
const RUNS: [middle: number, half: number, end: number][] = [[-7, 0.8, 21], [-3, 1, 17], [0, 1, 23], [3, 0.7, 18], [6, 1, 25], [9, 0.7, 21]];

/** Our own drop, for a rocket that carries no coin. */
const DROP = drawn(`
......9......
.....899.....
.....a99.....
....8a999....
....8a999....
...8a99999...
..8addddd99..
..89dd99dd98.
.889ddddd998.
.889dd99dd98.
..89ddddd98..
..78999998...
....77777....`);

/** What a window shows: a small picture and the few colours it is made of. */
export type Face = { picture: Field; colours: Uint32Array };
const COLOURS = 48;

const OURS: Face = { picture: DROP, colours: new Uint32Array(0) };

export class Rocket {
  /** How full its tank is, from 0 to 1. */
  level = 1;
  private readonly hull = new Field(ROCKET.wide, ROCKET.high);
  /** The pixels of the tank: column from the middle, row. */
  private readonly glass: Int8Array;
  /** How high the blood stands in every column of it. */
  private readonly waves = new Int8Array(HALF * 2 + 1);
  private face: Face | null = null;
  /** Where its colours begin behind our inks. */
  private readonly first: number;

  /** Rockets in one picture need a `berth` each, 0 to 4. */
  constructor(berth = 0) {
    this.first = INK.length + berth * COLOURS;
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
        const [inner, outer] = [y < 66 ? 7 : 7 + (y - 65) * 0.9, 10 + 7.4 * Math.min(t * 1.35, 1) ** 0.8];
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
    for (let y = TANK[0]; y <= TANK[1]; y++) for (let x = -HALF; x <= HALF; x++) if (Math.hypot(x, y - window.y) > window.r + 2.7) glass.push(x, y);
    this.glass = Int8Array.from(glass);
    // The window's ring.
    for (let y = -9; y <= 9; y++) {
      for (let x = -9; x <= 9; x++) {
        const far = Math.hypot(x, y);
        if (far > window.r + 2.7 || far <= window.r + 0.5) continue;
        hull.dot(middle + x, window.y + y, far <= window.r + 1.5 ? 1 : round(BONE, (x - y) / 12 + 0.1));
      }
    }
    this.outline();
  }

  /** The picture its window shows from now on, or our own drop. */
  wear(face: Face | null) {
    this.face = face;
  }

  /** Paints it with its upper left corner at `x` and `y`. While it is `filling`, blood falls into the tank. */
  paint(field: Field, x: number, y: number, seconds: number, filling = false) {
    const { glass, waves, level, face, first } = this;
    const middle = x + ROCKET.middle;
    const high = TANK[1] - TANK[0] + 1;
    // Even a full one keeps a little air under its ring.
    const top = TANK[1] + 1 - level * (high - 3);
    for (let k = 0; k < waves.length; k++) waves[k] = Math.round(top + 0.9 * Math.sin(seconds * 4 + k * 0.55));
    for (let k = 0; k < glass.length; k += 2) {
      const dx = glass[k];
      const dy = glass[k + 1];
      const px = middle + dx;
      const py = y + dy;
      if (px < 0 || px >= field.width || py < 0 || py >= field.height) continue;
      const behind = field.at[py * field.width + px];
      const over = dy - waves[dx + HALF];
      // The moon shines through the glass, and through the blood.
      let ink = over < 0 ? (behind > 9 ? 10 + ((px + py) & 1) : behind > 6 ? 5 : 2) : over === 0 ? (behind > 9 ? 13 : 11) : over === 1 ? 9 : FULL[dx + HALF] + (behind > 9 ? 1 : 0);
      if (dx === -HALF) ink = over < 0 ? 4 : 3;
      else if (dx === HALF) ink = over < 0 ? 9 : 7;
      else if (dx === 7 && (dy < 34 || dy > 53) && dy > 30) ink = 13;
      else if (dx === 8 && dy > 31 && dy < 36) ink = 12;
      else if (dx === -9 && dy > 31 && dy < 56 && over > 1) ink = 7;
      field.at[py * field.width + px] = ink;
    }
    // Bubbles, and the blood that falls in.
    if (level > 0.15) {
      for (let i = 0; i < 9; i++) {
        const rise = (seconds * (0.22 + noise(i * 7 + 3) * 0.2) + noise(i * 7 + 1)) % 1;
        const dx = Math.round(noise(i * 7 + 2) * 16 - 8);
        const dy = Math.round(TANK[1] - rise * (level * high - 3));
        if (Math.hypot(dx, dy - ROCKET.window.y) > 9) field.dot(middle + dx, y + dy, 10);
      }
    }
    if (filling) for (let dy = TANK[0]; dy < top; dy++) field.rect(middle - 9, y + dy, 2, 1, (dy + Math.floor(seconds * 24)) % 5 ? 9 : 11);
    field.lay(this.hull, x, y);
    const { window } = ROCKET;
    const { picture, colours } = face ?? OURS;
    if (face) SPILL.set(colours, first);
    for (let j = -window.r; j <= window.r; j++) {
      for (let i = -window.r; i <= window.r; i++) {
        if (Math.hypot(i, j) > window.r + 0.5) continue;
        const ink = picture.at[(j + window.r) * picture.width + i + window.r];
        field.dot(middle + i, y + window.y + j, ink === CLEAR ? 1 : face ? first + ink : ink);
      }
    }
  }

  /** A dark plate on the hull above the window, held by four rivets, for a word that would be lost on the glass. */
  plate(field: Field, x: number, y: number) {
    const { middle, window } = ROCKET;
    const [left, top, wide, high] = [x + middle - 11, y + window.y - window.r - 10, 23, 8];
    field.rect(left, top + 1, wide, high - 2, 1);
    field.rect(left + 1, top, wide - 2, high, 1);
    field.rect(left + 1, top + 1, wide - 2, high - 2, 2);
    // The moon stands on its right.
    field.rect(left + 1, top + 1, wide - 2, 1, 4);
    field.rect(left + wide - 2, top + 1, 1, high - 2, 5);
    for (const at of [left + 2, left + wide - 3]) for (const row of [top + 2, top + high - 3]) field.dot(at, row, 8);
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

/** A coin's picture as small as the window, or null if its pixels may not be read. */
export function reduced(image: HTMLImageElement): Face | null {
  const size = ROCKET.window.r * 2 + 1;
  // Eight times as fine first: a picture made this small in one go is a matter of luck.
  const fine = size * 8;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = fine;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    context.imageSmoothingQuality = "high";
    const cut = Math.min(image.naturalWidth, image.naturalHeight);
    if (!cut) return null;
    context.fillStyle = INK[1];
    context.fillRect(0, 0, fine, fine);
    context.drawImage(image, (image.naturalWidth - cut) / 2, (image.naturalHeight - cut) / 2, cut, cut, 0, 0, fine, fine);
    return shrunk(context.getImageData(0, 0, fine, fine).data, fine, size);
  } catch {
    return null;
  }
}

/** `size` x `size` pixels from `fine` x `fine` in full colour: sharper than they were, or a face would be a stain, and in no
 *  more colours than a rocket has room for. */
export function shrunk(rgba: ArrayLike<number>, fine: number, size: number): Face {
  const step = fine / size;
  const mean = new Float32Array(size * size * 3);
  for (let y = 0; y < fine; y++) {
    for (let x = 0; x < fine; x++) {
      const to = (Math.floor(y / step) * size + Math.floor(x / step)) * 3;
      for (let k = 0; k < 3; k++) mean[to + k] += rgba[(y * fine + x) * 4 + k] / (step * step);
    }
  }
  const at = (x: number, y: number, k: number) => mean[(Math.min(Math.max(y, 0), size - 1) * size + Math.min(Math.max(x, 0), size - 1)) * 3 + k];
  const picture = new Field(size, size);
  const colours: number[] = [];
  const middle = (size - 1) / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (Math.hypot(x - middle, y - middle) > middle + 0.5) continue;
      const [r, g, b] = [0, 1, 2].map((k) => {
        const around = (at(x - 1, y, k) + at(x + 1, y, k) + at(x, y - 1, k) + at(x, y + 1, k)) / 4;
        const crisp = (at(x, y, k) * 1.9 - around * 0.9 - 128) * 1.15 + 128;
        return Math.round(Math.min(Math.max(crisp / 255, 0), 1) * 8) * 31.875;
      });
      const colour = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
      let ink = colours.indexOf(colour);
      if (ink < 0 && colours.length < COLOURS) ink = colours.push(colour) - 1;
      if (ink < 0) ink = nearest(colours, r, g, b);
      picture.dot(x, y, ink);
    }
  }
  return { picture, colours: Uint32Array.from(colours) };
}

function nearest(colours: number[], r: number, g: number, b: number): number {
  let [best, least] = [0, Infinity];
  for (const [i, colour] of colours.entries()) {
    const far = ((colour & 255) - r) ** 2 + (((colour >> 8) & 255) - g) ** 2 + (((colour >> 16) & 255) - b) ** 2;
    if (far < least) [best, least] = [i, far];
  }
  return best;
}
