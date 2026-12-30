// The picture of the front page: blood runs down the moon into the sea, a castle stands on its cliff and a ship is under
// way. It is painted into a field of numbers, each of them one of a few inks, so nothing in it is smoother than a pixel.
// What moves in it is the network: a drop falls for every block that passed, a star flares up when its node answers.

import { bank } from "./clouds";
import { Drips, type Drip, fringe } from "./drips";
import { Field, mix, noise, wavy } from "./pixels";

/** A box of the page in pixels of the picture. */
export type Box = { left: number; top: number; right: number; bottom: number };
export type Stage = {
  /** The room the page leaves for the picture, under the words. */
  room: Box;
  /** Where the words stand: no star shines through them. */
  words: { left: number; top: number; right: number; bottom: number };
  /** Where the letters of the headline end: blood runs from there. */
  letters: [x: number, y: number][];
  /** The largest radius the moon may have. */
  moon?: number;
};

type Ring = { x: number; y: number; age: number };
type Dash = { x: number; y: number; long: number; ink: number; phase: number };
type Star = { x: number; y: number; ink: number; plus: boolean; lit: number };

const STARS = 170;

/** Where the blood on the moon ends, for a moon of 26 pixels: middle, half width and end of every run. */
const RUNS: [middle: number, half: number, end: number][] = [[-17, 1.8, 0], [-9, 2.3, 13], [-1.5, 1.6, -6], [6, 2.3, 21], [15, 1.9, 4]];
const CRATERS: [x: number, y: number, r: number][] = [[-12, 14, 4], [4, 7, 5], [-19, 5, 2.4], [15, 15, 3], [-3, 20, 2.6], [20, -1, 2.4], [-6, 3, 1.8]];

/** A bat near, further off and far away, each with its wings up and down. */
const BATS = [
  [["#.......#", "##.#.#.##", ".#######.", "...###...", "....#...."], ["...#.#...", ".#######.", "##.###.##", "#...#...#", "........."]],
  [["#...#", "#####", "..#.."], ["..#..", "#####", "#...#"]],
  [["#.#", ".#."], [".#.", "#.#"]],
];
/** How the flock flies behind the first of them. Two alone before the moon would look like its eyes. */
const FLOCK: [x: number, y: number, size: number][] = [[0, 0, 0], [12, -9, 1], [13, 5, 1], [21, -4, 1], [23, -14, 2], [28, 3, 2], [32, -9, 2]];

export class Shore {
  private stage!: Stage;
  private width = 0;
  private height = 0;
  private horizon = 0;
  private moon = { x: 0, y: 0, r: 0 };
  /** What never moves: sky, moon, clouds and sea, and the cliff with its castle before them. */
  private still!: Field;
  private front!: Field;
  private panes: [x: number, y: number, high: number][] = [];
  private frame!: Field;
  private ship: Field[] = [];
  private cliff: number[] = [];
  private stars: Star[] = [];
  private dashes: Dash[] = [];
  private drips!: Drips;
  private rings: Ring[] = [];
  private painted = 0;

  /** Whether the picture was set up for a panel of this size. */
  fits(field: Field): boolean {
    return field.width === this.width && field.height === this.height;
  }

  /** Sets the picture up for a panel of this size. */
  build({ width, height }: Field, stage: Stage) {
    this.stage = stage;
    this.width = width;
    this.height = height;
    const { room } = stage;
    const wide = room.right - room.left;
    this.horizon = Math.round(Math.min(height - 28, room.bottom - Math.min(20, (room.bottom - room.top) * 0.27)));
    const r = Math.round(Math.min(Math.max(wide * 0.178, 17), stage.moon ?? 27, (this.horizon - room.top) * 0.45));
    this.moon = { x: Math.round(room.right - r * 2.2), y: this.horizon - r - Math.round(r * 0.18), r };
    this.still = new Field(width, height, 0);
    this.sky();
    this.shine();
    this.clouds();
    this.sea();
    this.rock();
    this.castle();
    this.ship = [0, 1].map((flag) => vessel(flag));
    this.scatter();
    this.rings = [];
  }

  /** So many blocks passed since the last call: as many drops fall within the next second. */
  bleed(blocks: number) {
    this.drips?.bleed(blocks);
  }

  /** The nodes with these numbers answered. */
  flare(ids: number[]) {
    for (const id of ids) if (this.stars.length) this.stars[id % this.stars.length].lit = 1;
  }

  paint(frame: Field, seconds: number) {
    const step = Math.min(Math.max(seconds - this.painted, 0), 0.1);
    this.painted = seconds;
    this.frame = frame;
    const { horizon, moon } = this;
    frame.at.set(this.still.at);

    for (const star of this.stars) {
      star.lit = Math.max(star.lit - step * 1.4, 0);
      const ink = star.lit > 0 ? Math.round(star.ink + (13 - star.ink) * star.lit) : star.ink;
      frame.dot(star.x, star.y, ink);
      if (star.plus) for (const [x, y] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) frame.dot(star.x + x, star.y + y, ink - 1);
    }
    this.runs(seconds);
    frame.lay(this.front, 0, 0);
    this.windows(seconds);
    this.water(seconds);
    this.bats(seconds);

    const { room } = this.stage;
    const at = { x: Math.round(room.left + Math.max((moon.x - moon.r - room.left - SHIP.wide) * 0.42, -3)), y: horizon + 11 + Math.round(Math.sin(seconds * 1.15)) };
    this.wake(at.x, horizon + 11, seconds);
    frame.lay(this.ship[Math.floor(seconds * 3) % 2], at.x, at.y - SHIP.water);
    this.fall(step);
  }

  // What stands still.

  private sky() {
    const { still, horizon, moon } = this;
    for (let y = 0; y < horizon; y++) {
      for (let x = 0; x < still.width; x++) {
        const far = Math.max(Math.hypot(x - moon.x, y - moon.y) - moon.r, 0);
        const shade = 0.2 + 6.2 * (y / horizon) ** 2.3 + 2.2 * Math.exp(-far / 9) + 1.7 * Math.exp(-far / 30);
        still.dot(x, y, mix(Math.min(shade, 9.4), x, y));
      }
    }
  }

  /** The moon without the blood on it. */
  private shine() {
    const { still, moon } = this;
    const scale = moon.r / 26;
    for (let y = -moon.r; y <= moon.r; y++) {
      for (let x = -moon.r; x <= moon.r; x++) {
        const far = Math.hypot(x, y);
        if (far > moon.r + 0.3) continue;
        const side = (x * 0.62 + y * 0.78) / moon.r;
        let shade = side < -0.5 ? 13 : side > 0.62 ? 11 : side > 0.4 ? 11.6 : 12.2;
        for (const [cx, cy, r] of CRATERS) {
          const [dx, dy] = [x - cx * scale, y - cy * scale];
          const deep = Math.hypot(dx, dy) - r * scale;
          if (deep < 0) shade = dx + dy < -r * scale * 0.5 ? 10 : 11;
          else if (deep < 1.1 && dx + dy > 0) shade = 13;
        }
        still.dot(moon.x + x, moon.y + y, mix(shade, moon.x + x, moon.y + y, 0.5));
      }
    }
  }

  private clouds() {
    const { still, horizon, moon } = this;
    const wide = still.width;
    // Far mountains, then two banks of cloud: a glowing one behind and a dark one before it.
    for (let x = 0; x < wide; x++) {
      const top = horizon - Math.round(6 + 9 * wavy(x / 19, 3) + 3 * wavy(x / 4, 5));
      for (let y = top; y < horizon; y++) still.dot(x, y, y === top ? 7 : 6);
    }
    const left = this.stage.room.left - 20;
    bank(still, left - 6, moon.x - moon.r * 0.55, horizon - 6, 26, 11, [9, 8, 7, 6]);
    bank(still, left - 10, moon.x - moon.r * 1.5, horizon - 1, 17, 23, [7, 6, 5, 4]);
    bank(still, moon.x + moon.r * 0.5, wide + 10, horizon - 3, 30, 41, [8, 7, 6, 5]);
  }

  private sea() {
    const { still, horizon, moon } = this;
    const deep = still.height - horizon;
    for (let y = horizon; y < still.height; y++) {
      const t = (y - horizon) / deep;
      for (let x = 0; x < still.width; x++) still.dot(x, y, y === horizon ? (Math.abs(x - moon.x) < moon.r * 1.3 ? 12 : 10) : mix(7.6 - 5.2 * t ** 0.62, x, y));
    }
  }

  /** The cliff on the right. */
  private rock() {
    const { still, horizon, moon } = this;
    const { width, height } = still;
    this.front = new Field(width, height);
    const foot = moon.x + Math.round(moon.r * 0.02);
    const [rise, plateau] = [17, 20];
    this.cliff = Array.from({ length: width }, (_, x) => {
      const along = x - foot;
      if (along < 0) return height;
      const steps = along < rise ? (along / rise) ** 0.72 * plateau : plateau + Math.max(along - 74, 0) * 0.2 + 5 * wavy(x / 11, 71) - 2;
      return horizon + 4 - 2 * Math.round((steps + 2.4 * wavy(x / 3, 77) * Math.min(along / 6, 1)) / 2);
    });
    for (let x = foot; x < width; x++) {
      const top = this.cliff[x];
      const [before, after] = [this.cliff[x - 1] ?? top, this.cliff[x + 1] ?? top];
      const end = horizon + 5 + Math.round(3 * wavy(x / 6, 83));
      for (let y = top; y < end; y++) {
        const crack = noise(((x + (y >> 2)) >> 1) * 31 + (y >> 3) * 977) > 0.8;
        this.front.dot(x, y, y < before && y >= top ? 7 : y === top ? 5 : y - top < 3 && after < top ? 3 : crack ? 2 : y > end - 3 ? 0 : 1);
      }
      this.front.dot(x, end, noise(x * 13) > 0.35 ? 11 : 9);
      if (noise(x * 17) > 0.6) this.front.dot(x, end + 1, 9);
    }
  }

  private castle() {
    const { front, horizon, moon } = this;
    const foot = horizon - 14;
    const x = moon.x + Math.round(moon.r * 0.72);
    this.panes = [];
    const tower = (left: number, wide: number, high: number, roof: number, panes: [x: number, y: number][] = []) => {
      const top = foot - high;
      front.rect(left, top, wide, high + 3, 1);
      front.rect(left, top, 1, high, 6);
      front.rect(left + 1, top, 1, high, 3);
      if (roof) {
        // Eaves, then the roof up to its point.
        front.rect(left - 1, top, wide + 2, 1, 5);
        for (let j = 0; j < roof; j++) {
          const half = ((wide + 1) / 2) * (1 - j / roof);
          const middle = left + (wide - 1) / 2;
          const [from, to] = [Math.round(middle - half), Math.round(middle + half)];
          front.rect(from, top - 1 - j, to - from + 1, 1, 0);
          front.dot(from, top - 1 - j, 7);
        }
        front.rect(left + Math.floor((wide - 1) / 2), top - roof - 4, 1, 4, 1);
      } else {
        for (let k = left - 1; k < left + wide + 1; k += 3) front.rect(k, top - 2, 2, 3, k < left ? 5 : 1);
      }
      for (const [px, py] of panes) this.panes.push([left + px, top + py, 2]);
    };
    tower(x + 26, 9, 26, 12, [[4, 6], [4, 14]]);
    tower(x + 5, 24, 13, 0, [[5, 4], [17, 4]]);
    tower(x + 11, 9, 33, 15, [[4, 5], [4, 12], [4, 20]]);
    tower(x + 18, 5, 24, 8, [[2, 5]]);
    tower(x, 7, 22, 10, [[3, 5], [3, 12]]);
    tower(x + 38, 12, 11, 0, [[4, 4], [8, 4]]);
    // The gate.
    front.rect(x + 14, foot - 5, 3, 5, 9);
    front.dot(x + 15, foot - 6, 9);
    // Dead trees farther along the cliff.
    for (const [tx, high] of [[front.width - 9, 17], [front.width - 22, 12], [x + 60, 13]]) tree(front, tx, this.cliff[Math.min(tx, front.width - 1)] + 1, high);
  }

  // What moves.

  private windows(seconds: number) {
    this.panes.forEach(([x, y, high], i) => {
      const dim = noise(i * 57 + Math.floor(seconds * 1.7 + i * 0.37) * 131) > 0.86;
      this.frame.rect(x, y, 1, high, dim ? 8 : 11);
      this.frame.dot(x, y + high, dim ? 7 : 9);
    });
  }

  /** The blood on the moon. Its runs creep up and down a little. */
  private runs(seconds: number) {
    const { frame, moon, horizon } = this;
    const scale = moon.r / 26;
    for (let x = -moon.r; x <= moon.r; x++) {
      const limb = Math.sqrt(Math.max((moon.r + 0.3) ** 2 - x * x, 0));
      let end = -moon.r + (4.6 + 1.5 * Math.cos((x / scale) * 0.84)) * scale;
      let middle = false;
      for (const [i, [at, half, down]] of RUNS.entries()) {
        const off = Math.abs(x / scale - at);
        if (off > half) continue;
        const low = (down + 1.6 * Math.sin(seconds * 0.5 + i * 2.1)) * scale - Math.max(off - half + 1, 0) * 1.4;
        if (low > end) [end, middle] = [low, off < 0.7];
      }
      const last = Math.round(end);
      for (let y = -Math.floor(limb); y <= last; y++) {
        const over = y > limb;
        if (over && moon.y + y >= horizon) break;
        if (over && Math.abs(x) > moon.r * 0.86) break;
        const edge = y >= last - 1;
        frame.dot(moon.x + x, moon.y + y, edge && !middle ? 7 : noise((x + 40) * 71) > 0.72 && y < last - 3 ? 9 : 8);
      }
      if (last < limb - 1 && last >= -limb) frame.dot(moon.x + x, moon.y + last + 1, 10);
      if (middle && last - 2 < limb) frame.dot(moon.x + x - 1, moon.y + last - 2, 11);
    }
    for (let y = -moon.r; y < 0; y++) {
      const limb = Math.round(Math.sqrt(Math.max(moon.r ** 2 - y * y, 0)));
      if (y < -moon.r * 0.72) frame.dot(moon.x - limb + 2, moon.y + y, 10);
    }
  }

  private scatter() {
    const { stage, horizon, moon, width, height } = this;
    this.stars = Array.from({ length: STARS }, (_, i) => {
      const y = Math.floor(noise(i * 3 + 1) ** 1.25 * horizon * 0.74) + 2;
      return { x: Math.floor(noise(i * 3) * width), y, ink: Math.min(3 + Math.floor((y / horizon) * 5) + (noise(i * 3 + 2) > 0.7 ? 2 : 0), 10), plus: i % 15 === 0, lit: 0 };
    }).filter(({ x, y }) => Math.hypot(x - moon.x, y - moon.y) > moon.r + 3 && !(x > stage.words.left - 3 && x < stage.words.right + 2 && y > stage.words.top - 3 && y < stage.words.bottom));
    this.dashes = Array.from({ length: Math.round(width * 0.42) }, (_, i) => {
      const deep = noise(i * 5 + 900) ** 0.8;
      const y = horizon + 2 + Math.floor(deep * (height - horizon - 3));
      const bright = noise(i * 5 + 901) > 0.45;
      return { x: Math.floor(noise(i * 5 + 902) * (width + 20)) - 10, y, long: 3 + Math.floor((2 + noise(i * 5 + 903) * 10) * (0.5 + deep)), ink: bright ? Math.round(9.4 - 3 * deep) : Math.round(5 - 3 * deep), phase: noise(i * 5 + 904) * 9 };
    });
    const letters = stage.letters.map(([x, y], i): Drip => ({ x, y: y - 1, long: 1 + 5 * noise(i * 7 + 500), most: 3 + 6 * noise(i * 7 + 501), wide: noise(i * 7 + 502) > 0.6 ? 2 : 1, pace: 0.8 + noise(i * 7 + 503) * 1.6, wait: 0 }));
    // What falls ends on the cliff or in the sea.
    const floor = (x: number, n: number) => {
      const ground = this.cliff[Math.min(Math.max(x, 0), this.cliff.length - 1)];
      return ground < height ? ground : horizon + 4 + Math.floor(noise(n * 3 + 7) * (height - horizon - 8));
    };
    const edge = fringe(width);
    const right = Math.max(...stage.letters.map(([x]) => x), 0) + 2;
    for (const drip of edge) drip.holds = drip.x < right;
    this.drips = new Drips([...edge, ...letters], floor, (x, y) => this.rings.push({ x, y, age: 0 }));
  }

  private water(seconds: number) {
    const { frame, horizon, moon, cliff } = this;
    for (const { x, y, long, ink, phase } of this.dashes) {
      if (Math.sin(seconds * 0.8 + phase * 5) < -0.72) continue;
      const from = x + Math.round(Math.sin(seconds * 0.55 + phase) * 1.6);
      for (let k = from; k < from + long; k++) if (k < 0 || k >= cliff.length || cliff[k] >= frame.height || y > horizon + 9) frame.dot(k, y, ink);
    }
    // The moon on the water.
    const beat = Math.floor(seconds * 2.4);
    for (let y = horizon + 1; y < frame.height; y += 2) {
      const deep = (y - horizon) / (frame.height - horizon);
      const half = moon.r * (0.95 - 0.3 * deep);
      for (let k = 0; k < 3; k++) {
        const pick = noise(y * 91 + k * 17 + ((beat + y) >> 1) * 7);
        const long = 3 + Math.floor(noise(y * 37 + k * 5) * moon.r * 0.42);
        const from = Math.round(moon.x - half + pick * (2 * half - long));
        const ink = deep < 0.25 ? 12 : deep < 0.55 ? 11 : 10;
        for (let x = from; x < from + long; x++) if (cliff[x] >= frame.height || y > horizon + 9) frame.dot(x, y, k === 2 ? 8 : ink);
      }
    }
  }

  private bats(seconds: number) {
    const { frame, moon, horizon } = this;
    // Out of the castle, past the moon and away over the ship, every 24 seconds.
    const along = ((seconds + 9) % 24) / 13;
    if (along > 1) return;
    const wide = Math.max(moon.r / 27, 0.6);
    for (const [i, [behind, beside, size]] of FLOCK.entries()) {
      const x = Math.round(moon.x + moon.r * (2.4 - 5.4 * along) + behind * wide + Math.sin(seconds * 0.9 + i * 2.1) * 1.5);
      const y = Math.round(Math.min(moon.y - moon.r * (0.62 - 0.5 * along) + beside * wide + Math.sin(seconds * 1.3 + i * 1.7) * 2, horizon - 20));
      const wings = BATS[size][Math.floor(seconds * (6 + size) + i * 0.6) % 2];
      for (const [row, line] of wings.entries()) for (let k = 0; k < line.length; k++) if (line[k] === "#") frame.dot(x + k - (line.length >> 1), y + row, 0);
    }
  }

  /** Dark water under the ship and foam where it cuts through. */
  private wake(x: number, y: number, seconds: number) {
    const { frame } = this;
    const beat = Math.floor(seconds * 2.2);
    for (let row = 0; row < 10; row++) {
      const inset = 4 + Math.floor(noise(row * 7 + ((beat + row) >> 1) * 3) * 7) + row;
      if (row % 2 === 0) for (let k = x + inset; k < x + SHIP.wide - 10 - inset; k++) if (noise((k >> 2) * 13 + row * 7 + beat) > 0.25) frame.dot(k, y + 1 + row, 2);
    }
    for (let k = -14; k < 60; k++) if (noise(k * 3 + beat * 5) > 0.42) frame.dot(x + k + 4, y + (noise(k * 9) > 0.75 ? 1 : 0), noise(k * 7) > 0.4 ? 12 : 10);
  }

  /** Blood hangs from the upper edge and from the letters. A drip that is long enough lets a drop go. */
  private fall(step: number) {
    const { frame, horizon, cliff } = this;
    this.drips.paint(frame, step);
    this.rings = this.rings.filter((ring) => {
      ring.age += step;
      const wide = Math.round(ring.age * 13);
      if (ring.age > 0.75) return false;
      const ink = ring.age < 0.3 ? 12 : ring.age < 0.55 ? 10 : 9;
      if (cliff[ring.x] < frame.height && ring.y < horizon) {
        if (ring.age < 0.25) for (const side of [-1, 1]) frame.dot(ring.x + side * (1 + wide), ring.y - 2, 8);
        return true;
      }
      for (const side of [-1, 1]) frame.rect(ring.x + (side < 0 ? -wide - 2 : wide), ring.y, 3, 1, ink);
      if (ring.age < 0.2) frame.rect(ring.x, ring.y - 3, 1, 3, 10);
      return true;
    });
  }

}

function tree(field: Field, x: number, foot: number, high: number) {
  field.rect(x, foot - high, 1, high, 0);
  field.rect(x + 1, foot - Math.round(high * 0.4), 1, Math.round(high * 0.4), 0);
  for (const [from, side, long] of [[0.35, -1, 5], [0.5, 1, 6], [0.68, -1, 4], [0.8, 1, 3]] as const) {
    const y = foot - Math.round(high * from);
    for (let k = 1; k <= long; k++) field.dot(x + side * k, y - Math.floor(k * 0.8), 0);
    field.dot(x + side * (long - 1), y - Math.floor(long * 0.8) - 2, 0);
  }
}

const SHIP = { wide: 66, high: 58, water: 47 };

/** The ship, on its way to the right. `flag` is one of the two pictures of its pennant. */
function vessel(flag: number): Field {
  const ship = new Field(SHIP.wide, SHIP.high);
  const rope = (x0: number, y0: number, x1: number, y1: number) => ship.line(x0, y0, x1, y1, 2);
  rope(23, 3, 3, 33);
  rope(23, 3, 39, 8);
  rope(39, 7, 63, 28);
  rope(39, 7, 54, 33);
  ship.line(52, 34, 64, 28, 1);
  ship.line(52, 35, 62, 30, 1);
  ship.rect(10, 13, 1, 20, 0);
  ship.rect(23, 1, 2, 37, 0);
  ship.rect(39, 5, 2, 33, 0);

  // Canvas the colour of bone. It soaks blood from its lower edge up.
  const sail = (mast: number, top: number, foot: number, narrow: number, wide: number, belly: number) => {
    const high = foot - top;
    ship.rect(mast - narrow - 1, top - 1, narrow * 2 + 4, 1, 0);
    for (let y = top; y <= foot; y++) {
      const t = (y - top) / high;
      const half = narrow + (wide - narrow) * t;
      const [left, right] = [Math.round(mast - half + belly * 0.35 * Math.sin(Math.PI * t)), Math.round(mast + half + belly * Math.sin(Math.PI * t))];
      for (let x = left; x <= right; x++) {
        const u = (x - left) / (right - left);
        if (y === foot && noise(x * 7 + mast) > 0.62) continue;
        const soak = (t - 0.6 - 0.09 * Math.sin(x * 0.8 + mast) - 0.1 * noise((x >> 1) * 5 + mast)) * 12;
        const cloth = u < 0.12 ? 10 : u < 0.3 ? 11 : u > 0.9 ? 11 : (y - top) % 6 === 5 ? 11 : u > 0.55 ? 13 : 12;
        ship.dot(x, y, soak < 0 ? cloth : soak < 0.9 ? 10 : soak < 1.8 ? 9 : soak < 3.4 ? 8 : 7);
      }
    }
  };
  ship.poly([[40, 10], [62, 29], [45, 33]], 12);
  ship.poly([[40, 10], [48, 19], [46, 33], [43, 33]], 11);
  ship.poly([[45, 29], [56, 27], [62, 29], [45, 33]], 8);
  ship.poly([[10, 14], [10, 31], [1, 29]], 11);
  ship.poly([[10, 26], [10, 31], [1, 29]], 8);
  sail(39, 9, 17, 4, 6, 2);
  sail(39, 20, 33, 6, 8, 3);
  sail(23, 5, 15, 5, 7, 2);
  sail(23, 18, 34, 7, 10, 3);
  for (const [row, line] of ["..#..", "..#..", ".###.", "#####", "#####", ".###."].entries()) for (let k = 0; k < 5; k++) if (line[k] === "#") ship.dot(22 + k, 20 + row, 7);

  // Its flag and pennant.
  for (let k = 0; k < 9; k++) ship.rect(25 + k, 1 + ((k + flag * 2) % 4 > 1 ? 1 : 0), 1, 3 - Math.floor(k / 4), 8);

  // The hull: black, with a red strake and light behind its ports.
  ship.poly([[2, 32], [12, 32], [13, 36], [41, 37], [50, 35], [57, 32], [54, 39], [48, 48], [9, 48], [4, 42]], 1);
  ship.line(2, 32, 12, 32, 8);
  ship.line(13, 36, 41, 37, 8);
  ship.line(41, 37, 56, 32, 8);
  ship.line(5, 42, 51, 42, 3);
  ship.line(7, 45, 49, 45, 2);
  ship.line(2, 33, 5, 43, 5);
  for (const x of [15, 21, 27, 33, 39, 45]) {
    ship.rect(x, 39, 2, 2, 11);
    ship.dot(x + 1, 40, 9);
  }
  ship.rect(5, 35, 2, 2, 12);
  ship.rect(9, 35, 2, 2, 12);
  ship.rect(2, 27, 1, 5, 0);
  ship.rect(1, 25, 3, 3, 12);
  ship.dot(2, 24, 1);
  return ship;
}
