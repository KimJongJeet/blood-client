// The night of /rpc: a gothic tower full of servers in the moonlight, with roots of blood and a heart in its chest. A clot
// comes in through a root for every block of the chain, and the heart beats for every leader. A vein leads from the field of
// the page into the tower: a question runs up to the heart in it, and its answer back.

import { HEART } from "./art";
import type { Place, Show } from "./panorama";
import { drawn, type Field, noise, wavy } from "./pixels";
import { hills, moon } from "./scenery";

type Way = [x: number, y: number][];
/** What runs through a vein. A question is bone white, and turns round at the heart once its answer is there. */
type Clot = { way: Way; at: number; pace: number; question?: { answered: boolean; back: boolean } };
type Lamp = { x: number; y: number; wide: number; ink: number; phase: number; deep: number };

const BIG = drawn(HEART);
const BATS = [["#.....#", "##.#.##", ".#####.", "...#..."], ["...#...", ".#####.", "##.#.##", "#.....#"]];
/** Blocks in a leader's turn. */
const TURN = 4;

export class Tower implements Show {
  glow = 5.6;
  stale = false;
  drops = 0;
  private lamps: Lamp[] = [];
  private roots: Way[] = [];
  private wire: Way = [];
  private clots: Clot[] = [];
  private heart = { x: 0, y: 0 };
  private moon = { x: 0, y: 0, r: 0 };
  private pump = 0;
  private flash = 0;
  /** Where the vein comes out of the field, in pixels of the picture. */
  plug?: { x: number; y: number };
  /** Seconds since the last beats, for the light that runs down through the floors. */
  private waves: number[] = [];

  /** A block was made in this slot. */
  block(slot: number) {
    const way = this.roots[slot % Math.max(this.roots.length, 1)];
    if (way && this.clots.length < 40) this.clots.push({ way, at: 0, pace: 62 });
    if (slot % TURN === 0) {
      this.pump = 1;
      this.waves = [0, ...this.waves].slice(0, 3);
    }
  }

  /** The visitor asks. What comes back is called once the answer is there. */
  ask(): () => void {
    const question = { answered: false, back: false };
    if (this.wire.length) this.clots.push({ way: this.wire, at: 0, pace: 190, question });
    return () => void (question.answered = true);
  }

  build(still: Field, { words, room, phone }: Place) {
    const wide = room.right - room.left;
    const ground = Math.min(still.height - 25, room.bottom + (phone ? -8 : 0));
    const middle = Math.round(room.left + wide * (phone ? 0.56 : 0.6));
    const tall = ground - room.top - (phone ? 6 : 0);
    this.lamps = [];
    this.moon = { x: middle - 33, y: Math.round(ground - tall * 0.62), r: Math.round(Math.min(tall * 0.25, 27)) };
    moon(still, this.moon.x, this.moon.y, this.moon.r);
    hills(still, ground - 3, 13, 31, 2, 5);
    hills(still, ground + 2, 5, 9, 1, 4);
    this.earth(still, ground);

    // Low walls and towers first, the great one before them.
    this.stand(still, middle + 41, ground, 19, 24, 0, 1);
    this.stand(still, middle - 47, ground, 14, 30, 15, 2);
    this.stand(still, middle + 21, ground, 18, Math.round(tall * 0.42), 22, 3);
    this.stand(still, middle - 35, ground, 13, Math.round(tall * 0.36), 18, 4);
    this.great(still, middle, ground, Math.round(tall * 0.64), Math.round(tall * 0.34));
    this.graves(still, words, ground);

    // Roots, from the edges of the picture to its gate, and from there up to the heart.
    const gate: [number, number] = [middle, ground + 2];
    const up: [number, number] = [this.heart.x, this.heart.y + 4];
    const foot = still.height + 1;
    this.roots = [
      [[still.width + 2, ground + 11], [middle + 58, ground + 13], [middle + 20, ground + 8], gate, up],
      [[middle + 44, foot], [middle + 32, ground + 16], [middle + 9, ground + 10], gate, up],
      [[middle - 38, foot], [middle - 26, ground + 17], [middle - 8, ground + 9], gate, up],
      [[middle - 4, foot], [middle + 3, ground + 15], gate, up],
    ].map((corners, i) => way(corners as Way, 20 + i * 7));
    const { x, y } = this.plug ?? { x: phone ? words.left : words.right, y: words.bottom - 7 };
    const field: Way = phone ? [[x, y], [room.left - 6, y], [room.left - 6, ground + 6]] : [[x, y], [x + 7, y], [x + 7, ground - 2], [x + 12, ground + 7]];
    this.wire = way([...field, [middle - 20, ground + 7], gate, up], 3, 1.2);
    for (const root of [...this.roots, this.wire]) for (const [x, y] of root) this.vein(still, x, y, root === this.wire);
  }

  paint(field: Field, seconds: number, step: number) {
    this.pump = Math.max(this.pump - step * 2.6, 0);
    this.flash = Math.max(this.flash - step * 1.5, 0);
    for (let i = 0; i < this.waves.length; i++) this.waves[i] += step;
    this.bats(field, seconds);
    for (const { x, y, wide, ink, phase, deep } of this.lamps) {
      let lit = this.flash;
      for (const age of this.waves) {
        const since = age - deep * 0.011;
        if (since > 0 && since < 0.5) lit = Math.max(lit, 1 - since * 2);
      }
      const on = Math.sin(seconds * (1.4 + phase) + phase * 40) > -0.5;
      field.rect(x, y, wide, 1, lit > 0.12 ? Math.round(ink + (12.4 - ink) * lit) : on ? ink : 4);
    }
    this.flow(field, step);
    this.beat(field);
  }

  // What stands still.

  /** Earth, cut open: darker the deeper, with stones in it. */
  private earth(still: Field, ground: number) {
    for (let y = ground + 3; y < still.height; y++) for (let x = 0; x < still.width; x++) if (noise(x * 37 + y * 911) > 0.955) still.rect(x, y, noise(x * 3 + y) > 0.5 ? 2 : 1, 1, 2);
  }

  private vein(still: Field, x: number, y: number, thick: boolean) {
    for (const [i, j, ink] of thick ? [[-1, 0, 7], [1, 0, 4], [0, -1, 7], [0, 1, 4]] : [[-1, 0, 4], [1, 0, 3], [0, -1, 4]]) if (still.at[(y + j) * still.width + x + i] < ink) still.dot(x + i, y + j, ink);
    still.dot(x, y, thick ? 5 : 6);
  }

  /** Stone between two edges, the left one in the moonlight. */
  private stone(still: Field, x: number, y: number, wide: number, high: number) {
    for (let j = 0; j < high; j++) for (let i = 0; i < wide; i++) still.dot(x + i, y + j, i === 0 ? 7 : i === 1 ? 4 : i >= wide - 1 ? 0 : noise((x + i + ((y + j) >> 2) * 5) * 13 + ((y + j) >> 1) * 401) > 0.9 ? 2 : 1);
  }

  /** A roof that gets steeper up to its point, with a cross on top. */
  private spire(still: Field, x: number, y: number, wide: number, high: number) {
    for (let j = 0; j < high; j++) {
      const half = Math.max((wide / 2) * (1 - j / high) ** 1.7, 0.6);
      const [from, to] = [Math.round(x - half), Math.round(x + half)];
      for (let i = from; i < to; i++) still.dot(i, y - j, j % 3 === 0 && i < x ? 2 : 0);
      still.dot(from, y - j, 8);
      if (j % 6 === 3 && half > 2) {
        still.dot(from - 1, y - j, 7);
        still.dot(to, y - j, 2);
      }
    }
    still.rect(Math.round(x), y - high - 5, 1, 6, 1);
    still.rect(Math.round(x) - 1, y - high - 3, 3, 1, 1);
    still.dot(Math.round(x), y - high - 5, 8);
  }

  /** Servers in a rack: blades with their lamps. `deep` is how far they are below the heart. */
  private rack(still: Field, x: number, y: number, wide: number, high: number, seed: number) {
    still.rect(x, y, wide, high, 0);
    for (let j = 0, n = 0; j + 3 <= high; j += 4, n++) {
      still.rect(x, y + j, wide, 3, 2);
      still.rect(x, y + j, wide, 1, 5);
      still.rect(x + wide - 1, y + j, 1, 3, 3);
      const pick = noise(seed * 31 + n * 7);
      const deep = Math.abs(y + j - this.heart.y);
      const lamp = (at: number, long: number, ink: number, k: number) => this.lamps.push({ x: x + at, y: y + j + 1, wide: long, ink, phase: noise(seed * 17 + n * 5 + k), deep });
      lamp(1, 1, pick > 0.5 ? 11 : 9, 1);
      if (wide > 6) lamp(3, 1, pick > 0.3 ? 9 : 8, 2);
      if (wide > 8) lamp(5 + Math.floor(pick * 2), Math.max(Math.floor((wide - 8) * (0.4 + 0.6 * pick)), 1), pick > 0.7 ? 10 : 8, 3);
    }
  }

  /** A smaller tower: a rack behind stone, a roof on it or battlements. */
  private stand(still: Field, x: number, ground: number, wide: number, high: number, roof: number, seed: number) {
    const top = ground - high;
    this.stone(still, x, top, wide, high + 2);
    still.rect(x - 1, top, wide + 2, 2, 1);
    still.rect(x - 1, top, wide + 2, 1, 6);
    if (roof) this.spire(still, x + wide / 2, top - 1, wide + 3, roof);
    else for (let k = x - 1; k < x + wide; k += 5) {
      still.rect(k, top - 3, 3, 3, 1);
      still.rect(k, top - 3, 3, 1, 6);
      still.rect(k, top - 3, 1, 3, 6);
    }
    this.rack(still, x + 3, top + 5, wide - 5, high - 10, seed);
  }

  /** The great tower: racks on both sides of the vein, the heart above them behind a pointed window. */
  private great(still: Field, middle: number, ground: number, high: number, roof: number) {
    const half = 21;
    const top = ground - high;
    this.heart = { x: middle, y: top + 15 };
    for (const side of [-1, 1]) {
      // Buttresses that lean on it, and a small spire on each.
      const x = middle + side * (half + 2);
      this.stone(still, side < 0 ? x - 3 : x - 2, top + 16, 6, high - 14);
      this.spire(still, x + (side < 0 ? 0 : 1), top + 15, 8, 13);
    }
    this.stone(still, middle - half, top, half * 2 + 1, high + 2);
    this.spire(still, middle + 0.5, top - 1, half * 2 + 5, roof);
    // A small lit window in the roof, and a turret on every corner.
    for (const [j, half] of [[8, 0], [7, 1], [6, 1], [5, 1], [4, 1]]) still.rect(middle - half, top - j, half * 2 + 1, 1, j > 6 ? 10 : 11);
    for (const side of [-1, 1]) {
      this.stone(still, middle + side * (half - 1) - 2, top - 8, 5, 9);
      this.spire(still, middle + side * (half - 1) + 0.5, top - 9, 7, 12);
    }
    still.rect(middle - half - 1, top, half * 2 + 3, 2, 1);
    still.rect(middle - half - 1, top, half * 2 + 3, 1, 7);

    // The window: a pointed arch with light behind the heart.
    const { y } = this.heart;
    for (let j = -12; j <= 9; j++) {
      const open = j < 0 ? Math.round(11 * Math.sqrt(Math.max(1 - (j / 12.5) ** 2, 0)) ** 1.25) : 11;
      for (let i = -open; i <= open; i++) {
        const far = Math.hypot(i, j * 1.1);
        still.dot(middle + i, y + j, Math.abs(i) === open || j === 9 ? 8 : far < 7.5 ? 5 : far < 9.5 ? 4 : 3);
      }
    }
    // Floors.
    const first = y + 13;
    const floors = Math.max(Math.floor((ground - 6 - first) / 13), 1);
    const each = Math.floor((ground - 6 - first) / floors);
    const blades = Math.floor((each - 1) / 4) * 4 - 1;
    for (let k = 0; k < floors; k++) {
      const floor = first + k * each;
      this.rack(still, middle - half + 4, floor, 14, blades + 1, floor);
      this.rack(still, middle + 4, floor, 14, blades + 1, floor + 1);
      still.rect(middle - half + 3, floor + blades + 1, half * 2 - 5, 1, 3);
    }
    still.rect(middle - 2, y + 10, 5, ground - y - 8, 0);
    // The gate.
    still.rect(middle - 5, ground - 5, 11, 7, 0);
    still.rect(middle - 4, ground - 6, 9, 1, 7);
  }

  /** Graves on the hill, some of them crosses. */
  private graves(still: Field, words: Place["words"], ground: number) {
    for (const [i, at] of [0.02, 0.17, 0.3, 0.52, 0.66, 0.9].entries()) {
      const x = Math.round(words.left + (words.right - words.left) * at);
      const foot = ground + 5 + (i % 3) * 3;
      const high = 9 + Math.round(noise(i + 60) * 4);
      if (i % 3 === 1) {
        still.rect(x + 3, foot - high - 2, 3, high + 2, 3);
        still.rect(x, foot - high + 1, 9, 3, 3);
        still.rect(x, foot - high + 1, 9, 1, 6);
        still.rect(x + 3, foot - high - 2, 1, high + 2, 6);
        still.rect(x + 3, foot - high - 2, 3, 1, 7);
        still.rect(x + 1, foot, 7, 1, 2);
        continue;
      }
      still.rect(x, foot - high + 2, 9, high - 2, 3);
      still.rect(x + 1, foot - high + 1, 7, 1, 3);
      still.rect(x + 2, foot - high, 5, 1, 7);
      still.dot(x + 1, foot - high + 1, 7);
      still.rect(x, foot - high + 2, 1, high - 2, 6);
      still.rect(x + 7, foot - high + 2, 2, high - 2, 2);
      still.rect(x + 3, foot - high + 4, 3, 1, 1);
      still.rect(x + 3, foot - high + 6, 3, 1, 1);
      still.rect(x - 1, foot, 11, 1, 2);
    }
  }

  // What moves.

  private flow(field: Field, step: number) {
    this.clots = this.clots.filter((clot) => {
      const { way, question } = clot;
      const last = way.length - 1;
      clot.at += clot.pace * step * (question?.back ? -1 : 1);
      if (question && !question.back && clot.at >= last) {
        clot.at = last;
        if (!question.answered) return true;
        question.back = true;
        this.flash = 1;
      }
      if (clot.at < 0 || clot.at > last) return false;
      const long = question ? 9 : 5;
      for (let k = long; k >= 0; k--) {
        const spot = way[Math.min(Math.max(Math.round(clot.at) + (question?.back ? k : -k), 0), last)];
        const ink = question ? (k < 3 ? 13 : k < 6 ? 11 : 10) : k < 2 ? 10 : k < 4 ? 9 : 8;
        field.dot(spot[0], spot[1], ink);
        if (k < (question ? 4 : 2)) {
          field.dot(spot[0] + 1, spot[1], ink - 1);
          field.dot(spot[0], spot[1] - 1, ink - 1);
          if (question) {
            field.dot(spot[0] - 1, spot[1], ink - 1);
            field.dot(spot[0], spot[1] + 1, ink - 1);
          }
        }
      }
      return true;
    });
  }

  /** It swells by a pixel, and its light fills the window. */
  private beat(field: Field) {
    const { x, y } = this.heart;
    const big = this.pump > 0.45 || this.flash > 0.4 ? 1.35 : this.pump > 0.15 ? 1.18 : 1;
    const [wide, high] = [Math.round(BIG.width * big), Math.round(BIG.height * big)];
    const lit = this.flash > 0.4 ? 3 : this.pump > 0.45 ? 1 : 0;
    for (let j = 0; j < high; j++) {
      for (let i = 0; i < wide; i++) {
        const ink = BIG.at[Math.floor((j / high) * BIG.height) * BIG.width + Math.floor((i / wide) * BIG.width)];
        if (ink < 14) field.dot(x - (wide >> 1) + i, y - (high >> 1) + j, Math.min(ink + lit, 13));
      }
    }
  }

  private bats(field: Field, seconds: number) {
    const along = ((seconds + 6) % 21) / 11;
    if (along > 1) return;
    for (let i = 0; i < 4; i++) {
      const x = Math.round(this.moon.x + this.moon.r * (2.2 - 4.8 * along) + i * 9 + Math.sin(seconds + i * 2) * 2);
      const y = Math.round(this.moon.y - this.moon.r * 0.5 + (i % 2) * 7 - i * 3 + Math.sin(seconds * 1.4 + i) * 2);
      for (const [row, line] of BATS[Math.floor(seconds * 7 + i * 0.6) % 2].entries()) for (let k = 0; k < line.length; k++) if (line[k] === "#") field.dot(x + k, y + row, 0);
    }
  }
}

/** Every pixel of a bent line through these corners. */
function way(corners: Way, seed: number, wild = 3.4): Way {
  const spots: Way = [];
  for (let c = 0; c + 1 < corners.length; c++) {
    const [[x0, y0], [x1, y1]] = [corners[c], corners[c + 1]];
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    const flat = Math.abs(x1 - x0) > Math.abs(y1 - y0);
    // The last stretch goes up inside the tower, straight as a pipe.
    const bend = c + 2 === corners.length ? 0 : wild;
    for (let k = 0; k < steps; k++) {
      const t = k / steps;
      const off = Math.round((wavy((k + c * 40) / 7, seed) - 0.5) * bend * Math.sin(Math.PI * t) * 2);
      spots.push([Math.round(x0 + (x1 - x0) * t) + (flat ? 0 : off), Math.round(y0 + (y1 - y0) * t) + (flat ? off : 0)]);
    }
  }
  return spots;
}
