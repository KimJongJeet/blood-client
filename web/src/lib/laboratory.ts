// The night of /studio: a laboratory in the castle. What one writes runs as blood through three vessels, one for every step
// of the real request: the check, the compiler and the VM. A program that is refused cracks the vessel it got to.

import type { Place, Show } from "./panorama";
import { drawn, type Field, mix, noise, wavy } from "./pixels";
import { hills, moon } from "./scenery";

export type Turn = "idle" | "works" | "done" | "refused";

/** Where the vessels stand, as parts of the free room. */
export const VESSELS = [0.1, 0.42, 0.79];
/** How full each of them is when its step is done. The last one gets all of it. */
const FULL = [0.6, 0.66, 1];

/** How far the glass reaches to both sides of its middle, row by row from the mouth down. */
type Glass = { x: number; y: number; half: number[]; mouth: number; shine: [x: number, y: number, ink: number][] };

/** The lamp under the second vessel. */
const SKULL = drawn(`
...cddddddc...
..cddddddddb..
.cddddddddddb.
.cddddddddddb.
.d111dddd111b.
.d1111dd1111b.
.cd11dddd11db.
..cddd11dddb..
...cdd11ddb...
...cddddddb...
...c1d1d1db...
....c1d1db....`);

const CANDLE = drawn(`
..1..
.ddc.
cddcb
.ddcb
.dcc.
cdcb.
.dcc.
.ddb.
.dcb.
.dcb.
.ddb.
66666
.777.`);

export class Laboratory implements Show {
  glow = 6;
  stale = false;
  drops = 0;
  /** Hears that the last vessel is full to the brim. */
  brim?: () => void;

  private turns: Turn[] = ["idle", "idle", "idle"];
  private level = [0, 0, 0];
  private wet = [0, 0, 0];
  private since = [0, 0, 0];
  private told = true;
  private clock = 0;

  private glasses: Glass[] = [];
  private veins: [x: number, y: number][][] = [];
  private bench = 0;
  private lamp = { x: 0, y: 0 };
  private candles: number[] = [];
  private flock = { x: 0, y: 0, wide: 0 };
  /** How far a place is outside of the great window, or below zero inside. */
  private out: (x: number, y: number) => number = () => 1;

  /** Where the step stands, out of the answer of our server. */
  tell(step: number, turn: Turn) {
    this.turns[step] = turn;
    this.since[step] = 0;
    if (step === 2) this.told = false;
  }

  /** A new program: what an older one left runs out. */
  empty() {
    for (let i = 0; i < 3; i++) this.tell(i, "idle");
  }

  sky(x: number, y: number): boolean {
    return y < this.bench && this.out(x, y) < 0;
  }

  build(still: Field, { room, phone }: Place) {
    const right = phone ? still.width : room.right + 6;
    this.bench = room.bottom - 14;
    const { bench } = this;

    // The great window, and the night behind it.
    const middle = Math.round(right / 2);
    const half = Math.round(Math.min(right / 2 - 13, 76, (bench - room.top) * 0.62));
    const reach = half * 1.22;
    const spring = Math.round(room.top + (phone ? 6 : 8) + half * 1.2);
    this.out = (x, y) => (y >= spring ? Math.abs(x - middle) - half : Math.max(Math.hypot(x - middle - reach + half, y - spring), Math.hypot(x - middle + reach - half, y - spring)) - reach);
    const r = Math.round(Math.min(half * 0.4, 20));
    moon(still, middle + Math.round(half * 0.08), spring - Math.round(r * 0.9), r);
    hills(still, bench - 18, 26, 31, 3, 6);
    hills(still, bench - 2, 20, 57, 1, 4);
    this.flock = { x: middle, y: spring - r, wide: half };
    this.wall(still, middle, half, spring);
    this.table(still);

    // The vessels, and what they stand on.
    const at = VESSELS.map((part) => Math.round(room.left + (room.right - room.left) * part));
    const shapes = [round(12, 4, 8), cone(15, 4, 8, 22), round(22, 7, 7, 0.9)];
    const feet = [phone ? 26 : 30, 26, 0];
    this.glasses = shapes.map((half, i) => ({ x: at[i], y: bench - feet[i] - half.length, half, mouth: i === 2 ? 2 : 6, shine: [] }));
    pile(still, at[0], bench, feet[0]);
    tripod(still, at[1], bench);
    still.lay(SKULL, at[1] - 7, bench - SKULL.height + 1);
    this.lamp = { x: at[1], y: bench - SKULL.height };
    this.candles = phone ? [] : [6, still.width - 7];
    for (const x of this.candles) still.lay(CANDLE, x - 2, bench - CANDLE.height + 1);
    for (const glass of this.glasses) blow(still, glass);

    // The vein: out of the editor, over the arch of the window into the first of them, and on from each to the next.
    const [one, two, three] = this.glasses;
    const arch: [number, number][] = [];
    const [rim, steps] = [reach + 2.5, 60];
    const open = Math.acos((reach - half) / rim);
    for (let k = 0; k <= steps; k++) arch.push([Math.round(middle - reach + half + rim * Math.cos((open * k) / steps)), Math.round(spring - rim * Math.sin((open * k) / steps))]);
    const over = [...arch, ...arch.map(([x, y]): [number, number] => [2 * middle - x, y]).reverse().filter(([, y]) => y < one.y - 16)];
    const [side, ey] = over[0];
    const [ex, end] = over[over.length - 1];
    const from = phone ? curve([[side, bench + 60], [side, bench - 10], [side, spring + 20], [side, ey]]) : curve([[right + 2, spring + 22], [right - 4, spring + 22], [side, spring + 16], [side, ey]]);
    const down = curve([[ex, end], [ex - 5, one.y - 5], [one.x, one.y - 14], [one.x, one.y + 3]]);
    const on = (a: Glass, b: Glass) => {
      const arm = a.y + Math.round(a.half.length * 0.52);
      const x = a.x + a.half[arm - a.y] + 1;
      return curve([[x, arm], [x + 11, arm - 5], [b.x - 1, b.y - 22], [b.x, b.y + 3]]);
    };
    this.veins = [[...from, ...over, ...down], on(one, two), on(two, three)];
    for (const vein of this.veins) {
      for (const [x, y] of vein) still.rect(x - 1, y - 1, 4, 4, 5);
      for (const [x, y] of vein) still.rect(x, y, 2, 2, 1);
      for (const [i, [x, y]] of vein.entries()) if (i % 17 < 7) still.dot(x - 1, y - 1, 9);
    }
  }

  paint(field: Field, seconds: number) {
    const step = Math.min(Math.max(seconds - this.clock, 0), 1);
    this.clock = seconds;
    this.bats(field, seconds);
    this.flow(step);

    flame(field, this.lamp.x, this.lamp.y, this.turns[1] === "works" && this.wet[1] === 1 ? 13 : 6, seconds, 3);
    for (const x of this.candles) flame(field, x, this.bench - CANDLE.height, 6, seconds, x);

    for (let i = 0; i < 3; i++) {
      const turn = this.turns[i];
      const flows = this.wet[i] > 0 && (turn === "works" || (turn === "done" && this.level[i] < FULL[i]) || (turn === "refused" && this.since[i] === 0));
      const { at } = { at: this.veins[i] };
      const end = Math.round(at.length * this.wet[i]);
      const beat = Math.floor(seconds * 40);
      for (let k = 0; k < end; k++) field.rect(at[k][0], at[k][1], 2, 2, flows ? ((((k - beat) % 14) + 14) % 14 < 5 ? 10 : 8) : 6);
      this.blood(field, i, seconds, flows && this.wet[i] === 1);
      if (turn === "refused" && this.since[i] > 0) this.crack(field, i);
      for (const [x, y, ink] of this.glasses[i].shine) field.dot(x, y, ink);
    }
  }

  /** The blood goes from vessel to vessel: into the next only when the one before has all of its own. */
  private flow(step: number) {
    for (let i = 0; i < 3; i++) {
      const turn = this.turns[i];
      const on = turn !== "idle" && (i === 0 || (this.turns[i - 1] === "done" && this.level[i - 1] >= FULL[i - 1]));
      this.wet[i] = Math.min(Math.max(this.wet[i] + (on ? 3 : -3) * step, 0), 1);
      const cracked = turn === "refused" && this.since[i] > 0;
      if (turn === "works" && this.wet[i] === 1) this.since[i] += step;
      const want = turn === "idle" ? 0 : this.wet[i] < 1 ? this.level[i] : turn === "works" ? FULL[i] * 0.86 * (1 - Math.exp(-this.since[i] / 2.4)) : turn === "done" ? FULL[i] : cracked ? 0.2 : 0.42;
      const pace = turn === "idle" ? 1.8 : cracked ? 0.12 : turn === "works" ? 0.5 : 1.5;
      this.level[i] = want > this.level[i] ? Math.min(this.level[i] + pace * step, want) : Math.max(this.level[i] - pace * step, want);
      if (turn === "refused" && this.wet[i] === 1 && (cracked || this.level[i] >= 0.4)) {
        if (!cracked) this.drops += 5;
        this.since[i] += step;
      }
    }
    if (!this.told && this.turns[2] === "done" && this.level[2] >= FULL[2]) {
      this.told = true;
      this.drops += 6;
      this.brim?.();
    }
  }

  private blood(field: Field, i: number, seconds: number, flows: boolean) {
    const { x, y, half, mouth } = this.glasses[i];
    const rows = half.length - mouth;
    const high = this.level[i] * rows;
    const spoiled = this.turns[i] === "refused" && this.since[i] > 0;
    if (flows) {
      const surface = Math.round(y + half.length - high);
      for (let k = y + 3; k < surface; k++) field.rect(x, k, 2, 1, (k + 700 - Math.floor(seconds * 30) % 700) % 7 < 2 ? 10 : 8);
    }
    if (high < 0.5) return;
    const unrest = (flows ? 1.3 : 0.6) * Math.min(high / 6, 1);
    for (let k = Math.max(Math.floor(half.length - high) - 1, 1); k < half.length; k++) {
      const wide = half[k];
      for (let dx = -wide; dx <= wide; dx++) {
        const under = k - (half.length - high) - unrest * Math.sin((x + dx) / 4.4 + seconds * 2.6 + i);
        if (under < 0) continue;
        const t = under / rows;
        const edge = Math.abs(dx) / Math.max(wide, 1);
        const shade = 8.4 - 2.6 * t - (edge > 0.82 ? 1.2 : 0) + (dx < -wide * 0.45 && edge < 0.8 ? 0.8 : 0);
        field.dot(x + dx, y + k, spoiled ? (under < 1 ? 5 : mix(1.2 - t, x + dx, y + k)) : under < 1 ? 11 : under < 2 ? 9 : mix(shade, x + dx, y + k));
      }
    }
    // What boils: bubbles in the blood, steam over the mouth.
    if (this.turns[i] !== "works" || !flows) return;
    for (let n = 0; n < 9; n++) {
      const life = (seconds * (0.7 + noise(n * 5 + i) * 0.8) + noise(n * 5 + 1)) % 1;
      const by = Math.round(y + half.length - 2 - life * (high - 2));
      const bx = Math.round(x + (noise(n * 5 + 2) * 2 - 1) * (half[Math.min(Math.max(by - y, 0), half.length - 1)] - 2));
      if (n % 3 === 0) field.rect(bx, by - 1, 2, 2, 11);
      else field.dot(bx, by, 12);
    }
    for (let n = 0; n < 7; n++) {
      const life = (seconds * 0.55 + noise(n * 3 + 80)) % 1;
      if (life < 0.8) field.rect(Math.round(x + Math.sin(life * 5 + n * 2) * (2 + life * 5)), Math.round(y - 2 - life * 22), life < 0.4 ? 3 : 2, 2, life < 0.3 ? 9 : life < 0.55 ? 7 : 5);
    }
  }

  /** The glass breaks, and what is left runs out black. */
  private crack(field: Field, i: number) {
    const { x, y, half } = this.glasses[i];
    const since = this.since[i];
    const r = Math.max(...half);
    const cy = y + half.length - r;
    const grown = Math.min(since * 4, 1);
    for (const line of CRACKS) {
      for (let k = 0; k + 1 < line.length * grown; k++) {
        const [a, b] = [line[k], line[Math.min(k + 1, line.length - 1)]];
        const [x0, y0, x1, y1] = [Math.round(x + a[0] * r), Math.round(cy + a[1] * r), Math.round(x + b[0] * r), Math.round(cy + b[1] * r)];
        field.line(x0 + 1, y0, x1 + 1, y1, 0);
        field.line(x0, y0, x1, y1, 13);
      }
    }
    // Splinters fly, then the black runs down and lies on the bench.
    if (since < 0.7) for (let n = 0; n < 12; n++) field.dot(Math.round(x + r * 0.6 + (noise(n * 3 + 5) - 0.3) * 60 * since), Math.round(cy + (noise(n * 3 + 6) - 0.8) * 50 * since + 90 * since * since), 13);
    const [lx, ly] = [Math.round(x + 0.42 * r), Math.round(cy + 0.8 * r)];
    const long = Math.min(since * 40, this.bench - ly);
    field.rect(lx, ly, 2, Math.round(long), 0);
    field.rect(lx - 1, ly, 1, Math.round(long * 0.8), 4);
    if (long < this.bench - ly) return;
    const lies = Math.round(Math.min((since - long / 40) * 14, 13));
    field.rect(lx - lies, this.bench, lies * 2 + 2, 2, 0);
    for (const [n, dx] of [-0.6, 0.1, 0.8].entries()) field.rect(Math.round(lx + dx * lies), this.bench + 2, 2, Math.round(lies * (0.4 + 0.5 * noise(n + 40))), 0);
  }

  private bats(field: Field, seconds: number) {
    const along = ((seconds + 4) % 21) / 9;
    if (along > 1) return;
    const { x, y, wide } = this.flock;
    for (const [i, [behind, beside]] of FLOCK.entries()) {
      const bx = Math.round(x + wide * (1.2 - 2.6 * along) + behind);
      const by = Math.round(y - 4 + 16 * along + beside + Math.sin(seconds * 1.3 + i * 1.7) * 2);
      const wings = BAT[Math.floor(seconds * 7 + i * 0.6) % 2];
      for (const [row, line] of wings.entries()) for (let k = 0; k < line.length; k++) if (line[k] === "#" && this.out(bx + k, by + row) < -1) field.dot(bx + k, by + row, 0);
    }
  }

  // What stands still.

  /** Stone around the window. Its frame is laid of wedges, and the moon lights the inner edge. */
  private wall(still: Field, middle: number, half: number, spring: number) {
    for (let y = 0; y < still.height; y++) {
      const row = Math.floor(y / 9);
      for (let x = 0; x < still.width; x++) {
        const far = this.out(x, y);
        if (far < 0) continue;
        const shift = x + (row % 2) * 9 + Math.floor(noise(row * 17) * 7);
        if (far < 6) {
          const wedge = y >= spring ? y / 9 : (Math.atan2(y - spring, x - middle) * half) / 9;
          still.dot(x, y, far < 1 ? (y < spring + 30 ? 8 : 6) : Math.abs(wedge - Math.round(wedge)) < 0.07 ? 1 : mix(3.6 - far * 0.2, x, y));
        } else {
          const stone = noise(row * 131 + Math.floor(shift / 19) * 7);
          still.dot(x, y, y % 9 === 0 || shift % 19 === 0 ? 0 : mix(0.8 + 2.4 * Math.exp(-(far - 5) / 11) + (stone > 0.8 ? 0.6 : 0) + (y % 9 === 1 ? 0.5 : 0), x, y));
        }
      }
    }
    // Its bars, before the moon.
    for (const side of [-1, 1]) {
      const x = middle + side * Math.round(half * 0.36);
      for (let y = 0; y < still.height; y++) {
        if (this.out(x, y) >= 0) continue;
        still.rect(x, y, 2, 1, 0);
        still.dot(x + (side < 0 ? 2 : -1), y, y < spring + 24 ? 7 : 4);
      }
    }
    for (let x = middle - half + 1; x < middle + half; x++) {
      still.rect(x, spring + 14, 1, 2, 0);
      still.dot(x, spring + 13, 5);
    }
  }

  /** The bench: a thick board with its grain, lit along its edge. */
  private table(still: Field) {
    for (let y = this.bench; y < still.height; y++) {
      const down = y - this.bench;
      for (let x = 0; x < still.width; x++) {
        const grain = wavy(x / 17 + down * 0.7, 300 + (down >> 1)) > 0.68;
        still.dot(x, y, down === 0 ? 9 : down === 1 ? 6 : down === 2 ? 4 : down === 5 ? 0 : mix(down < 5 ? 3 : 1.7 + (grain ? 0.8 : 0), x, y, grain ? 0.2 : 0.4));
      }
    }
  }
}

const BOOKS: [wide: number, tall: number, cover: number][] = [[33, 9, 5], [28, 7, 7], [31, 8, 4], [25, 6, 6]];
const CRACKS: [x: number, y: number][][] = [
  [[0.95, -0.35], [0.5, -0.12], [0.12, 0.14], [-0.34, 0.06], [-0.62, 0.42]],
  [[0.5, -0.12], [0.3, 0.38], [0.45, 0.82]],
  [[0.12, 0.14], [0, -0.42], [-0.32, -0.66]],
  [[0.3, 0.38], [-0.08, 0.6], [-0.2, 0.9]],
];
const BAT = [["#...#", "#####", "..#.."], ["..#..", "#####", "#...#"]];
const FLOCK: [x: number, y: number][] = [[0, 0], [11, -7], [13, 5], [22, -3], [27, 7]];

/** Old books under the first vessel. */
function pile(still: Field, x: number, foot: number, high: number) {
  let y = foot;
  for (const [i, [wide, tall, cover]] of BOOKS.entries()) {
    const thick = Math.round((tall / 30) * high);
    const from = x - (wide >> 1) + (i % 2 ? 2 : -1);
    y -= thick;
    still.rect(from, y, wide, thick, cover);
    still.rect(from, y, wide, 1, cover + 2);
    still.rect(from, y + thick - 1, wide, 1, 1);
    still.rect(from + 4, y + 2, wide - 3, thick - 4, 11);
    for (let k = y + 3; k < y + thick - 2; k += 2) still.rect(from + 5, k, wide - 5, 1, 10);
    still.dot(from + 1, y + 2, cover + 3);
  }
}

function tripod(still: Field, x: number, foot: number) {
  const top = foot - 25;
  still.rect(x - 15, top, 31, 2, 0);
  still.rect(x - 15, top, 31, 1, 6);
  for (const [from, to] of [[-13, -16], [13, 16]]) {
    still.line(x + from, top + 2, x + to, foot - 1, 0);
    still.line(x + from + 1, top + 2, x + to + 1, foot - 1, from < 0 ? 5 : 0);
  }
}

/** The glass itself: its outline, a breath of light inside, and the shine that lies over the blood. */
function blow(still: Field, glass: Glass) {
  const { x, y, half } = glass;
  const inside = (dx: number, k: number) => k >= 0 && k < half.length && Math.abs(dx) <= half[k];
  const r = Math.max(...half);
  for (let k = 0; k <= half.length; k++) {
    for (let dx = -r - 2; dx <= r + 2; dx++) {
      if (inside(dx, k)) {
        const behind = still.at[(y + k) * still.width + x + dx];
        still.dot(x + dx, y + k, behind > 9 ? behind - 1 : Math.max(behind, 2));
      } else if (inside(dx - 1, k) || inside(dx + 1, k) || inside(dx, k - 1) || inside(dx, k + 1)) {
        const lit = (-dx * 0.5 - (k - half.length / 2) * 0.8) / r;
        glass.shine.push([x + dx, y + k, Math.min(Math.max(Math.round(10 + lit * 4), 9), 13)]);
      }
    }
  }
  // Two streaks of the moon.
  const from = half.length - Math.round(r * 1.5);
  for (let k = from; k < from + r * 0.8; k++) glass.shine.push([x - half[k] + 2, y + k, 13]);
  for (let k = from + Math.round(r * 0.9); k < from + r * 1.05; k++) glass.shine.push([x - half[k] + 2, y + k, 12]);
  for (let k = 3; k < 8; k++) glass.shine.push([x - half[k] + 1, y + k, 12]);
}

/** A flask with a round belly. `foot` cuts it off below, so that it stands. */
function round(r: number, neck: number, long: number, foot = 0.98): number[] {
  const half = [neck + 1, neck + 1, ...Array<number>(long).fill(neck)];
  for (let y = -Math.floor(Math.sqrt(r * r - neck * neck)); y <= r * foot; y++) half.push(Math.max(Math.round(Math.sqrt(Math.max((r + 0.3) ** 2 - y * y, 0))), 2));
  return half;
}

/** A flask that widens down to its foot. */
function cone(r: number, neck: number, long: number, high: number): number[] {
  const half = [neck + 1, neck + 1, ...Array<number>(long).fill(neck)];
  for (let k = 0; k < high; k++) half.push(Math.round(neck + (r - neck) * Math.min((k + 1) / (high - 2), 1)));
  return [...half, r - 1, r - 3];
}

/** The points of a smooth line from the first corner to the last, drawn towards those between. */
function curve([a, b, c, d]: number[][]): [x: number, y: number][] {
  const points: [number, number][] = [];
  for (let k = 0; k <= 160; k++) {
    const t = k / 160;
    const u = 1 - t;
    const at = (i: number) => Math.round(u * u * u * a[i] + 3 * u * u * t * b[i] + 3 * u * t * t * c[i] + t * t * t * d[i]);
    const last = points.at(-1);
    if (last?.[0] !== at(0) || last[1] !== at(1)) points.push([at(0), at(1)]);
  }
  return points;
}

function flame(field: Field, x: number, y: number, high: number, seconds: number, seed: number) {
  for (let k = 0; k < high; k++) {
    const t = k / high;
    const half = Math.round(high * 0.3 * Math.sin(Math.PI * Math.min(0.22 + t * 0.8, 1)) * (0.85 + 0.35 * wavy(seconds * 9 + k * 0.4, seed)));
    const sway = Math.round(Math.sin(seconds * 7 + k * 0.6 + seed) * t * 1.6);
    for (let dx = -half; dx <= half; dx++) field.dot(x + dx + sway, y - k, Math.abs(dx) < half * 0.6 && t < 0.6 ? 13 : t < 0.62 && Math.abs(dx) < half ? 11 : t < 0.8 ? 9 : 8);
  }
}
