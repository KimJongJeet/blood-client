// The night of /reach: our mast on a hill, and around it a light for every node that answers us, as far out as its answer
// has to travel. There are no other stars in this sky. When a node answers, its light flares and the answer flies home.

import type { NodeRow } from "./feed-types";
import type { Box, Place, Show } from "./panorama";
import { Field, mix, noise } from "./pixels";
import { hills } from "./scenery";

/** Round trips in milliseconds that are closest to the mast and farthest from it. Equal ratios are equally far apart. */
const [NEAR, FAR] = [2, 420];
/** Seconds an answer flies, and seconds its light glows after it. */
const HOME = 0.85;
const GLOWS = 1.1;
/** Places a light tries before it takes any. */
const TRIES = 30;
/** How much flatter than wide the rings are. */
const FLAT = 0.74;

export class Mast implements Show {
  glow = 3.2;
  private list: NodeRow[] | null = null;
  private nodes: NodeRow[] = [];
  private index = new Map<number, number>();
  private xs = new Int16Array(0);
  private ys = new Int16Array(0);
  private inks = new Uint8Array(0);
  /** When every light flared last. */
  private lit = new Float64Array(0);
  private words: Box = { left: 0, top: 0, right: 0, bottom: 0 };
  private width = 0;
  private ground: number[] = [];
  private x = 0;
  private y = 0;
  private reach = 0;
  private held: number | null = null;
  /** Light of the lamp, 0 to 1. */
  private warm = 0;

  /** All of the sky is ours. */
  sky() {
    return false;
  }

  /** Takes in the nodes there are. */
  know(nodes: NodeRow[]) {
    if (nodes === this.list) return;
    this.list = nodes;
    const [before, lit] = [this.index, this.lit];
    this.nodes = nodes.filter((row) => row[4] > 0);
    this.index = new Map(this.nodes.map((row, i) => [row[0], i]));
    this.lit = Float64Array.from(this.nodes, (row) => lit[before.get(row[0]) ?? -1] ?? -9);
    this.settle();
  }

  /** The answers of one second, spread over the next. */
  hear(beats: [id: number, rtt: number][], now: number) {
    beats.forEach(([id], k) => {
      const i = this.index.get(id);
      if (i !== undefined) this.lit[i] = now + k / beats.length;
    });
  }

  /** The node whose light is closest to a place in the picture. It gets a frame until another place is asked for. */
  at(x: number, y: number): { node: NodeRow; x: number; y: number } | null {
    let [best, far] = [-1, 5.5];
    for (let i = 0; i < this.nodes.length; i++) {
      const d = Math.hypot(this.xs[i] - x, this.ys[i] - y);
      if (d < far) [best, far] = [i, d];
    }
    this.held = best < 0 ? null : this.nodes[best][0];
    return best < 0 ? null : { node: this.nodes[best], x: this.xs[best], y: this.ys[best] };
  }

  leave() {
    this.held = null;
    return null;
  }

  /** Pixels across the picture. */
  get wide() {
    return this.width;
  }

  build(still: Field, { words, room, phone }: Place) {
    const { width, height } = still;
    this.words = words;
    this.width = width;
    const base = height - (phone ? 15 : 13);
    const tall = phone ? 40 : 50;
    this.x = Math.round(phone ? width / 2 : room.left + (room.right - room.left) * 0.37);
    // The hill comes up to the foot of the mast.
    this.ground = hills(still, base, 8, 31, 1, 4);
    for (let x = Math.max(this.x - 60, 0); x < Math.min(this.x + 60, width); x++) {
      const top = Math.round(base - 3 - 11 * Math.cos(((x - this.x) / 60) * (Math.PI / 2)) ** 1.5);
      if (top >= this.ground[x]) continue;
      for (let y = top; y < this.ground[x] + 2; y++) still.dot(x, y, y === top ? 6 : 1);
      this.ground[x] = top;
    }
    const foot = this.ground[this.x];
    this.y = foot - tall;
    this.reach = phone ? width * 0.6 : Math.min(width - this.x, this.x) * 1.34;
    // The lamp shines into the air around it.
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const far = Math.hypot(x - this.x, y - this.y);
        const shade = 5.6 * Math.exp(-far / 9) + 2.2 * Math.exp(-far / 34);
        if (shade > 0.5 && y < this.ground[x]) still.dot(x, y, mix(Math.max(shade, still.at[y * width + x]), x, y));
      }
    }
    this.mast(still, foot, phone ? 8 : 10);
    this.settle();
  }

  /** Two legs, braces between them, a platform, and the lamp on top. */
  private mast(still: Field, foot: number, half: number) {
    const { x, y } = this;
    const at = (t: number) => Math.round(1 + (half - 1) * t ** 1.5);
    const tall = foot - y - 4;
    const floors = [0, 0.16, 0.34, 0.56, 0.8, 1];
    for (let i = 0; i + 1 < floors.length; i++) {
      const [y0, y1] = [floors[i], floors[i + 1]].map((t) => Math.round(y + 4 + tall * t));
      const [w0, w1] = [at(floors[i]), at(floors[i + 1])];
      still.line(x - w0, y0, x + w1, y1, 8);
      still.line(x + w0, y0, x - w1, y1, 7);
      still.rect(x - w1, y1, w1 * 2 + 1, 1, 10);
    }
    for (let k = 0; k <= tall; k++) {
      const w = at(k / tall);
      still.dot(x - w, y + 4 + k, 13);
      still.dot(x + w, y + 4 + k, 11);
    }
    still.rect(x - 3, y + 3, 7, 1, 13);
  }

  /** Gives every light its place: how far out by its round trip, and to which side by its number. */
  private settle() {
    const { nodes, width, words, ground } = this;
    if (!width) return;
    if (this.xs.length !== nodes.length) [this.xs, this.ys, this.inks] = [new Int16Array(nodes.length), new Int16Array(nodes.length), new Uint8Array(nodes.length)];
    const free = (x: number, y: number) => x > 1 && x < width - 2 && y > 9 && y < ground[x] - 1 && !(x > words.left - 5 && x < words.right + 5 && y > words.top - 5 && y < words.bottom + 5) && (Math.abs(x - this.x) > 12 || y < this.y - 6);
    nodes.forEach(([id, , , , ms], i) => {
      const t = Math.log(Math.min(Math.max(ms, NEAR), FAR) / NEAR) / Math.log(FAR / NEAR);
      const far = 11 + (t + (noise(id * 13 + 5) - 0.5) * 0.035) * (this.reach - 11);
      let [x, y] = [0, 0];
      for (let k = 0; k < TRIES; k++) {
        const turn = noise(id * 31 + k * 7919) * Math.PI * 2;
        [x, y] = [Math.round(this.x + Math.cos(turn) * far), Math.round(this.y - Math.sin(turn) * far * FLAT)];
        if (free(x, y)) break;
      }
      this.xs[i] = Math.min(Math.max(x, 2), width - 3);
      this.ys[i] = Math.min(Math.max(y, 10), ground[this.xs[i]] - 2);
      this.inks[i] = Math.round(9.4 - 3.6 * t);
    });
  }

  paint(field: Field, seconds: number, step: number) {
    const { xs, ys, inks, lit } = this;
    this.wave(field, seconds);
    this.warm *= Math.exp(-step * 5);
    for (let i = 0; i < xs.length; i++) field.dot(xs[i], ys[i], inks[i]);
    for (let i = 0; i < xs.length; i++) {
      const age = seconds - lit[i];
      if (age < 0 || age > GLOWS) continue;
      const [x, y] = [xs[i], ys[i]];
      if (age < 0.5) for (const [dx, dy] of CROSS) field.dot(x + dx, y + dy, age < 0.2 ? 11 : 9);
      field.dot(x, y, age < 0.6 ? 13 : 11);
      const way = age / HOME;
      if (way > 1) continue;
      if (way > 0.9) this.warm = Math.min(this.warm + 0.12, 1);
      for (let tail = 0; tail < 3; tail++) {
        const t = Math.max(way ** 1.7 - tail * 0.02, 0);
        field.dot(Math.round(x + (this.x - x) * t), Math.round(y + (this.y - y) * t), 12 - tail * 2);
      }
    }
    const i = this.held === null ? undefined : this.index.get(this.held);
    if (i !== undefined) for (let k = -2; k <= 2; k++) for (const [dx, dy] of [[k, -3], [k, 3], [-3, k], [3, k]]) field.dot(xs[i] + dx, ys[i] + dy, 13);
    const hot = this.warm > 0.35;
    field.rect(this.x - 1, this.y - 2, 3, 5, hot ? 13 : 11);
    field.rect(this.x - 2, this.y - 1, 5, 3, hot ? 13 : 10);
    field.rect(this.x - 1, this.y - 1, 1, 1, 13);
  }

  /** Our question goes out once a second. */
  private wave(field: Field, seconds: number) {
    for (let k = 0; k < 2; k++) {
      const age = (seconds * 0.5 + k / 2) % 1;
      const far = 6 + age * this.reach * 1.05;
      const dots = Math.round(far * 3);
      for (let i = 0; i < dots; i++) {
        const turn = (i / dots) * Math.PI * 2;
        const [x, y] = [Math.round(this.x + Math.cos(turn) * far), Math.round(this.y - Math.sin(turn) * far * FLAT)];
        const { words } = this;
        if (y >= this.ground[x] || (x < words.right + 4 && y < words.bottom + 4) || (i + k) % 2) continue;
        field.dot(x, y, age < 0.3 ? 7 : age < 0.65 ? 6 : 5);
      }
    }
  }
}

const CROSS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
