// The night of /nodes: a forest full of eyes. Every pair is a node, the closer the larger. It opens when the node answers us
// and slowly falls shut again. Who looks for something sees only those open that fit.

import type { NodeRow } from "./feed-types";
import type { Place, Show } from "./panorama";
import { type Field, mix, noise } from "./pixels";

/** Seconds from an answer until the eyes are shut again. */
const AWAKE = 9;
/** A pair of every size: "#" shines, "o" is a pupil. */
const PAIRS = [
  ["#.#"],
  ["##...##", ".##.##."],
  ["##......##", "#o##..##o#", ".###..###."],
  ["##.................##", "####.............####", "##oo###.......###oo##", ".#oo####.....####oo#.", "..oo###.......###oo..", "...###.........###..."],
].map((rows) => ({
  wide: rows[0].length,
  high: rows.length,
  dots: rows.flatMap((row, y) => [...row].flatMap((c, x) => (c === "." ? [] : [[x, y, c === "o" ? 1 : 0]]))),
}));
/** How many of the closest have eyes of the largest size, of the next one and so on, on a wide picture and on a phone. */
const CLOSE = { wide: [5, 24, 170], phone: [3, 14, 56] };
/** Between which parts of the height the pairs of every size are, and what stays free around them. */
const BANDS = [[0.04, 0.82, 0], [0.5, 0.78, 1], [0.66, 0.77, 4], [0.87, 0.91, 7]];

/** Pixels across one shut eye of every size. */
const SHUT = [1, 2, 4, 7];

type Pair = { row: NodeRow; x: number; y: number; size: number };

export class Eyes implements Show {
  glow = 0;
  stale = false;
  private rows: NodeRow[] = [];
  private pairs: Pair[] = [];
  private index = new Map<number, number>();
  /** When a pair opened last, and whether it fits what the reader looks for. */
  private opened = new Float64Array(0);
  private fits: Uint8Array | null = null;
  private sought: Set<number> | null = null;
  private held = -1;
  private width = 0;

  sky() {
    return false;
  }

  /** The nodes we know. Their places stay as long as about as many are there. */
  know(rows: NodeRow[]) {
    this.rows = rows;
    if (Math.abs(rows.length - this.pairs.length) > this.pairs.length * 0.03) this.stale = true;
    else for (const row of rows) {
      const i = this.index.get(row[0]);
      if (i !== undefined) this.pairs[i].row = row;
    }
  }

  /** These nodes answer within the next second. */
  hear(ids: number[], seconds: number) {
    for (const id of ids) {
      const i = this.index.get(id);
      if (i !== undefined) this.opened[i] = seconds + Math.random();
    }
  }

  /** Only these nodes are looked for, or all of them. */
  seek(ids: number[] | null) {
    this.sought = ids && new Set(ids);
    this.match();
  }

  private match() {
    this.fits = this.sought && Uint8Array.from(this.pairs, ({ row }) => (this.sought!.has(row[0]) ? 1 : 0));
  }

  /** The node whose eyes are closest to a place in the picture. */
  at(x: number, y: number): { row: NodeRow; x: number; y: number } | null {
    let best = 26;
    this.held = -1;
    this.pairs.forEach((pair, i) => {
      if (this.fits && !this.fits[i]) return;
      const { wide, high } = PAIRS[pair.size];
      const far = Math.max(Math.abs(pair.x + wide / 2 - x) - wide / 2, 0) ** 2 + Math.max(Math.abs(pair.y + high / 2 - y) - high / 2, 0) ** 2;
      if (far < best) [best, this.held] = [far, i];
    });
    return this.found(this.held);
  }

  /** The only one that is looked for, if there is one. */
  only() {
    this.held = this.sought?.size === 1 ? (this.index.get([...this.sought][0]) ?? -1) : -1;
    return this.found(this.held);
  }

  private found(i: number) {
    const pair = this.pairs.at(i < 0 ? this.pairs.length : i);
    return pair ? { row: pair.row, x: pair.x + PAIRS[pair.size].wide / 2, y: pair.y } : null;
  }

  /** Pixels across the picture. */
  get across() {
    return this.width;
  }

  build(still: Field, { words, room, phone }: Place) {
    const { width, height } = still;
    this.width = width;
    const from = phone ? room.top - 6 : 0;
    const high = height - from;
    // Red haze stands between the trees and lies on the ground.
    for (let y = 0; y < height; y++) {
      const t = (y - from) / high;
      const ground = t > 0.58 ? 2.9 * Math.min((t - 0.58) / 0.12, 1) * (1.2 - t * 0.5) : 0;
      for (let x = 0; x < width; x++) still.dot(x, y, mix(0.4 + Math.max(2.9 * Math.exp(-(((t - 0.44) / 0.21) ** 2)), ground), x, y));
    }
    const wood = new Uint8Array(width * height);
    const trunk = (x0: number, wide: number, foot: number, ink: number, rim: number, seed: number, solid: boolean) => {
      for (let y = 0; y < foot; y++) {
        const t = y / foot;
        const grow = wide * (0.72 + 0.28 * t + 0.9 * Math.max(t - 0.9, 0) * 4);
        const bend = Math.sin(t * 3 + seed) * wide * 0.35;
        const [left, right] = [Math.round(x0 + bend - grow / 2), Math.round(x0 + bend + grow / 2)];
        for (let x = left; x <= right; x++) {
          still.dot(x, y, x === left ? rim : noise(x * 5 + (y >> 2) * 71 + seed) > 0.9 && wide > 5 ? ink + 1 : ink);
          if (solid && x >= 0 && x < width) wood[y * width + x] = 1;
        }
      }
      // Bare branches.
      for (let k = 0; k < 3 + wide / 3; k++) {
        const y = Math.round(foot * (0.08 + noise(seed + k * 7) * 0.5));
        const side = noise(seed + k * 7 + 1) > 0.5 ? 1 : -1;
        const long = wide * (1.6 + noise(seed + k * 7 + 2) * 2.4) + 5;
        const [bx, by] = [Math.round(x0 + side * long), Math.round(y - long * (0.35 + noise(seed + k * 7 + 3) * 0.5))];
        still.line(Math.round(x0), y, bx, by, ink);
        if (wide > 5) still.line(Math.round(x0), y + 1, Math.round(x0 + side * long * 0.7), Math.round(y - long * 0.32), ink);
        still.line(Math.round((x0 + bx) / 2), Math.round((y + by) / 2), Math.round((x0 + bx) / 2 + side * long * 0.4), Math.round((y + by) / 2 + long * 0.1), ink);
      }
    };
    for (let i = 0; i < width / 9; i++) trunk(noise(i * 5 + 910) * width, 1 + noise(i * 5 + 911) * 1.6, from + high * (0.52 + noise(i * 5 + 912) * 0.07), 2, 2, i * 5 + 913, false);
    for (let i = 0; i < width / 27; i++) trunk((i + 0.2 + noise(i * 5 + 930) * 0.6) * 27, 3 + noise(i * 5 + 931) * 2.4, from + high * (0.62 + noise(i * 5 + 932) * 0.09), 1, 3, i * 5 + 933, true);
    for (const [at, wide] of phone ? [[0.02, 9], [0.985, 8]] : [[0.005, 13], [0.452, 9], [0.79, 11], [0.995, 15]]) trunk(at * width, wide, height, 0, 4, at * 1000, true);
    this.settle(wood, still, words, phone, from, high);
    for (let i = this.pairs.length - 1; i >= 0; i--) this.head(still, this.pairs[i]);
    // Grass before all of them.
    for (let x = 0; x < width; x++) {
      const blade = 3 + Math.round(noise(x * 3 + 960) ** 2 * 8);
      for (let y = height - blade; y < height; y++) still.dot(x, y, y === height - blade ? 4 : 0);
    }
  }

  /** Gives every pair of eyes its place, the closest nodes first. */
  private settle(wood: Uint8Array, { width }: Field, words: Place["words"], phone: boolean, from: number, high: number) {
    const had = new Map(this.pairs.map(({ row }, i) => [row[0], this.opened[i]]));
    const held = this.pairs[this.held]?.row[0];
    const order = [...this.rows].sort((a, b) => (a[4] || 1e9) - (b[4] || 1e9));
    const taken = new Uint8Array(wood.length);
    const close = phone ? CLOSE.phone : CLOSE.wide;
    this.pairs = order.map((row, rank) => {
      const size = close.filter((some) => rank < some).length;
      const { wide, high: tall } = PAIRS[size];
      const [low, deep, rim] = BANDS[size];
      let [x, y] = [0, 0];
      for (let k = 0; k < 40; k++) {
        const seed = row[0] * 31 + k * 977;
        x = size === 3 ? Math.round(((rank + 0.3 + noise(seed) * 0.4) / close[0]) * width - wide / 2) : 3 + Math.floor(noise(seed) * (width - wide - 6));
        y = Math.round(from + high * (low + ((deep - low) * (noise(seed + 1) + noise(seed + 2))) / 2));
        // The words stay free, with a soft edge.
        const soft = 4 + noise(seed + 3) ** 2 * 20;
        if (x + wide > words.left - soft && x < words.right + soft && y > words.top - soft && y < words.bottom + soft) continue;
        let free = true;
        for (let j = -rim; free && j < tall + rim; j++) for (let i = -rim; i < wide + rim; i++) if (taken[(y + j) * width + x + i] || (size < 2 && wood[(y + j) * width + x + i])) free = false;
        if (free || k > 30) break;
      }
      // A head hides whoever is behind it.
      const [over, under] = size > 1 ? [wide * 0.8, wide * 1.2] : [rim, tall + rim];
      for (let j = Math.round(-over); j < under; j++) for (let i = -rim; i < wide + rim; i++) taken[(y + j) * width + x + i] = 1;
      return { row, x, y, size };
    });
    this.index = new Map(this.pairs.map(({ row }, i) => [row[0], i]));
    this.opened = Float64Array.from(this.pairs, ({ row }) => had.get(row[0]) ?? -AWAKE);
    this.held = this.index.get(held) ?? -1;
    this.match();
  }

  /** Whoever comes this close has a head with ears, and shoulders in the grass. */
  private head(still: Field, { x, y, size }: Pair) {
    if (size < 2) return;
    const { wide, high } = PAIRS[size];
    const half = wide * 0.72;
    const [cx, cy] = [x + (wide - 1) / 2, y + high / 2];
    const inside = (px: number, py: number) => {
      const [u, v] = [Math.abs(px - cx) / half, (py - cy) / half];
      const ear = (v + 1.3) / 1;
      return u * u + (v / 0.8) ** 2 < 1 || (ear > 0 && ear < 1 && u > 0.86 - ear * 0.6 && u < 0.86 + ear * 0.12) || (v > 0.55 && v < (size > 2 ? 9 : 1.7) && u < Math.min(0.62 + (v - 0.55) * 0.55, 1.25));
    };
    // Light falls on it from above.
    for (let py = Math.floor(cy - half * 1.4); py < still.height; py++) for (let px = Math.floor(cx - half * 1.8); px <= cx + half * 1.8; px++) if (inside(px, py) && (size > 2 || py < cy + half * 1.2 || (px + py) & 1)) still.dot(px, py, inside(px, py - 1) ? 0 : 6);
  }

  paint(field: Field, seconds: number, _step: number) {
    const { pairs, opened, fits } = this;
    const few = fits && this.sought!.size < 13;
    for (let i = pairs.length - 1; i >= 0; i--) {
      const { x, y, size, row } = pairs[i];
      const since = seconds - opened[i];
      const awake = i === this.held ? 1 : fits ? fits[i] : since < 0 ? 0 : Math.max(1 - since / AWAKE, 0);
      const { dots, wide, high } = PAIRS[size];
      const shut = awake === 0 || (awake < 1 || fits ? (seconds * 0.8 + noise(row[0]) * 40) % 5 < 0.14 : false);
      if (shut) {
        if (fits && !fits[i]) continue;
        // Shut, they are a thin line.
        if (size) for (const dx of [0, wide - SHUT[size]]) field.rect(x + dx, y + (high >> 1), SHUT[size], 1, size > 1 ? 5 : 4);
        else if (row[4]) for (const dx of [0, 2]) field.dot(x + dx, y, 3);
        continue;
      }
      const ink = awake > 0.86 ? 13 : awake > 0.62 ? 12 : awake > 0.38 ? 10 : awake > 0.16 ? 9 : 7;
      for (const [dx, dy, pupil] of dots) field.dot(x + dx, y + dy, pupil ? 1 : ink);
      if (few || i === this.held) {
        const r = 8 + size * 2 + Math.sin(seconds * 5) * 1.2;
        for (let k = 0; k < 40; k++) field.dot(Math.round(x + (wide - 1) / 2 + Math.cos((k / 20) * Math.PI) * r), Math.round(y + (high - 1) / 2 + Math.sin((k / 20) * Math.PI) * r), 10);
      }
    }
  }
}
