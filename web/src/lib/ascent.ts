// The two pictures of a compressed account. In a V1 tree a vein climbs from it to the heart, the root, and at every step
// another one joins, from above or from below, as the hash beside it stands left or right. In a V2 tree it is the last one in
// the line that waits before the tree, and every one in this line has the face of its own hash.

import { PICTURES } from "./art";
import type { Found, Step } from "./compressed";
import { creature, larger } from "./creature";
import { drawn, Field, noise } from "./pixels";

/** Steps a second that the blood climbs. */
const PACE = 14;
/** Where nobody stands any more. */
const GONE = drawn(`
.......
.......
.......
.......
.......
..333..
.31113.
..333..`);
/** From one in the line to the next, and how much larger the last one is. */
const [WIDE, HIGH, LARGE] = [9, 10, 4];

/** What the pointer is on, and where its note stands. */
export type Spot = { x: number; y: number; below: boolean } & ({ step: Step; i: number } | { leaf: number; hash: string | null });

export class Ascent {
  private found: Found | null = null;
  private since = 0;
  private held = -1;
  private readonly heart = drawn(PICTURES.pulse);
  /** The account itself, and those that stand before it. */
  private own = new Field(0, 0);
  private line_: Field[] = [];
  private width = 1;
  private height = 1;
  /** Of the vein: where it begins, and how far it is from one step to the next. */
  private from = 0;
  private step = 1;
  /** Of the line: how many stand in a row, how many rows, and the first leaf that is shown. */
  private across_ = 1;
  private rows = 1;

  show(found: Found | null, seconds: number) {
    [this.found, this.since, this.held] = [found, seconds, -1];
    if (!found) return;
    this.own = larger(drawn(creature(found.account.hash)), found.queue ? LARGE : 2);
    this.line_ = (found.queue?.leaves ?? []).map((hash) => (hash ? drawn(creature(hash)) : GONE));
  }

  get across() {
    return this.width;
  }

  at(x: number, y: number): Spot | null {
    this.held = -1;
    const { steps, queue } = this.found ?? {};
    if (steps) {
      const i = Math.floor((x - this.from) / this.step);
      if (i < 0 || i >= steps.length) return null;
      this.held = i;
      return { step: steps[i], i, x: this.from + (i + 0.5) * this.step, y: this.line(this.from + (i + 0.5) * this.step), below: steps[i].left };
    }
    if (queue) {
      const [column, row] = [Math.floor(x / WIDE), Math.floor((y - this.top) / HIGH)];
      const i = queue.leaves.length - 1 - this.across_ * this.rows + row * this.across_ + column;
      if (column < 0 || column >= this.across_ || row < 0 || row >= this.rows || i < 0) return null;
      this.held = i;
      return { leaf: queue.first + i, hash: queue.leaves[i], x: (column + 0.5) * WIDE, y: this.top + row * HIGH, below: false };
    }
    return null;
  }

  leave() {
    this.held = -1;
  }

  private get top() {
    return Math.floor((this.height - this.rows * HIGH) / 2) + 1;
  }

  private line(x: number) {
    const to = this.width - this.heart.width - 2;
    return Math.round(this.height * 0.75 - ((x - this.from) / (to - this.from)) * this.height * 0.42 + Math.sin(x / 9) * 1.4);
  }

  paint(field: Field, seconds: number) {
    [this.width, this.height] = [field.width, field.height];
    if (this.found?.queue) this.waits(field, seconds);
    else this.climbs(field, seconds, this.found?.steps ?? []);
  }

  private climbs(field: Field, seconds: number, steps: Step[]) {
    const { width, height } = field;
    const { heart, own } = this;
    this.from = 17;
    const to = width - heart.width - 2;
    this.step = (to - this.from) / 26;
    const climbed = steps.length ? (seconds - this.since) * PACE : 0;
    const thin = this.step < 6;

    for (let i = 0; i < steps.length; i++) {
      const { beside, left } = steps[i];
      const meet = Math.round(this.from + (i + 0.5) * this.step);
      const lit = climbed > i;
      // As long as its hash wants it.
      const far = 3 + noise(beside.charCodeAt(5) * 97 + beside.charCodeAt(9)) * height * 0.2;
      const end = left ? far : height - 1 - far;
      const begin = meet - Math.round(this.step * 1.5);
      const foot = this.line(meet);
      const ink = i === this.held ? 11 : lit ? 8 : 4;
      const flows = (seconds * 0.8 + i * 0.37) % 1;
      const long = Math.round(Math.abs(end - foot));
      for (let k = 0; k <= long; k++) {
        const way = k / long;
        // It comes down steeply and leans into the vein.
        const x = Math.round(begin + (meet - begin) * way * way);
        const y = Math.round(end + (foot - end) * way);
        field.dot(x, y, lit && Math.abs(way - flows) < 0.05 ? 12 : ink);
        if (!thin) field.dot(x + 1, y, lit ? 6 : 3);
      }
      const r = thin ? 1 : 2;
      const y = Math.round(end);
      field.rect(begin - r, y - r + 1, 2 * r + 1, 2 * r - 1, ink);
      field.rect(begin - r + 1, y - r, 2 * r - 1, 2 * r + 1, ink);
      field.dot(begin - r + 1, y - r + 1, i === this.held ? 13 : lit ? 11 : 6);
    }

    // The vein itself, and how far the blood has come in it.
    const reach = this.from + climbed * this.step;
    const thick = thin ? 2 : 3;
    for (let x = this.from - 3; x <= to + 5; x++) {
      const y = this.line(x);
      const lit = x < reach;
      field.rect(x, y - thick, 1, 2 * thick + 1, lit ? 5 : 2);
      field.rect(x, y - thick + 1, 1, 2 * thick - 1, lit ? (x > reach - 3 ? 12 : 8) : 1);
      if (lit) field.dot(x, y - thick + 1, 10);
      if (lit && (x - Math.floor(seconds * 14) + 9000) % 13 < 3) field.dot(x, y + 1, 11);
    }
    field.lay(own, 0, this.line(this.from) - 9);

    // It beats once the blood is there.
    const beats = this.found?.holds && climbed > steps.length;
    const strong = beats && (seconds % 1.15 < 0.14 || (seconds % 1.15 > 0.26 && seconds % 1.15 < 0.36));
    const [left, top] = [width - heart.width, this.line(to) - 10 - (strong ? 1 : 0)];
    for (let y = 0; y < heart.height; y++) for (let x = 0; x < heart.width; x++) {
      const ink = heart.at[y * heart.width + x];
      if (ink < 14) field.dot(left + x, top + y, beats ? Math.min(ink + (strong ? 1 : 0), 13) : Math.max(ink - 6, 2));
    }
  }

  private waits(field: Field, seconds: number) {
    const { line_, own } = this;
    this.across_ = Math.floor((field.width - own.width - 8) / WIDE);
    this.rows = Math.min(Math.floor(field.height / HIGH), Math.ceil((line_.length - 1) / this.across_));
    const cells = this.across_ * this.rows;
    // They come from the front of the line.
    const here = (seconds - this.since) * 260;
    for (let k = 0; k < cells; k++) {
      const i = line_.length - 1 - cells + k;
      if (i < 0 || k > here) continue;
      // Now and then one of them hops, and the one under the pointer does not stop.
      const hops = i === this.held ? (seconds * 5) % 1 < 0.5 : line_[i] !== GONE && (seconds + noise(i) * 9) % 9 < 0.18;
      field.lay(line_[i], (k % this.across_) * WIDE, this.top + Math.floor(k / this.across_) * HIGH - (hops ? 1 : 0));
    }
    if (here > cells) field.lay(own, field.width - own.width - 2, this.top + this.rows * HIGH - own.height - 2 - (seconds % 1.6 < 0.16 ? 3 : 0));
  }
}
