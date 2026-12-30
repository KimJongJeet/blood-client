// What stands around the rocket of the launchpad: the tower with its lamps, arms and hoses, the glass tanks that keep the
// blood, a bunker, the rails and a barbed fence. Every place is counted from the middle of the rocket and from the ground.

import type { Box } from "./panorama";
import { drawn, type Field, mix } from "./pixels";
import { castle, hills } from "./scenery";
import { GRID } from "./smoke";

export const LAMPS = 8;
const STOREY = 10;
/** The right edge of the tower, and where the pipe climbs beside it. */
const TOWER = { left: -43, right: -24, pipe: -21 };
/** Where the hoses leave the pipe and where they meet the tank, above the ground. */
const HOSES: [from: number, to: number][] = [[55, 48], [40, 33]];
const ARMS = [63, 24];
const GLOBES: [x: number, up: number, r: number][] = [[-63, 14, 11], [-86, 11, 8]];

const DISH = drawn(`
9.......b
98.....8.
.98..77..
.698.7...
..6998...
...6699..
...66.999
...6.....
..776....`);

/** A pixel that the fire lights up: where, which ink, and how strong it has to burn for that. */
type Lit = [at: number, ink: number, from: number];

export class Gantry {
  private lit = new Int32Array(0);
  private inks = new Uint8Array(0);
  private from = new Float32Array(0);
  private fence = new Int32Array(0);
  private wires = new Uint8Array(0);
  /** The pixels of the glass tanks: column, row, and how much light falls on them. */
  private globes: { x: number; y: number; r: number; pixels: Int8Array }[] = [];
  private readonly waves = new Int8Array(32);
  private readonly found: Lit[] = [];

  /** `free` leaves out the castle and the bunker, for a picture that has something of its own in their places. A tank that would
   *  touch one of the boxes `over` it is smaller, and not there if hardly anything of it were left. */
  constructor(still: Field, private readonly x: number, private readonly ground: number, moon: { x: number; y: number; r: number }, free = false, over: Box[] = []) {
    const far = Math.round(moon.x + moon.r * 1.36);
    const panes = still.width - far > 26 && !free ? castle(still, far, ground - 6, 0.7) : [];
    hills(still, ground - 2, 13, 21, 1, 4);
    for (const [px, py, high] of panes) still.rect(px, py, 1, high, 11);
    this.floor(still, moon);
    if (!free) this.bunker(still);
    for (const [gx, up, most] of GLOBES) {
      const middle = (r: number) => ground - up + most - r;
      const clear = (r: number) => over.every(({ right, bottom }) => Math.hypot(Math.max(x + gx - right, 0), Math.max(middle(r) - bottom, 0)) >= r + 2);
      let r = most;
      while (r > 4 && !clear(r)) r--;
      if (r > 4 && x + gx - r > 1) this.globe(still, x + gx, middle(r), r);
    }
    this.tower(still);
    this.haze(still);
    this.wire(still);
    this.lit = Int32Array.from(this.found, ([at]) => at);
    this.inks = Uint8Array.from(this.found, ([, ink]) => ink);
    this.from = Float32Array.from(this.found, ([, , from]) => from);
    this.found.length = 0;
  }

  // What moves.

  /** The fire lights up the ground and every edge that looks at it. */
  blaze(field: Field, power: number) {
    const { lit, inks, from } = this;
    for (let i = 0; i < lit.length; i++) if (from[i] < power) field.at[lit[i]] = inks[i];
  }

  /** The tanks, `level` full. */
  stock(field: Field, level: number, seconds: number) {
    const { waves } = this;
    for (const { x, y, r, pixels } of this.globes) {
      const top = r - 2 - level * (r * 2 - 5);
      for (let dx = -r; dx <= r; dx++) waves[dx + r] = Math.round(top + 0.6 * Math.sin(seconds * 2.2 + dx * 0.5));
      for (let k = 0; k < pixels.length; k += 3) {
        const dx = pixels[k];
        const dy = pixels[k + 1];
        const light = pixels[k + 2] / 32;
        const over = dy - waves[dx + r];
        const rim = dx * dx + dy * dy > (r - 0.7) * (r - 0.7);
        field.dot(x + dx, y + dy, rim ? (light > 0.45 ? 11 : light > -0.1 ? 7 : 4) : over < 0 ? (light > 0.8 ? 4 : 2) : over === 0 ? 10 : mix(6 + light * 2.6, x + dx, y + dy, 0.6));
      }
      field.rect(x + (r >> 1) - 1, y - (r >> 1) - 1, 2, 2, 13);
      field.dot(x + (r >> 1) + 1, y - (r >> 1) + 1, 12);
    }
  }

  /** The first `on` lamps of the tower burn, from below. */
  lamps(field: Field, on: number, seconds: number) {
    const { x, ground } = this;
    for (let k = 0; k < LAMPS; k++) {
      const y = ground - 4 - STOREY - k * STOREY + 3;
      for (const lx of [x + TOWER.left - 3, x + TOWER.right + 1]) {
        field.rect(lx, y, 2, 2, k < on ? 13 : 5);
        if (k >= on) continue;
        field.rect(lx - 1, y, 1, 2, 9);
        field.rect(lx + 2, y, 1, 2, 9);
        field.rect(lx, y - 1, 2, 1, 9);
        field.rect(lx, y + 2, 2, 1, 9);
      }
    }
    // The lift goes up and down behind the ladder.
    const lift = ground - 13 - Math.round((0.5 - 0.5 * Math.cos(seconds * 0.45)) * 60);
    field.rect(x - 33, lift, 5, 6, 6);
    field.rect(x - 32, lift + 1, 3, 2, 12);
  }

  /** The arms reach over as far as `reach` says: 1 while they hold the rocket. */
  arms(field: Field, reach: number) {
    const { x, ground } = this;
    for (const [i, up] of ARMS.entries()) {
      const from = x + TOWER.right + 1;
      const long = Math.round(4 + (i ? 5 : 9) * reach);
      const y = ground - up - Math.round((1 - reach) * 3);
      for (let k = 0; k < long; k++) {
        const thick = 4 - Math.round((k / long) * 1.5);
        field.dot(from + k, y, 10);
        field.dot(from + k, y + thick, 5);
        for (let j = 1; j < thick; j++) field.dot(from + k, y + j, (k + j) % 3 === 0 ? 6 : 1);
      }
      field.rect(from + long, y - 1, 1, 6, 11);
    }
  }

  /** The pipe from the tanks and the two hoses into the rocket. While it is `pumping`, the blood runs through them in pulses. */
  hoses(field: Field, reach: number, pumping: boolean, seconds: number) {
    const { x, ground } = this;
    const climb = x + TOWER.pipe;
    const beat = (along: number) => pumping && (((along - seconds * 62) % 21) + 21) % 21 < 8;
    const start = x + GLOBES[0][0];
    for (let px = Math.max(start, 0); px <= climb; px++) {
      const full = beat(px - start);
      field.dot(px, ground - 3, full ? 11 : 7);
      field.dot(px, ground - 2, full ? 9 : 4);
    }
    const foot = climb - start;
    for (let up = 3; up <= HOSES[0][0]; up++) {
      const full = beat(foot + up);
      field.dot(climb, ground - up, full ? 9 : 4);
      field.dot(climb + 1, ground - up, full ? 11 : 7);
    }
    for (const [from, to] of HOSES) {
      const [bx, by] = [climb + 1 + 10 * reach, ground - to + (1 - reach) * 9];
      for (let k = 0; k <= 14; k++) {
        const t = k / 14;
        const px = Math.round(climb + 1 + (bx - climb - 1) * t);
        const py = Math.round(ground - from + (by - ground + from) * t + 5 * Math.sin(Math.PI * t) * (0.6 + 0.4 * reach));
        const full = beat(foot + from + k);
        field.dot(px, py + 1, full ? 9 : 5);
        field.dot(px, py, full ? 11 : 8);
      }
      field.rect(Math.round(bx), Math.round(by) - 1, 1, 4, 12);
    }
  }

  /** The table on wheels that a rocket stands on, open in the middle for the fire. */
  table(field: Field, x: number, hot: boolean) {
    const y = this.ground - 6;
    field.rect(x - 21, y, 43, 1, 11);
    for (let k = -21; k < 22; k++) for (let j = 1; j < 4; j++) field.dot(x + k, y + j, Math.abs(k) < 5 ? (hot ? 12 : 1) : (k + j + 66) % 6 < 3 ? 7 : 12);
    field.rect(x - 21, y + 4, 43, 1, 1);
    for (const w of [-19, -13, 9, 15]) {
      field.rect(x + w, y + 5, 5, 4, 0);
      field.rect(x + w + 1, y + 5, 3, 1, 6);
      field.rect(x + w + 2, y + 6, 1, 2, 8);
    }
  }

  /** The fence stands before everything. */
  front(field: Field) {
    const { fence, wires } = this;
    for (let i = 0; i < fence.length; i++) field.at[fence[i]] = wires[i];
  }

  // What stands still.

  /** One pixel of something solid, and what it looks like in the light of the fire. */
  private put(still: Field, x: number, y: number, night: number, day = 0) {
    if (x < 0 || x >= still.width || y < 0 || y >= still.height) return;
    still.dot(x, y, night);
    if (day <= night) return;
    const from = Math.hypot(x - this.x, y - this.ground) / 230 + 0.14 * GRID[(y & 3) * 4 + (x & 3)];
    if (from < 1) this.found.push([y * still.width + x, day, from]);
  }

  /** The fire makes the night around the pad glow. */
  private haze(still: Field) {
    const { x, ground } = this;
    const [middle, far] = [ground - 10, 74];
    const taken = new Set(this.found.map(([at]) => at));
    for (let y = Math.max(middle - far, 0); y < ground; y++) {
      for (let px = Math.max(x - far, 0); px < Math.min(x + far, still.width); px++) {
        const at = y * still.width + px;
        const night = still.at[at];
        const day = mix(night + 5.4 * Math.exp(-Math.hypot(px - x, (y - middle) * 1.15) / 25) - 0.3, px, y);
        if (night < 6 && day > night && !taken.has(at)) this.found.push([at, day, 0.1 + 0.5 * GRID[(y & 3) * 4 + (px & 3)]]);
      }
    }
  }

  private floor(still: Field, moon: { x: number; r: number }) {
    const { ground, x } = this;
    for (let y = ground; y < still.height; y++) {
      const deep = (y - ground) / (still.height - ground);
      for (let px = 0; px < still.width; px++) {
        const far = (px - moon.x) / (moon.r * 1.2);
        const night = y === ground ? (Math.abs(far) < 1.3 ? 9 : 6) : mix(4 - 2.6 * deep + 2.2 * Math.exp(-far * far) * (1 - deep), px, y);
        const near = Math.abs(px - x);
        this.put(still, px, y, night, near < 150 ? mix(11 - near / 16 - 4.6 * deep, px, y) : 0);
      }
    }
    // The rails, from edge to edge.
    for (let px = 0; px < still.width; px++) {
      if (px % 5 < 2) for (const dy of [2, 4, 5]) this.put(still, px, ground + dy, 2);
      const shine = Math.abs(px - moon.x) < moon.r * 1.1;
      this.put(still, px, ground + 3, shine ? 10 : 7, 12);
      this.put(still, px, ground + 6, shine ? 9 : 6, 11);
    }
  }

  private bunker(still: Field) {
    const { ground, x } = this;
    const [left, right, high] = [x - 146, x - 101, 12];
    if (right < 30) return;
    for (let k = 0; k <= high; k++) {
      const inset = Math.round((k / high) ** 1.6 * 7);
      for (let px = left + inset; px <= right - inset; px++) this.put(still, px, ground - k, k === high ? 7 : px >= right - inset - 1 ? 5 : k > high - 3 ? 2 : 1, k === high || px >= right - inset - 1 ? 9 : 0);
    }
    for (let px = left + 11; px < right - 12; px += 7) {
      still.rect(px, ground - 7, 4, 2, 11);
      still.rect(px, ground - 5, 4, 1, 5);
    }
    // A mast and a dish that listens to the moon.
    still.rect(left + 12, ground - high - 11, 1, 11, 5);
    still.dot(left + 12, ground - high - 12, 9);
    still.lay(DISH, right - 21, ground - high - DISH.height);
  }

  private globe(still: Field, x: number, y: number, r: number) {
    const { ground } = this;
    for (const side of [-1, 0, 1]) {
      const px = x + side * Math.round(r * 0.72);
      for (let py = y; py < ground; py++) this.put(still, px, py, side > 0 ? 6 : 3, 9);
    }
    still.rect(x - 2, y - r - 2, 5, 3, 1);
    still.rect(x - 2, y - r - 2, 5, 1, 9);
    const pixels: number[] = [];
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const far = (dx * dx + dy * dy) / ((r + 0.35) * (r + 0.35));
        if (far <= 1) pixels.push(dx, dy, Math.round((dx * 0.6 - dy * 0.62) / r * 32 + Math.sqrt(1 - far) * 12));
      }
    }
    this.globes.push({ x, y, r, pixels: Int8Array.from(pixels) });
  }

  private tower(still: Field) {
    const { ground, x } = this;
    const [left, right] = [x + TOWER.left, x + TOWER.right];
    const top = ground - 5 - LAMPS * STOREY;
    for (let k = 0; k < LAMPS; k++) {
      const y = ground - 5 - k * STOREY;
      still.line(left + 2, y, right - 2, y - STOREY, 2);
      still.line(left + 2, y - STOREY, right - 2, y, 4);
    }
    // The shaft of the lift, and a ladder beside it.
    for (let y = top; y < ground; y++) {
      still.rect(x - 34, y, 7, 1, 1);
      still.dot(x - 27, y, 5);
      still.dot(x - 40, y, 5);
      still.dot(x - 37, y, 5);
      if (y % 2) still.rect(x - 39, y, 2, 1, 3);
    }
    for (let y = top - 2; y <= ground; y++) {
      for (const [k, ink] of [1, 3, 5].entries()) this.put(still, left + k, y, ink, k === 2 ? 8 : 0);
      for (const [k, ink] of [1, 4, 9].entries()) this.put(still, right - 2 + k, y, ink, k === 2 ? 12 : k === 1 ? 8 : 0);
    }
    for (let k = 0; k <= LAMPS; k++) {
      const y = ground - 5 - k * STOREY;
      for (let px = left - 3; px <= right + 2; px++) {
        this.put(still, px, y, px > right - 5 ? 9 : 6, 10);
        this.put(still, px, y + 1, 1, 7);
      }
    }
    still.rect(x - 34, top - 8, 1, 8, 5);
  }

  private wire(still: Field) {
    const { width, height } = still;
    const at: number[] = [];
    const inks: number[] = [];
    const dot = (x: number, y: number, ink: number) => {
      if (x < 0 || x >= width || y < 0 || y >= height) return;
      at.push(y * width + x);
      inks.push(ink);
    };
    const gap = 34;
    for (let x = 0; x < width; x++) {
      const sag = Math.round(1.4 * Math.sin((((x + 20) % gap) / gap) * Math.PI));
      for (const [i, up] of [10, 6, 2].entries()) {
        const y = height - up + sag;
        dot(x, y, 0);
        if ((x + i * 4) % 9 !== 4) continue;
        for (const [dx, dy] of [[-1, -1], [1, 1], [1, -1], [-1, 1]]) dot(x + dx, y + dy, 0);
        if (!i) dot(x, y - 1, 7);
      }
    }
    for (let x = gap - 20; x < width; x += gap) {
      for (let y = height - 12; y < height; y++) for (const [k, ink] of [0, 0, 6].entries()) dot(x + k, y, ink);
      for (let k = 0; k < 4; k++) for (const [j, ink] of [0, 0, 6].entries()) dot(x - k + j - 1, height - 13 - k, ink);
    }
    this.fence = Int32Array.from(at);
    this.wires = Uint8Array.from(inks);
  }
}
