// Where the fees of a coin go, shown beside its rocket: a pipe leads the blood to one large figure of glass, to a row of small
// ones, or into a furnace. What stands there sinks into the ground when somebody chooses another.

import { CLEAR, drawn, Field, mix, noise } from "./pixels";

export type Fees = "creator" | "holders" | "burn";

/** How fast the blood runs, how long a pulse of it is, and how far behind it the next one comes. */
const [PACE, PULSE, GAP] = [27, 9, 30];
/** So many seconds a drop hangs before it falls, and how fast it gets. */
const [HANGS, FALLS] = [0.28, 120];
/** So many seconds something needs to sink, and to come up. */
const [SINKS, RISES] = [0.2, 0.3];
/** So many drops fill a figure. */
const FILL = { creator: 12, holders: 5, burn: 1 };
/** How full they get: there is always room for a drop to fall in the large one. */
const MOST = { creator: 0.68, holders: 0.93, burn: 0 };

/** The figures: a to d is their glass, 7 to 9 is what the blood fills. */
const LARGE = edged(`
.......bbcc.......
.....bb8889cc.....
....b7788889dc....
....a77888899c....
....a77888d99c....
....a77888899c....
....a77888899c....
.....a788899c.....
......a7889c......
.......a89c.......
....bbba88cccc....
..bb7788888899cc..
.b7788888888899dc.
b7788888888888999c
a7788888888888999c
a7788888888888d99c
a7788888888888d99c
a7788888888888999c`);
const SMALL = edged(`
..bc..
.a89c.
.a89c.
..ac..
.bb8c.
a7889c
a7889c
a7889c
a7889c`);

/** A picture with a dark line around it, or it would melt into the moon. */
function edged(art: string): Field {
  const inner = drawn(art);
  const all = new Field(inner.width + 2, inner.height + 1);
  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < inner.width && y < inner.height && inner.at[y * inner.width + x] !== CLEAR;
  for (let y = 0; y < all.height; y++) {
    for (let x = 0; x < all.width; x++) {
      if (inside(x - 1, y - 1)) all.dot(x, y, inner.at[(y - 1) * inner.width + x - 1]);
      else if (inside(x - 2, y - 1) || inside(x, y - 1) || inside(x - 1, y - 2) || inside(x - 1, y)) all.dot(x, y, 1);
    }
  }
  return all;
}

/** One of the three with its pipe. The pipe goes along the ground to `climb`, up to `high`, and over to its last spout. */
type Way = { climb: number; high: number; spouts: number[]; figure: Field | null };

export class Outlet {
  kind: Fees = "creator";
  /** From when until when blood comes in at the beginning of the pipe. */
  flow = { from: -Infinity, until: Infinity };
  /** Whether the first picture shows the figures filled. */
  filled = true;

  private shown: Fees = "creator";
  private fresh = true;
  /** How far it is in the ground: 0 stands, 1 is gone. */
  private sunk = 0;
  /** Where the pipe on the ground ends. */
  private end: number;
  private readonly ways: Record<Fees, Way>;
  /** For every spout: how full the figure under it is, and the seconds since its last drop arrived. */
  private readonly levels = new Float32Array(16);
  private readonly since = new Float32Array(16).fill(9);
  private readonly oven: Oven;

  constructor(still: Field, private readonly left: number, right: number, private readonly ground: number) {
    const room = right - left;
    const tight = room < 44;
    const middle = left + (tight ? 12 : Math.round(room * 0.52));
    const first = left + (tight ? 4 : 14);
    const pitch = tight ? 7 : 8;
    const oven = new Oven(tight ? 17 : 31, tight ? 15 : 17);
    oven.x = tight ? left + 5 : middle - (oven.wide >> 1);
    this.oven = oven;
    this.ways = {
      creator: { climb: middle - (tight ? 12 : 13), high: 22, spouts: [middle], figure: LARGE },
      holders: { climb: first - (tight ? 5 : 6), high: 18, spouts: Array.from({ length: Math.min(Math.floor((right - 3 - first) / pitch) + 1, 16) }, (_, i) => first + i * pitch), figure: SMALL },
      burn: { climb: oven.x - 3, high: oven.tall + 3, spouts: [oven.x + (oven.wide >> 1)], figure: null },
    };
    this.end = this.ways.creator.climb;
    // The slot in the floor that they come out of.
    const from = tight ? left : first - 8;
    still.rect(from, ground, right - 1 - from, 1, 0);
    still.rect(from, ground + 1, right - 1 - from, 1, 1);
    for (const x of [from - 1, right - 1]) still.rect(x, ground, 1, 2, 10);
  }

  paint(field: Field, seconds: number, step: number) {
    this.go(seconds, step);
    const { left, ground, ways, shown, levels, since, oven } = this;
    const { climb, high, spouts, figure } = ways[shown];
    const down = Math.round(this.sunk * 25);
    const end = Math.round(this.end);
    const beat = (along: number) => (((along - seconds * PACE) % GAP) + GAP) % GAP < PULSE && this.came(along, seconds);

    field.rect(left, ground - 5, 2, 5, 12);
    field.rect(left + 2, ground - 5, 1, 5, 5);
    for (let x = left + 3; x <= end; x++) {
      const full = beat(x - left);
      field.dot(x, ground - 4, 1);
      field.dot(x, ground - 3, full ? 11 : 7);
      field.dot(x, ground - 2, full ? 9 : 4);
    }
    if (shown === "burn") oven.paint(field, ground, down, seconds, since[0]);
    // Up, and over the heads.
    for (let up = 3; up <= high; up++) {
      const y = ground - up + down;
      if (y >= ground - 1) continue;
      const full = beat(climb - left + up);
      field.dot(climb - 1, y, 1);
      field.dot(climb, y, full ? 11 : 7);
      field.dot(climb + 1, y, full ? 9 : 4);
      field.dot(climb + 2, y, 1);
    }
    const over = spouts[spouts.length - 1];
    const top = ground - high + down;
    for (let x = climb; x <= over; x++) {
      const full = beat(x - left + high);
      if (top - 1 < ground) field.dot(x, top - 1, 1);
      if (top < ground) field.dot(x, top, full ? 11 : 7);
      if (top + 1 < ground) field.dot(x, top + 1, full ? 9 : 4);
      if (top + 2 < ground) field.dot(x, top + 2, 1);
    }
    for (let i = 0; i < spouts.length; i++) {
      const x = spouts[i];
      const mouth = top + 2;
      if (mouth < ground) field.rect(x - 1, mouth, 3, 1, 12);
      if (figure) this.figure(field, figure, x - (figure.width >> 1), down, levels[i], since[i], seconds);
      if (down) continue;
      const age = this.age(i, seconds);
      if (!this.came(this.way(i), seconds - age)) continue;
      const from = this.from();
      const y = Math.round(from + (age < HANGS ? 0 : 0.5 * FALLS * (age - HANGS) ** 2));
      if (y >= this.land(i)) continue;
      field.dot(x, y, 9);
      field.dot(x, y + 1, age < HANGS * 0.5 ? 9 : 12);
      if (age < HANGS * 0.5) continue;
      field.dot(x - 1, y + 1, 8);
      if (figure !== SMALL) field.dot(x + 1, y + 1, 9);
      field.dot(x, y + 2, 8);
      if (figure === SMALL) field.dot(x - 1, y + 2, 7);
    }
  }

  /** Whether what is so far along the pipe at a moment came in while there was a flow. */
  private came(along: number, seconds: number) {
    const start = seconds - along / PACE;
    return start >= this.flow.from && start <= this.flow.until;
  }

  /** How long the way to a spout is. */
  private way(i: number) {
    const { high, spouts } = this.ways[this.shown];
    return spouts[i] - this.left + high;
  }

  /** Seconds since a pulse last came to a spout. */
  private age(i: number, seconds: number) {
    return ((((seconds * PACE - this.way(i)) % GAP) + GAP) % GAP) / PACE;
  }

  /** The row in which a drop appears: under its spout, or inside where the pipe goes into something. */
  private from() {
    const { shown, ground, ways, oven } = this;
    return ground - (shown === "burn" ? oven.mouth.high + 1 : shown === "creator" ? LARGE.height - 2 : ways.holders.high - 3);
  }

  /** The row in which it arrives: on the blood, on a head, or in the fire. */
  private land(i: number) {
    const { shown, ground, levels } = this;
    return ground - (shown === "burn" ? 5 : shown === "holders" ? SMALL.height : LARGE.height - surface(LARGE, levels[i]) + 1);
  }

  private go(seconds: number, step: number) {
    const { ways, levels, since, kind } = this;
    if (this.fresh) {
      // Nobody has to wait for the first picture.
      this.fresh = false;
      this.shown = kind;
      this.end = ways[kind].climb;
      levels.fill(this.filled ? MOST[kind] : 0);
    }
    if (this.shown !== kind) {
      this.sunk += step / SINKS;
      if (this.sunk >= 1) {
        this.sunk = 1;
        this.shown = kind;
        levels.fill(0);
        since.fill(9);
      }
    } else this.sunk = Math.max(this.sunk - step / RISES, 0);
    const { climb, spouts } = ways[this.shown];
    const goal = this.shown === kind ? climb : Math.min(climb, ways[kind].climb);
    this.end += Math.min(Math.max(goal - this.end, -step * 160), step * 160);
    for (let i = 0; i < spouts.length; i++) {
      since[i] += step;
      const falls = HANGS + Math.sqrt((2 * Math.max(this.land(i) - this.from(), 1)) / FALLS);
      const age = this.age(i, seconds);
      if (this.sunk || age < falls || age - step >= falls || !this.came(this.way(i), seconds - age)) continue;
      since[i] = 0;
      levels[i] = Math.min(levels[i] + MOST[this.shown] / FILL[this.shown], MOST[this.shown]);
    }
  }

  private figure(field: Field, figure: Field, x: number, down: number, level: number, since: number, seconds: number) {
    const { ground } = this;
    const { width, height, at } = figure;
    const calm = surface(figure, level);
    const ripple = 1.3 * Math.exp(-since * 2.6);
    for (let j = 0; j < height; j++) {
      const y = ground - height + j + down;
      if (y >= ground) break;
      for (let i = 0; i < width; i++) {
        const ink = at[j * width + i];
        if (ink === CLEAR) continue;
        if (ink < 7 || ink > 9) {
          field.dot(x + i, y, ink);
          continue;
        }
        const line = Math.round(calm + ripple * Math.sin(seconds * 13 + i * 1.1));
        field.dot(x + i, y, j < line ? 2 : j === line ? 11 : ink);
      }
    }
    if (since < 0.13 && !down) {
      const y = ground - height + calm - 2;
      field.dot(x + (width >> 1) - 1, y, 10);
      field.dot(x + (width >> 1) + 1, y - 1, 10);
    }
  }
}

/** The row of a figure in which the blood ends. */
const surface = (figure: Field, level: number) => Math.round((figure.height - 1) * (1 - level) + 0.6);

/** A furnace of brick with a fire in its mouth and a chimney. The pipe goes in through its roof. */
class Oven {
  x = 0;
  readonly mouth: { left: number; wide: number; high: number };
  /** As it looks beside a small fire, a larger one, and a blaze. */
  private readonly looks: Field[];

  constructor(readonly wide: number, readonly tall: number) {
    const open = Math.round(wide * 0.56) | 1;
    this.mouth = { left: (wide - open) >> 1, wide: open, high: tall - 4 };
    this.looks = [0, 0.5, 1].map((fire) => this.built(fire));
  }

  private built(fire: number): Field {
    const { wide, tall, mouth } = this;
    const all = new Field(wide, tall + 7);
    const roof = all.height - tall;
    const [cx, cy] = [(wide - 1) / 2, all.height - 3];
    const chimney = wide > 20 ? 5 : 3;
    const stack = wide - chimney - 2;
    for (let y = 0; y < roof; y++) {
      for (let k = 0; k < chimney; k++) all.dot(stack + k, y, y < 2 ? (k === chimney - 1 ? 12 : y ? 5 : 9) : k === chimney - 1 ? 9 : k ? 3 : 1);
    }
    for (let y = roof; y < all.height; y++) {
      const row = y - roof;
      const inset = row === 0 ? 1 : 0;
      for (let x = inset; x < wide - inset; x++) {
        const joint = row % 3 === 2 || (x + (Math.floor(row / 3) % 2) * 3) % 6 === 0;
        const glow = (3 + 4.5 * fire) * Math.exp(-Math.max(Math.hypot(x - cx, (y - cy) * 1.1) - mouth.wide / 2, 0) / (3.4 + 2.5 * fire));
        const ink = row === 0 ? 8 : x >= wide - 1 - inset ? 10 : x === inset ? 2 : joint ? 1 + glow * 0.5 : 3.4 + glow;
        all.dot(x, y, mix(ink, x, y, 0.5));
      }
    }
    // The arch of the mouth.
    for (let y = roof; y < all.height; y++) {
      for (let x = 0; x < wide; x++) {
        const far = this.arch(x, all.height - 1 - y);
        if (far < 0) all.dot(x, y, 1);
        else if (far < 1.2) all.dot(x, y, fire > 0.7 ? 12 : fire ? 11 : 9);
      }
    }
    return all;
  }

  /** How far a place is outside of the mouth, or less than 0 inside. */
  private arch(x: number, up: number): number {
    const { left, wide, high } = this.mouth;
    const half = wide / 2;
    const across = Math.abs(x - left - (wide - 1) / 2);
    const round = up - (high - half);
    return round > 0 ? Math.hypot(across, round) - half : across - half;
  }

  paint(field: Field, ground: number, down: number, seconds: number, since: number) {
    const { x, wide, mouth, looks } = this;
    // Every drop lets it flare up.
    const flare = since < 0.08 ? 0 : Math.exp(-(since - 0.08) * 3.2);
    const lit = looks[flare > 0.6 ? 2 : flare > 0.2 ? 1 : 0];
    const top = ground - lit.height + down;
    for (let j = 0; j < lit.height && top + j < ground; j++) {
      for (let i = 0; i < wide; i++) {
        const ink = lit.at[j * wide + i];
        if (ink !== CLEAR) field.dot(x + i, top + j, ink);
      }
    }
    const power = 0.44 + 0.82 * flare;
    const half = (mouth.wide - 1) / 2;
    for (let c = 0; c < mouth.wide; c++) {
      const side = (c - half) / (half + 0.7);
      const high = mouth.high * power * (1 - side * side * 0.8) * (0.86 + 0.22 * Math.sin(seconds * 11 + c * 1.35) + 0.17 * Math.sin(seconds * 17.3 - c * 0.85));
      const edge = (half + 1 - Math.abs(c - half)) * 1.5;
      for (let up = 0; up < high; up++) {
        const y = ground - 1 - up + down;
        if (y >= ground) continue;
        field.dot(x + mouth.left + c, y, Math.min(7 + Math.floor(Math.min(high - up, edge) * 0.95), 13));
      }
      // The bars that it burns on.
      if (c % 3 === 1 && ground - 1 + down < ground) field.dot(x + mouth.left + c, ground - 1, 2);
    }
    if (down) return;
    // Light on the floor before it, and sparks out of the chimney.
    for (let j = 0; j < 7; j++) {
      const reach = half + 2 + j * 1.6;
      for (let k = -Math.floor(reach); k <= reach; k++) {
        const px = x + mouth.left + half + k;
        if (px < 0 || px >= field.width || ground + j >= field.height) continue;
        const at = (ground + j) * field.width + px;
        const ink = mix(11 * power * (1 - Math.abs(k) / (reach + 1)) * (1 - j / 8), px, ground + j);
        if (ink > field.at[at]) field.at[at] = Math.min(ink, 12);
      }
    }
    for (let k = 0; k < 6; k++) {
      const age = since - 0.12 - k * 0.07;
      if (age < 0 || age > 0.8) continue;
      const px = x + wide - (wide > 20 ? 5 : 3) + (noise(k * 7 + 3) - 0.5) * (3 + age * 14) + 3 * age;
      field.dot(Math.round(px), Math.round(ground - lit.height - 1 - age * (14 + 12 * noise(k * 5))), age < 0.3 ? 12 : age < 0.55 ? 10 : 8);
    }
  }
}
