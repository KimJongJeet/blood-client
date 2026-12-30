// The night of /shreds: blocks rain on an old town. A red drop is eight shreds of a block, a pale one eight of those
// that mend it, and both fall when our node had them. A whole block lights a window and moves the clock on by a minute.
// Whoever looks at it holds a glass, and catches what falls into it.

import type { Arrival, Echo } from "./arrivals";
import { CUP, cup } from "./cup";
import type { Box, Place, Show } from "./panorama";
import { type Field, noise } from "./pixels";
import { type Town, town } from "./town";

/** Shreds in a drop, and shreds in a full glass: about a block. */
export const DROP = 8;
const GLASS = 960;
/** Drops in the air, and splashes, at most. */
const MOST = 640;
const SPLASHES = 80;
/** Seconds that a window stays lit. */
const LIT = 9;

/** A shred that came in: of which block, its place in it, who sent it, and milliseconds after the first one of its block. */
export type Fallen = { slot: number; shred: number; leader: string; after: number };
type Due = { at: number; data: number; coding: number; whole: boolean; heavy: boolean; fallen: Fallen | null };

export class Downpour implements Show {
  glow = 8.6;
  stale = false;
  drops = 0;
  /** Shreds that fell into the glass. */
  caught = 0;
  /** The last one that fell. */
  last: Fallen | null = null;

  private due: Due[] = [];
  private known = new Set<string>();
  private sizes: number[] = [];
  private words: Box = { left: 0, top: 0, right: 0, bottom: 0 };
  private town: Town = { panes: [], roofs: [], quay: 0, clock: { x: 0, y: 0, r: 0 } };
  private size = { width: 1, height: 1 };
  private lit = 0;
  private ticks = 0;
  private bolt = { since: -9, aside: 0, seed: 0 };
  /** The glass: where it is, where the hand of the visitor wants it, how full it is, and since when it was full. */
  private glass = { x: -1, goal: -1, inside: 0, full: 0, shone: -9 };
  // Every drop in rows of numbers, so that nothing has to be thrown away.
  private readonly x = new Float32Array(MOST);
  private readonly y = new Float32Array(MOST);
  private readonly fast = new Float32Array(MOST);
  private readonly floor = new Float32Array(MOST);
  private readonly look = new Uint8Array(MOST);
  private readonly splash = Array.from({ length: SPLASHES }, () => ({ x: 0, y: 0, age: 9, ink: 9, wet: false }));
  private spawned = 0;
  private splashed = 0;
  private rest = [0, 0];

  /** What the node wrote down about the newest blocks. */
  hear(arrivals: Arrival[], echo: Echo) {
    for (const { slot, leader, sets, first, whole, transactions } of arrivals) {
      for (const { index, from, pieces, coding, shred } of sets) {
        const key = `${slot}/${index}`;
        if (this.known.has(key)) continue;
        this.known.add(key);
        this.due.push({ at: echo.at(from), data: pieces - coding, coding, whole: false, heavy: false, fallen: { slot, shred, leader, after: (from - first!) * 1000 } });
      }
      if (whole === null || this.known.has(`${slot}`)) continue;
      this.known.add(`${slot}`);
      // The fullest block of the last forty strikes the tower.
      const heavy = this.sizes.length > 12 && transactions > Math.max(...this.sizes);
      this.sizes = [...this.sizes, transactions].slice(-40);
      this.due.push({ at: echo.at(whole), data: 0, coding: 0, whole: true, heavy, fallen: null });
    }
    if (this.known.size > 6_000) this.known = new Set([...this.known].slice(-3_000));
    this.due.sort((a, b) => a.at - b.at);
  }

  /** Holds the glass at this part of the width. */
  hold(part: number) {
    this.glass.goal = Math.min(Math.max(part, 0), 1);
  }

  build(still: Field, place: Place) {
    this.words = place.words;
    this.size = { width: still.width, height: still.height };
    this.town = town(still, place);
    if (this.glass.goal < 0) this.glass.goal = place.phone ? 0.2 : 0.51;
    this.glass.x = this.glass.goal * still.width;
  }

  paint(field: Field, seconds: number, step: number) {
    this.pass(seconds);
    const { glass } = this;
    glass.x += (Math.min(Math.max(glass.goal * field.width, CUP.half + 2), field.width - CUP.half - 3) - glass.x) * Math.min(step * 14, 1);
    if (seconds - this.bolt.since < 0.3) this.strike(field, seconds - this.bolt.since);
    this.windows(field, seconds);
    this.hands(field);
    this.shimmer(field, seconds);
    this.fall(field, step);
    const share = Math.min(glass.inside / GLASS, 1);
    glass.full += (share - glass.full) * Math.min(step * 10, 1);
    if (glass.inside >= GLASS) [glass.inside, glass.shone] = [0, seconds];
    cup(field, Math.round(glass.x), this.rim(field.height), glass.full, seconds - glass.shone < 0.35 ? 1 : 0, seconds);
  }

  private rim(height: number): number {
    return height - CUP.high;
  }

  // What comes from the node.

  /** Everything that was due by now has come. The picture calls it as long as somebody sees it, and the list on its own. */
  pass(seconds: number) {
    let done = 0;
    for (const { at, data, coding, whole, heavy, fallen } of this.due) {
      if (at > seconds) break;
      done++;
      // Whoever comes back to the page after a while does not get the rain of a whole minute at once.
      const late = seconds - at > 0.5;
      if (whole) {
        this.ticks++;
        this.light(at);
        if (heavy && !late && seconds - this.bolt.since > 5) this.bolt = { since: seconds, aside: (noise(this.ticks) - 0.3) * 90, seed: this.ticks };
      } else if (!late) {
        this.last = fallen;
        this.rest[0] += data;
        this.rest[1] += coding;
        for (; this.rest[0] >= DROP; this.rest[0] -= DROP) this.drip(0);
        for (; this.rest[1] >= DROP; this.rest[1] -= DROP) this.drip(1);
      }
    }
    if (done) this.due.splice(0, done);
  }

  /** Half of the rain falls behind the houses, and half before them. */
  private drip(pale: 0 | 1) {
    const n = this.spawned++;
    const i = n % MOST;
    const { width, height } = this.size;
    const x = noise(n * 4) * (width + 12) - 6;
    const near = noise(n * 4 + 1) > 0.5;
    this.x[i] = x;
    this.y[i] = -noise(n * 4 + 2) * 18;
    this.floor[i] = near ? this.town.quay + 6 + noise(n * 4 + 3) ** 1.2 * (height - this.town.quay - 7) : (this.town.roofs[Math.round(x)] ?? this.town.quay);
    this.fast[i] = near ? 250 + 60 * noise(n * 7) : 170 + 40 * noise(n * 7);
    this.look[i] = pale + (near ? 2 : 0);
  }

  /** The next window belongs to this block. */
  private light(since: number) {
    const { panes } = this.town;
    if (panes.length) panes[this.lit++ % panes.length].since = since;
  }

  // What moves.

  private windows(field: Field, seconds: number) {
    const { panes, quay } = this.town;
    for (const { x, y, wide, high, since } of panes) {
      const age = seconds - since;
      if (age > LIT || age < 0) continue;
      const ink = age < 0.2 ? 13 : Math.round(12.4 - 5.4 * (age / LIT) ** 1.5);
      field.rect(x, y, wide, high, ink);
      if (wide === 4) {
        field.dot(x, y, 1);
        field.dot(x + 3, y, 1);
      } else if (high > 3) field.rect(x, y + high - 1, wide, 1, ink - 1);
      // Its light on the water.
      const down = quay + 7 + Math.round((quay - y) * 0.36);
      const sway = Math.round(Math.sin(seconds * 1.6 + y + x) * 0.8);
      for (let k = 0; k < 5; k += 2) if (down + k < field.height) field.rect(x + (k % 4 ? sway : -sway), down + k, wide, 1, Math.max(ink - 4 - (k >> 1), 4));
    }
  }

  private hands(field: Field) {
    const { x, y, r } = this.town.clock;
    for (const [turn, long, ink] of [[this.ticks / 60, r - 2.6, 1], [this.ticks / 720 + 0.83, r - 5.6, 1]]) {
      const [sin, cos] = [Math.sin(turn * Math.PI * 2), Math.cos(turn * Math.PI * 2)];
      field.line(x, y, Math.round(x + sin * long), Math.round(y - cos * long), ink);
      if (long < r - 4) field.line(x + 1, y, Math.round(x + 1 + sin * long), Math.round(y - cos * long), ink);
    }
    field.rect(x - 1, y - 1, 3, 3, 7);
    field.dot(x, y, 0);
  }

  /** The clock on the water. */
  private shimmer(field: Field, seconds: number) {
    const { clock: { x, r }, quay } = this.town;
    const beat = Math.floor(seconds * 2.4);
    for (let y = quay + 7; y < field.height; y += 2) {
      for (let k = 0; k < 2; k++) {
        const long = 2 + Math.floor(noise(y * 37 + k * 5) * r * 0.9);
        const from = Math.round(x - r + noise(y * 91 + k * 17 + ((beat + y) >> 1) * 7) * (2 * r - long));
        field.rect(from, y, long, 1, k ? 9 : 12);
      }
    }
  }

  private strike(field: Field, age: number) {
    const { aside, seed } = this.bolt;
    const { x: end, y, r } = this.town.clock;
    const foot = Math.max(y - r - 44, 14);
    let [x, from] = [end + aside, 5];
    for (let k = 1; k <= 6; k++) {
      const t = k / 6;
      const [nx, ny] = [Math.round(end + aside * (1 - t) + (k < 6 ? (noise(seed + k * 7) - 0.5) * 16 : 0)), Math.round(5 + (foot - 5) * t)];
      if (age < 0.16) field.line(Math.round(x) + 1, from, nx + 1, ny, 10);
      field.line(Math.round(x), from, nx, ny, age < 0.16 ? 13 : 8);
      [x, from] = [nx, ny];
    }
  }

  private fall(field: Field, step: number) {
    const { words, glass } = this;
    const rim = this.rim(field.height);
    for (let i = 0; i < MOST; i++) {
      const floor = this.floor[i];
      if (!floor) continue;
      const was = this.y[i];
      const y = (this.y[i] = was + this.fast[i] * step);
      const [pale, near] = [this.look[i] & 1, this.look[i] > 1];
      const at = Math.round(this.x[i] + (floor - y) * 0.13);
      if (near && was < rim && y >= rim && Math.abs(at - glass.x) < CUP.half) {
        this.floor[i] = 0;
        this.caught += DROP;
        glass.inside += DROP;
        this.land(at, rim - 1, pale ? 13 : 9, false);
        continue;
      }
      if (y >= floor) {
        this.floor[i] = 0;
        this.land(Math.round(this.x[i]), Math.round(floor), pale ? (near ? 12 : 8) : near ? 9 : 6, near);
        continue;
      }
      const long = near ? 8 : 4;
      for (let k = 0; k < long; k++) {
        const down = Math.round(y) - k;
        const x = Math.round(this.x[i] + (floor - down) * 0.13);
        const behind = x > words.left - 4 && x < words.right + 4 && down < words.bottom + 3;
        const ink = pale ? (near ? (k < 2 ? 13 : k < 5 ? 11 : 9) : k < 2 ? 9 : 6) : near ? (k < 2 ? 9 : k < 5 ? 8 : 6) : k < 2 ? 6 : 5;
        field.dot(x, down, behind ? (near ? (pale ? 5 : 4) : 3) : ink);
      }
    }
    for (const mark of this.splash) {
      if (mark.age > 0.22) continue;
      mark.age += step;
      const wide = 1 + Math.round(mark.age * 12);
      const up = mark.wet ? 0 : mark.age < 0.12 ? 1 : 0;
      field.dot(mark.x - wide, mark.y - up, mark.ink - 1);
      field.dot(mark.x + wide, mark.y - up, mark.ink - 1);
    }
  }

  private land(x: number, y: number, ink: number, wet: boolean) {
    const mark = this.splash[this.splashed++ % SPLASHES];
    [mark.x, mark.y, mark.ink, mark.wet, mark.age] = [x, y, ink, wet, 0];
  }
}
