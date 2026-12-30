// The night of /alpenglow: the first red light on the mountains, and a beacon on 64 of their ridges. The summit has a block:
// it hands every fire one piece, and every fire throws its piece on into the valley. The village has a window for each
// piece it needs. Are they all lit, the block is home, and the light comes down the mountain.

import type { Place, Show } from "./panorama";
import { type Field, mix, noise, wavy } from "./pixels";

type Fire = { x: number; y: number; size: number; far: number; burns: boolean; hot: number; smoke: number; sent: boolean; lands: number; pane: number };
type Pane = { x: number; y: number; wide: number; high: number };
/** A pixel that looks different by day. `turn` says how far the light has to be for it. */
type Turn = { at: number; night: number; day: number; turn: number };

/** What the mountain leaves in the picture until it is known what stands before it. */
const ROCK = 200;
/** Seconds from one block to the next, and until its last piece is down. */
const ROUND = 4.4;
const DOWN = 2.6;

/** The outline of the summit, left and right of it, and the crest between its dark and its bright face: how far to the side
 *  at which depth, as parts of its height. */
const LEFT: Line = [[0, 0], [0.05, 0.05], [0.065, 0.12], [0.12, 0.23], [0.15, 0.35], [0.25, 0.5], [0.37, 0.62], [0.55, 0.75], [0.8, 0.89], [1.05, 1]];
const RIGHT: Line = [[0.02, 0], [0.075, 0.03], [0.1, 0.1], [0.125, 0.2], [0.2, 0.33], [0.25, 0.46], [0.38, 0.59], [0.56, 0.71], [0.8, 0.85], [1.1, 1]];
const CREST: Line = [[0.01, 0], [-0.005, 0.1], [0.035, 0.24], [0, 0.38], [0.065, 0.52], [0.02, 0.66], [0.1, 0.8], [0.05, 1]];
type Line = [aside: number, depth: number][];

/** The houses of the village, the ones behind first: where, how much higher, how wide and high, the roof, the windows. */
const HOUSES: [x: number, up: number, wide: number, high: number, roof: number, panes: [x: number, y: number][]][] = [
  [-47, 7, 11, 6, 6, [[3, 2], [7, 2]]],
  [-26, 8, 11, 7, 6, [[3, 2], [7, 2]]],
  [18, 8, 12, 7, 7, [[3, 2], [8, 2]]],
  [40, 6, 11, 6, 6, [[3, 2], [7, 2]]],
  [-61, 0, 13, 7, 7, [[2, 3], [6, 3], [10, 3]]],
  [-39, -1, 15, 8, 8, [[2, 3], [5, 3], [9, 3], [12, 3]]],
  [-20, 0, 11, 6, 6, [[2, 2], [5, 2], [8, 2]]],
  [27, -1, 15, 8, 8, [[2, 3], [5, 3], [9, 3], [12, 3]]],
  [49, 0, 12, 7, 7, [[2, 3], [5, 3], [9, 3]]],
];

function along(line: Line, depth: number): number {
  const i = Math.max(line.findIndex(([, d]) => d >= depth), 1);
  const [[x0, d0], [x1, d1]] = [line[i - 1], line[i]];
  return x0 + ((x1 - x0) * (depth - d0)) / (d1 - d0);
}

/** Rock and snow: a smooth field of numbers. */
function rough(x: number, y: number, seed: number): number {
  const row = Math.floor(y);
  const t = (y - row) ** 2 * (3 - 2 * (y - row));
  return wavy(x, seed + row * 101) * (1 - t) + wavy(x, seed + (row + 1) * 101) * t;
}

const clamp = (n: number, least = 0, most = 1) => Math.min(Math.max(n, least), most);

export class Beacons implements Show {
  glow = 6;
  stale = false;
  drops = 0;
  /** Whether the last block came home. */
  home = true;
  readonly fires: Fire[];
  private still!: Field;
  private panes: Pane[] = [];
  /** The mountain and the snow before the houses. */
  private rock: Turn[] = [];
  private snow: Turn[] = [];
  private summit = { x: 0, y: 0 };
  /** Nothing flies above this line up to this place: there are the words. */
  private ceiling = 0;
  private wall = 0;
  private round = 0;
  private counted = 0;
  private dawn = 1;
  private light = 1;
  private shown = [-1, -1];

  constructor(all: number, private readonly enough: number) {
    this.fires = Array.from({ length: all }, () => ({ x: 0, y: 0, size: 1, far: 0, burns: true, hot: 0, smoke: 0, sent: false, lands: 0, pane: -1 }));
  }

  get burning(): number {
    return this.fires.reduce((sum, fire) => sum + (fire.burns ? 1 : 0), 0);
  }

  /** Lets so many fires burn. They go out here and there, and come back the other way round. */
  burn(many: number) {
    const order = this.fires.map((_, i) => i).sort((a, b) => noise(a * 17 + 5) - noise(b * 17 + 5));
    for (const i of order) if (this.burning > many && this.fires[i].burns) this.turn(this.fires[i]);
    for (const i of order.reverse()) if (this.burning < many && !this.fires[i].burns) this.turn(this.fires[i]);
  }

  /** The fire at this pixel, if there is one. */
  near(x: number, y: number): Fire | null {
    let [best, least]: [Fire | null, number] = [null, 7];
    for (const fire of this.fires) {
      const far = Math.hypot(fire.x - x, fire.y - 2 - y);
      if (far < least) [best, least] = [fire, far];
    }
    return best;
  }

  /** Puts a fire out, or lights it again. */
  turn(fire: Fire) {
    fire.burns = !fire.burns;
    fire.hot = fire.burns ? 1 : 0;
    fire.smoke = fire.burns ? 0 : 1;
    // Whoever changed how the story ends does not have to wait for it.
    if (this.burning >= this.enough !== this.home) this.round = Math.max(this.round, ROUND - 0.3);
  }

  build(still: Field, { words, room, phone }: Place) {
    this.still = still;
    this.shown = [-1, -1];
    const { width, height } = still;
    const floor = height - (phone ? 24 : 17);
    const middle = Math.round(room.left + (room.right - room.left) * 0.53);
    const top = room.top + 6;
    const high = Math.min(floor - 22 - top, (room.right - room.left) * (phone ? 0.72 : 0.6));
    this.summit = { x: middle, y: Math.round(floor - 22 - high) };
    // The day begins behind the right shoulder.
    for (let y = 0; y < floor; y++) {
      for (let x = 0; x < width; x++) {
        const far = Math.hypot((x - room.right) / 2.4, y - floor + 34);
        if (far < 80) still.dot(x, y, mix(0.15 + this.glow * (y / height) ** 2.3 + 6.4 * Math.exp(-far / 19), x, y));
      }
    }
    const back = this.range(floor - 22, Math.max(words.bottom + 4, room.top + 30), middle);
    this.mountain(Math.round(high));
    const mid = this.slope(floor - 8, 21, middle, phone ? 30 : 40, 61, 2.6, 6);
    const near = this.slope(floor + 1, 23, middle, phone ? 52 : 62, 83, 1.2, 4);
    this.town(middle, floor, near);
    this.pines(near, middle, words.bottom + 6);
    this.stack(back, mid, near, middle, phone);
    // Only what still can be seen of them changes with the light.
    this.rock = this.rock.filter(({ at }) => still.at[at] === ROCK);
    this.snow = [...new Map(this.snow.map((spot) => [spot.at, spot])).values()].filter(({ at, night }) => still.at[at] === night);
    this.shine(0, this.rock, this.dawn);
    this.shine(1, this.snow, this.light);
    this.ceiling = words.bottom + 3;
    this.wall = words.right + 4;
    this.begin();
  }

  paint(field: Field, seconds: number, step: number) {
    this.round += step;
    if (this.round > ROUND) this.begin();
    let landed = 0;
    for (const { sent, burns, lands } of this.fires) if (sent && burns && this.round >= lands) landed++;
    if (landed >= this.enough && this.counted < this.enough) {
      this.home = true;
      this.drops += 1;
    }
    if (this.round > DOWN && landed < this.enough) this.home = false;
    this.counted = landed;
    this.light = clamp(this.light + (this.home ? step * 2.6 : -step * 1.6));
    this.dawn = clamp(this.dawn + (this.home ? step * 0.7 : -step * 0.8));
    this.shine(0, this.rock, this.dawn);
    this.shine(1, this.snow, this.light);

    this.windows(field, seconds);
    this.fires.forEach((fire, i) => this.fire(field, fire, i, seconds, step));
    this.leader(field, seconds);
    this.fires.forEach((fire, i) => this.piece(field, fire, i));
  }

  /** The next block: every fire that burns gets a piece. The first pieces that land each light a window. */
  private begin() {
    this.round = 0;
    this.counted = 0;
    const flying = this.fires.filter((fire, i) => {
      fire.sent = fire.burns;
      fire.lands = 0.45 + fire.far * 0.5 + 0.7 + noise(i * 7 + 3) * 0.9;
      return fire.sent;
    });
    flying.sort((a, b) => a.lands - b.lands).forEach((fire, rank) => (fire.pane = rank));
  }

  // What stands still.

  private range(base: number, least: number, middle: number): number[] {
    const { still } = this;
    const rise = Math.min(base - least, 30);
    // Straight lines from peak to peak: far mountains have corners.
    const line = (x: number, step: number, seed: number) => {
      const [i, t] = [Math.floor(x / step), (x / step) % 1];
      return noise(i * 7 + seed) * (1 - t) + noise((i + 1) * 7 + seed) * t;
    };
    const top = (x: number) => base - rise * (0.7 * line(x + 40, 11, 19) + 0.3 * line(x, 4, 23)) + (Math.abs(x - middle) < 34 ? 6 : 0);
    return Array.from({ length: still.width }, (_, x) => {
      const y = Math.round(top(x));
      const lit = top(x + 1) - top(x) > 0.4;
      for (let k = y; k < still.height; k++) {
        const deep = k - y;
        still.dot(x, k, deep === 0 ? (lit ? 9 : 6) : mix(deep < 3 + 7 * noise((x >> 1) * 7) ? (lit ? 7 : 4.6) - deep * 0.3 : 3.5, x, k));
      }
      return y;
    });
  }

  private mountain(high: number) {
    const { still, summit } = this;
    this.rock = [];
    /** Offsets that jump from step to step: a broken edge. */
    const broken = (k: number, step: number, seed: number) => {
      const [i, t] = [Math.floor(k / step), (k / step) % 1];
      return (noise(i * 5 + seed) * (1 - t) + noise((i + 1) * 5 + seed) * t - 0.5) * 2;
    };
    for (let k = 0; k <= high; k++) {
      const depth = k / high;
      const jag = (seed: number) => Math.round((broken(k, 6, seed) * 2.4 + broken(k, 2.3, seed + 2) * 1.1) * Math.min(depth * 7, 1));
      const [left, right] = [Math.round(-along(LEFT, depth) * high) + jag(5), Math.round(along(RIGHT, depth) * high) + jag(9)];
      const crest = Math.round(along(CREST, depth) * high) + jag(13);
      for (let dx = left; dx <= right; dx++) {
        const [x, y] = [summit.x + dx, summit.y + k];
        if (x < 0 || x >= still.width || y >= still.height) continue;
        const bright = dx > crest;
        // Ribs run down from the summit and fan out with the face: bright where they look at the light, and a hard shadow behind.
        const across = bright ? (dx - crest) / Math.max(right - crest, 1) : (dx - left) / Math.max(crest - left, 1);
        const rib = (many: number, seed: number) => 0.5 - ((((across * many + broken(depth * 40, 5, seed) * 0.5) % 1) + 1) % 1);
        const fold = rib(3, 31) * 1.5 + rib(7, 37) * (0.5 + 0.9 * depth);
        // Bare rock comes through the snow where it is steep.
        const bare = rough(dx / 3.1 + depth * 4, k / 1.6, 53) > 0.7 - 0.12 * depth ? 1 : 0;
        const edge = dx === left || dx === right || k === 0;
        const day = bright ? 13.9 - 9.2 * depth ** 0.95 + fold * 2.1 - bare * (3.4 - 2.4 * depth) : 5.6 - 1.6 * depth + fold * 1.9 - bare * 1.2;
        const night = (bright ? 4.9 : 3.4) - 0.8 * depth + fold * 1.1 - bare;
        const at = y * still.width + x;
        still.at[at] = ROCK;
        // The light goes down from the summit, first over what stands out.
        this.rock.push({ at, night: mix(edge ? 6 : night, x, y, 0.5), day: mix(edge ? (bright ? 12 - 5 * depth : 7) : clamp(day, 2.2, 13), x, y, 0.5), turn: clamp(depth * 0.86 + 0.14 * noise(at) - fold * 0.04, 0.02, 1) });
      }
    }
  }

  /** Two sides that open into the valley. */
  private slope(low: number, rise: number, middle: number, open: number, seed: number, ink: number, rim: number): number[] {
    const { still } = this;
    return Array.from({ length: still.width }, (_, x) => {
      const up = clamp((Math.abs(x - middle) - open) / (still.width * 0.5));
      const y = Math.round(low - rise * up ** 0.8 - (2 + 9 * up) * wavy(x / 12, seed) - 3 * wavy(x / 3.4, seed + 1));
      for (let k = Math.max(y, 0); k < still.height; k++) {
        const drift = rough(x / 7 + k / 9, k / 3, seed + 7) - 0.5;
        still.dot(x, k, k === y ? rim : k === y + 1 && wavy(x / 4, seed + 3) > 0.5 ? rim - 1 : mix(ink + drift * 2, x, k));
      }
      return y;
    });
  }

  private town(middle: number, floor: number, near: number[]) {
    const { still } = this;
    this.panes = [];
    this.snow = [];
    const roofs: [x: number, y: number, ink: number][] = [];
    const foot = (x: number) => floor - Math.round(3 * Math.cos((x - middle) / 28));
    // The square, as white as snow is at night.
    for (let x = middle - 84; x < middle + 84; x++) {
      if (x < 0 || x >= still.width) continue;
      const edge = Math.abs(x - middle) / 84;
      for (let y = Math.max(foot(x) - 1, near[x] - 2); y < still.height; y++) if (noise(x * 31 + y) > edge ** 3) still.dot(x, y, y === foot(x) - 1 ? 6 : mix(4 - 0.2 * (y - foot(x)), x, y));
    }
    /** A house under a roof full of snow. */
    const house = (x: number, foot: number, wide: number, high: number, roof: number, panes: [number, number][]) => {
      const y = foot - high;
      still.rect(x, y, wide, high, 1);
      still.rect(x, y, 1, high, 0);
      still.rect(x + wide - 1, y, 1, high, 4);
      for (let k = 0; k <= roof; k++) {
        const half = (wide / 2 + 1.6) * (1 - k / (roof + 0.5));
        const [from, to] = [Math.round(x + wide / 2 - half), Math.round(x + wide / 2 + half) - 1];
        for (let i = from; i <= to; i++) roofs.push([i, y - k, k === 0 ? (i > x + wide / 2 ? 7 : 5) : i > to - 2 || k === roof ? 12 : i > x + wide / 2 - 1 ? 10 : i < from + 2 ? 9 : 7]);
      }
      for (const [i, j, ink] of roofs.splice(0)) this.cover(i, j, Math.max(Math.round(ink * 0.62), 3), ink);
      // A chimney, white on top.
      still.rect(x + 2, y - roof + 1, 2, 3, 2);
      still.rect(x + 2, y - roof, 2, 1, 9);
      for (const [px, py] of panes) this.panes.push({ x: x + px, y: y + py, wide: 2, high: 2 });
    };
    for (const [x, up, wide, high, roof, panes] of HOUSES.slice(0, 4)) house(middle + x, foot(middle + x) - up, wide, high, roof, panes);
    // The church: a nave, and a tower that is higher than all the rest.
    house(middle - 1, foot(middle) - 2, 16, 9, 9, [[7, 3], [10, 3], [13, 3]]);
    const y = foot(middle) - 26;
    still.rect(middle - 6, y, 9, 26, 1);
    still.rect(middle - 6, y, 1, 26, 0);
    still.rect(middle + 2, y, 1, 26, 5);
    for (let k = 0; k < 17; k++) {
      const half = Math.round(5 * (1 - k / 17));
      still.rect(middle - 2 - half, y - k, half * 2 + 1, 1, 2);
      still.dot(middle - 2 - half, y - k, 6);
      still.rect(middle - 2 + Math.ceil(half / 2), y - k, half - Math.ceil(half / 2) + 1, 1, 9);
      still.dot(middle - 2 + half, y - k, 11);
    }
    still.rect(middle - 2, y - 22, 1, 6, 11);
    still.rect(middle - 3, y - 20, 3, 1, 11);
    this.panes.push({ x: middle - 3, y: y + 4, wide: 3, high: 4 }, { x: middle - 4, y: y + 12, wide: 2, high: 2 }, { x: middle - 1, y: y + 12, wide: 2, high: 2 }, { x: middle - 3, y: y + 20, wide: 3, high: 5 });
    for (const [x, up, wide, high, roof, panes] of HOUSES.slice(4)) house(middle + x, foot(middle + x) - up, wide, high, roof, panes);
    this.panes.sort((a, b) => noise(a.x * 7 + a.y) - noise(b.x * 7 + b.y));
    for (const pane of this.panes) still.rect(pane.x, pane.y, pane.wide, pane.high, 3);
    // Warm light on the snow before the houses.
    for (let py = floor - 4; py < Math.min(floor + 13, still.height); py++) {
      for (let px = Math.max(middle - 70, 0); px < Math.min(middle + 70, still.width); px++) {
        const at = py * still.width + px;
        const night = still.at[at];
        if (py < foot(px)) continue;
        const fades = 1 - Math.abs(px - middle) / 70;
        const day = mix(night + 5.4 * Math.sqrt(fades) * Math.exp(-(py - foot(px)) / 7), px, py);
        if (day > night) this.snow.push({ at, night, day, turn: 0.15 + 0.8 * noise(at) });
      }
    }
  }

  /** Snow that shines when the village does. */
  private cover(x: number, y: number, night: number, day: number) {
    const { still } = this;
    if (x < 0 || x >= still.width || y < 0 || y >= still.height) return;
    const at = y * still.width + x;
    still.at[at] = night;
    this.snow.push({ at, night, day, turn: 0.15 + 0.8 * noise(at) });
  }

  /** Black firs in front of everything, the highest at both edges. */
  private pines(near: number[], middle: number, least: number) {
    const { still } = this;
    const fir = (x: number, foot: number, high: number) => {
      for (let k = 0; k < high; k++) {
        const half = Math.round((k / high) * high * 0.2 + ((k % 6) / 6) * (1.5 + high * 0.05));
        still.rect(x - half, foot - high + k, half * 2 + 1, 1, 0);
        // Snow lies on its branches, on the side of the light.
        if (k % 6 === 5) still.rect(x + Math.ceil(half * 0.4), foot - high + k, Math.max(half - Math.ceil(half * 0.4), 1), 1, 4);
      }
      still.rect(x, foot, 1, 3, 0);
    };
    for (let i = 0; i < 30; i++) {
      const side = i % 2 ? 1 : -1;
      const reach = (side > 0 ? still.width - middle : middle) - 80;
      const out = noise(i * 5 + 77) ** 0.8;
      const x = Math.round(middle + side * (82 + out * Math.max(reach, 0)));
      if (x < -3 || x > still.width + 3 || reach < 0) continue;
      const foot = Math.min(near[clamp(x, 0, still.width - 1)] + 12 + Math.floor(noise(i * 5 + 78) * 14), still.height + 4);
      fir(x, foot, Math.min(Math.round(9 + 9 * noise(i * 5 + 79) + 17 * out ** 3), foot - least));
    }
  }

  /** A fire for every ridge: far away along the horizon, on both flanks of the summit, and on the slopes. */
  private stack(back: number[], mid: number[], near: number[], middle: number, phone: boolean) {
    const { still, summit, fires } = this;
    const wide = still.width;
    const set = (i: number, x: number, y: number, size: number) => {
      const fire = fires[i];
      [fire.x, fire.y, fire.size] = [Math.round(x), Math.round(y), size];
      fire.far = clamp(Math.hypot(x - summit.x, (y - summit.y) * 1.4) / (phone ? 170 : 210));
    };
    let i = 0;
    const row = (many: number, line: number[], size: number, open: number) => {
      const free = wide - 8 - open * 2;
      for (let k = 0; k < many; k++, i++) {
        let x = 4 + ((k + 0.5 + (noise(i * 9) - 0.5) * 0.6) / many) * free;
        if (x > middle - open) x += open * 2;
        // On a ridge the highest place nearby.
        let best = clamp(Math.round(x), 2, wide - 3);
        for (let near = best - 3; near <= best + 3; near++) if (line[clamp(near, 0, wide - 1)] < line[best]) best = clamp(near, 2, wide - 3);
        set(i, best, line[best], size);
      }
    };
    row(14, back, 1, phone ? 40 : 58);
    for (const [side, depth] of [[-1, 0.3], [1, 0.27], [-1, 0.5], [1, 0.46], [-1, 0.66], [1, 0.62], [-1, 0.8], [1, 0.77]]) {
      const high = still.height - (phone ? 24 : 17) - 22 - summit.y;
      set(i++, summit.x + side * along(side < 0 ? LEFT : RIGHT, depth) * high, summit.y + depth * high, 1);
    }
    row(24, mid, 2, phone ? 14 : 22);
    row(fires.length - i, near, 3, phone ? 58 : 66);
  }

  // What moves.

  /** Lets the light come as far as it is, and changes only the pixels that it reaches. */
  private shine(which: 0 | 1, spots: Turn[], light: number) {
    const now = Math.round(light * 30) / 30;
    if (now === this.shown[which]) return;
    this.shown[which] = now;
    for (const { at, night, day, turn } of spots) this.still.at[at] = turn <= now ? day : night;
  }

  private windows(field: Field, seconds: number) {
    this.panes.forEach(({ x, y, wide, high }, i) => {
      const lit = i < this.counted || this.light > 0.12 + (0.8 * i) / this.panes.length;
      if (!lit) return;
      const dim = noise(i * 57 + Math.floor(seconds * 1.7 + i * 0.37) * 131) > 0.9;
      field.rect(x, y, wide, high, this.home ? (dim ? 11 : 13) : dim ? 8 : 9);
      if (this.home) field.dot(x, y + high, 9);
    });
  }

  private fire(field: Field, fire: Fire, i: number, seconds: number, step: number) {
    const { x, y, size } = fire;
    if (size > 1) field.rect(x - size + 1, y, size * 2 - 1, 1, 0);
    if (!fire.burns) {
      fire.smoke = Math.max(fire.smoke - step * 0.35, 0);
      for (let k = 0; k < 7 * fire.smoke; k++) field.dot(x + Math.round(Math.sin(seconds * 2 + k * 0.9) * 0.8), y - 2 - k - Math.round((1 - fire.smoke) * 6), 5);
      return;
    }
    // The piece from the summit makes it flare up.
    if (fire.sent && Math.abs(this.round - 0.45 - fire.far * 0.5) < 0.06) fire.hot = 1;
    fire.hot = Math.max(fire.hot - step * 2.2, 0);
    const beat = Math.floor(seconds * 9 + i * 3.7);
    const tall = (size === 3 ? 5 : size + 1) + (noise(beat * 13 + i * 101) > 0.45 ? 1 : 0) + Math.round(fire.hot * size);
    // Its glow on what stands around it.
    const wide = size + 2 + Math.round(fire.hot * 2);
    for (let dy = -wide - 1; dy <= 2; dy++) {
      for (let dx = -wide; dx <= wide; dx++) {
        const far = Math.hypot(dx, dy + 1);
        if (far > wide || (far > wide * 0.6 && (dx + dy + x + y) & 1)) continue;
        const at = (y + dy) * field.width + x + dx;
        if (x + dx >= 0 && x + dx < field.width && field.at[at] < 6) field.at[at] += far < wide * 0.45 ? 3 : 1;
      }
    }
    for (let k = 0; k < tall; k++) {
      const half = size === 3 ? (k === 1 ? 2 : k < 4 ? 1 : 0) : k < size - 1 ? 1 : 0;
      const lean = k > size && noise(beat * 7 + i) > 0.5 ? 1 : 0;
      for (let dx = -half; dx <= half; dx++) field.dot(x + dx + lean, y - 1 - k, dx === 0 ? (k < tall - 2 || fire.hot > 0.5 ? 13 : k === tall - 1 ? 9 : 11) : Math.abs(dx) === 2 ? 8 : fire.hot > 0.5 ? 12 : 10);
    }
    if (size === 3 && noise(beat * 3 + i * 7) > 0.8) field.dot(x + ((beat * 5 + i) % 3) - 1, y - tall - 2, 10);
  }

  /** The summit flares up when it has the next block. */
  private leader(field: Field, seconds: number) {
    const { x, y: tip } = this.summit;
    const y = tip + 2;
    const flash = clamp(1 - Math.abs(this.round - 0.22) / 0.3);
    const long = 2 + Math.round(flash * 9);
    for (let k = 1; k <= long; k++) {
      const ink = k < long * 0.4 ? 13 : k < long * 0.75 ? 11 : 9;
      for (const [dx, dy] of [[k, 0], [-k, 0], [0, -k], [0, k]]) field.dot(x + dx, y - 3 + dy, ink);
      if (k < long * 0.45) for (const [dx, dy] of [[k, k], [-k, k], [k, -k], [-k, -k]]) field.dot(x + dx, y - 3 + dy, 10);
    }
    field.rect(x - 1, y - 4, 3, 3, 13);
    if (Math.floor(seconds * 8) % 2) field.dot(x, y - 6, 12);
  }

  /** A piece on its way from its fire to its window. */
  private piece(field: Field, fire: Fire, i: number) {
    if (!fire.sent || !fire.burns) return;
    const from = 0.45 + fire.far * 0.5;
    const gone = (this.round - from) / (fire.lands - from);
    if (gone <= 0 || gone >= 1) return;
    const goal = this.panes[fire.pane % this.panes.length];
    const lowest = fire.x < this.wall ? Math.min(fire.y, goal.y) - this.ceiling : 99;
    const arc = Math.max(Math.min(10 + 14 * noise(i * 7 + 9), lowest), 1);
    const across = (t: number) => Math.round(fire.x + (goal.x - fire.x) * t);
    const down = (t: number) => Math.round(fire.y - 2 + (goal.y - fire.y + 2) * t - 4 * arc * t * (1 - t));
    for (let k = 3; k > 0; k--) {
      const [t0, t1] = [Math.max(gone - k * 0.016, 0), Math.max(gone - (k - 1) * 0.016, 0)];
      if (t1 > t0) field.line(across(t0), down(t0), across(t1), down(t1), k === 3 ? 6 : k === 2 ? 8 : 10);
    }
    field.dot(across(gone), down(gone), 13);
  }
}
