// The race of /race: two ships on the sea of blood, on their way to the moon. How far they came is how many transactions
// both nodes told of, and the water between them is by how much one of them was earlier. Every glint that runs from the
// moon to a ship is a transaction that this one heard of first.

import { bank } from "./clouds";
import type { Place, Show } from "./panorama";
import { CLEAR, Field, mix, noise, wavy } from "./pixels";
import { moon } from "./scenery";

export type Side = "ours" | "theirs";

/** A ship of size 1: how wide and high it is, and where the water touches it. */
const HULL = { wide: 76, high: 62, water: 52 };
/** What a lead of a second is of the whole way, and the most that is shown of one. */
const SECOND = 1.05;
const MOST = 0.62;
/** Glints under way at the same time. */
const GLINTS = 40;
/** How far the wind can fill the sails, slack to full. */
const BELLIES = [0.35, 1, 1.6];

/** Inks of the two: canvas from its shade to its light, hull, the line along it, its windows, and the mark on the main sail. */
const COLORS = {
  ours: { cloth: [6, 7, 8, 9], rim: 11, hull: 1, line: 9, panes: 12, mark: 13, rope: 3 },
  theirs: { cloth: [0, 1, 2, 3], rim: 7, hull: 0, line: 5, panes: 10, mark: CLEAR, rope: 1 },
};

/** A ship on its way to the right. `belly` is how full its sails are, `flag` one of the two pictures of its pennants. */
export function galleon(side: Side, size: number, belly: number, flag: number): Field {
  const { cloth, rim, hull, line, panes, mark, rope } = COLORS[side];
  const at = (n: number) => Math.round(n * size);
  const ship = new Field(at(HULL.wide), at(HULL.high));
  const poly = (corners: [number, number][], ink: number) => ship.poly(corners.map(([x, y]) => [x * size, y * size]), ink);
  const stroke = (x0: number, y0: number, x1: number, y1: number, ink: number) => ship.line(at(x0), at(y0), at(x1), at(y1), ink);
  const torn = side === "theirs";

  // Ropes, masts and the spar before the bow.
  for (const [x0, y0, x1, y1] of [[30, 4, 4, 36], [30, 4, 47, 8], [47, 8, 73, 30], [47, 8, 60, 36], [14, 16, 3, 36]]) stroke(x0, y0, x1, y1, rope);
  for (const d of [0, 1]) stroke(58, 38 + d, 74, 30 + d, 0);
  for (const [x, top] of [[14, 14], [30, 1], [47, 5]]) ship.rect(at(x), at(top), Math.max(at(2), 1), at(42) - at(top), 0);

  const sail = (mast: number, top: number, foot: number, narrow: number, wide: number, bulge: number) => {
    const [y0, y1] = [at(top), at(foot)];
    ship.rect(at(mast - narrow), y0 - 1, at(narrow * 2 + 3), 1, 0);
    for (let y = y0; y <= y1; y++) {
      const t = (y - y0) / (y1 - y0);
      const half = narrow + (wide - narrow) * t;
      const out = bulge * belly * Math.sin(Math.PI * Math.min(t * 0.92 + 0.08, 1));
      const [left, right] = [Math.round((mast + 1 - half + out * 0.55) * size), Math.round((mast + 1 + half + out) * size)];
      for (let x = left; x <= right; x++) {
        const u = (x - left) / Math.max(right - left, 1);
        if (torn && (noise((x >> 1) * 31 + (y >> 1) * 57 + mast) > 0.955 || y > y1 - noise((x >> 1) * 13 + mast) ** 2 * 7 * size)) continue;
        if (y === y1 && !torn && u > 0.12 && u < 0.88 && Math.abs(u - 0.5) < 0.3) continue;
        const fold = (y - y0) % Math.max(at(6), 4) === Math.max(at(5), 3);
        ship.dot(x, y, x === right ? rim : u < 0.16 || t > 0.9 ? cloth[0] : u < 0.36 || fold ? cloth[1] : u > 0.78 ? cloth[3] : cloth[2]);
      }
    }
  };
  // Three triangles before the first mast, then the square sails from stern to bow.
  for (const [i, corners] of ([[[49, 10], [72, 30], [54, 35]], [[49, 18], [62, 34], [52, 37]]] as [number, number][][]).entries()) {
    poly(corners.map(([x, y], k): [number, number] => [x + (k === 1 ? 0 : belly * 0.6), y]), cloth[i ? 1 : 2]);
    stroke(corners[0][0], corners[0][1], corners[1][0], corners[1][1], rim);
  }
  sail(14, 17, 24, 4, 5, 2);
  sail(14, 27, 36, 5, 7, 2.6);
  sail(47, 9, 17, 4.5, 6, 2.6);
  sail(47, 20, 36, 6, 8, 3.6);
  sail(30, 5, 15, 5, 7, 2.8);
  sail(30, 18, 37, 7.5, 10, 4);
  if (mark !== CLEAR) {
    // The drop of blood that this node is called after.
    const [x, y] = [at(31.6 + belly * 3), at(27)];
    for (const [row, wide] of [0, 0, 1, 1, 2, 2, 2, 1].entries()) if (size > 0.7 || row % 2 === 0) ship.rect(x - wide, y - 4 + row, wide * 2 + 1, 1, mark);
  }
  for (const [x, y, long] of [[32, 1, 10], [49, 5, 7], [16, 14, 7]]) {
    for (let k = 0; k < at(long); k++) ship.rect(at(x) + k, at(y) + ((k + flag * 2) % 4 > 1 ? 1 : 0), 1, k < at(long) * 0.6 ? 2 : 1, torn ? 3 : 9);
  }

  // The hull: high at the stern, low in the middle, and up again to the bow.
  poly([[3, 34], [17, 35], [19, 40], [46, 42], [55, 39], [64, 36], [60, 45], [54, 57], [12, 57], [6, 47]], hull);
  stroke(3, 34, 17, 35, line);
  stroke(19, 40, 46, 42, line);
  stroke(46, 42, 63, 36, line);
  stroke(7, 46, 57, 47, torn ? 2 : 5);
  stroke(3, 35, 7, 47, line - 2);
  for (const x of [20, 26, 32, 38, 44, 50]) ship.rect(at(x), at(43.5), Math.max(at(2), 1), Math.max(at(2), 1), panes);
  for (const x of [6, 10, 14]) ship.rect(at(x), at(38), Math.max(at(2), 1), Math.max(at(3), 2), panes);
  ship.rect(at(4), at(28), 1, at(7), 0);
  return ship;
}

/** One of the two before the moon, small, for where the page speaks of it. */
export function medal(side: Side, flag: number): Field {
  const r = 30;
  const [medal, night] = [new Field(74, r * 2 + 3), new Field(74, r * 2 + 3, 0)];
  moon(night, 37, r + 1, r);
  for (let y = 0; y < night.height; y++) for (let x = 0; x < night.width; x++) if (Math.hypot(x - 37, y - r - 1) <= r + 0.3) medal.dot(x, y, night.at[y * night.width + x]);
  medal.lay(galleon(side, 0.8, 1, flag), 7, 12);
  return medal;
}

type Glint = { side: Side; x: number; from: number; high: number; on: boolean };
type Vessel = { side: Side; size: number; lane: number; x: number; from: number; to: number; wind: number; lamp: number; phase: number; shapes: Field[][] };

export class Regatta implements Show {
  readonly glow = 3.4;
  drops = 0;
  private horizon = 0;
  private moon = { x: 0, y: 0, r: 0 };
  private fleet: Vessel[] = [];
  private way = 0;
  private lead = 0;
  private over = false;
  private pace = 0;
  private drift = 0;
  private sailed = 0;
  private readonly glints: Glint[] = Array.from({ length: GLINTS }, () => ({ side: "ours", x: 0, from: 0, high: 0, on: false }));
  private next = 0;

  /** Both lie at the start again. */
  start() {
    [this.way, this.lead, this.over] = [0, 0, false];
    for (const glint of this.glints) glint.on = false;
    for (const ship of this.fleet) ship.x = ship.from - ship.size * HULL.wide * 1.4;
  }

  /** `way` is how much of the race is behind them, `lead` by how many milliseconds ours was earlier so far. */
  stand(way: number, lead: number) {
    this.way = Math.min(way, 1);
    this.lead = lead;
  }

  /** This one heard of a transaction first. */
  tell(side: Side) {
    const glint = this.glints[this.next++ % GLINTS];
    const { x, r } = this.moon;
    glint.side = side;
    glint.from = glint.x = x + (noise(this.next * 7) - 0.5) * r * 1.3;
    glint.high = 0.7 * noise(this.next * 11);
    glint.on = true;
  }

  /** Both are at once where they belong, for a picture that does not move. */
  land() {
    for (const ship of this.fleet) [ship.x, ship.wind] = [this.goal(ship), 0.9];
  }

  finish() {
    this.over = true;
    this.drops = 16;
  }

  build(still: Field, { room, phone }: Place) {
    const { width, height } = still;
    this.horizon = height - 40;
    const { horizon } = this;
    const r = phone ? 29 : Math.round(Math.min((room.right - room.left) * 0.2, 31));
    this.moon = { x: Math.round(phone ? room.right - r * 1.1 : room.right - r * 1.25), y: horizon - r + Math.round(r * 0.12), r };
    // The night is lighter over the water, so that black sails stand out from it.
    for (let y = 0; y < horizon; y++) for (let x = 0; x < width; x++) still.dot(x, y, mix(Math.max(still.at[y * width + x], 6.8 * Math.exp((y - horizon) / 31)), x, y));
    bank(still, -10, this.moon.x, horizon, phone ? 13 : 17, 23, [7, 6, 5, 4]);
    moon(still, this.moon.x, this.moon.y, r);
    bank(still, this.moon.x + r * 0.75, width + 12, horizon, phone ? 14 : 19, 41, [8, 7, 6, 5]);
    for (let y = horizon; y < height; y++) {
      const t = (y - horizon) / (height - horizon);
      for (let x = 0; x < width; x++) still.dot(x, y, y === horizon ? (Math.abs(x - this.moon.x) < r * 1.2 ? 12 : 9) : mix(7.4 - 5 * t ** 0.7, x, y));
    }

    const wide = phone ? 0.86 : 1;
    const before = this.fleet;
    this.fleet = (["theirs", "ours"] as const).map((side, i) => {
      const size = (side === "ours" ? 1 : 0.84) * wide;
      const lane = horizon + (side === "ours" ? (phone ? 26 : 28) : 10);
      // The line they start from runs towards the moon, so what is farther away stands more to the right.
      const [from, to] = [(phone ? -4 : 6) + (i ? 0 : phone ? 27 : 52), Math.round(this.moon.x + r * (phone ? 0.9 : 1.05) - HULL.wide * size + (i ? 0 : -5))];
      return { side, size, lane, from, to, x: before[i] ? from + (to - from) * this.way : from, wind: 0, lamp: 0, phase: i * 2.1, shapes: BELLIES.map((belly) => [0, 1].map((flag) => galleon(side, size, belly, flag))) };
    });
  }

  paint(field: Field, seconds: number, step: number) {
    const { fleet } = this;
    const [theirs, ours] = fleet;
    // On a slow machine there are fewer pictures, but the ships are as fast as the race.
    const passed = Math.min(Math.max(seconds - this.sailed, 0), 1.5);
    this.sailed = seconds;
    let fastest = 0;
    for (const ship of fleet) {
      const go = (this.goal(ship) - ship.x) * (1 - Math.exp(-passed * 1.7));
      ship.x += go;
      const pace = passed ? Math.min(go / passed / 16, 1.6) : 0;
      ship.wind += (pace - ship.wind) * Math.min(step * 3, 1);
      ship.lamp = Math.max(ship.lamp - step * 3, 0);
      fastest = Math.max(fastest, ship.wind);
    }
    this.pace += (fastest - this.pace) * Math.min(step * 2, 1);
    this.drift += step * (3 + this.pace * 26);

    this.water(field, seconds);
    this.vessel(field, theirs, seconds);
    this.run(field, step);
    this.vessel(field, ours, seconds);
    this.swell(field, seconds);
  }

  /** Where a ship belongs: the earlier one is as far as the race is, the other one behind it by the lead. */
  private goal({ side, from, to }: Vessel): number {
    const back = Math.min(Math.max((side === "ours" ? -this.lead : this.lead) / 1000, 0) * SECOND, MOST);
    return from + (to - from) * Math.max(this.way - back, 0);
  }

  /** Light on the water: thin lines everywhere, and the way of the moon. */
  private water(field: Field, seconds: number) {
    const { horizon, moon: { x: middle, r } } = this;
    const deep = field.height - horizon;
    const many = Math.round(field.width * 0.34);
    for (let i = 0; i < many; i++) {
      const down = noise(i * 5 + 300) ** 0.85;
      const y = horizon + 2 + Math.floor(down * (deep - 3));
      if (Math.sin(seconds * 0.8 + noise(i * 5 + 303) * 40) < -0.6) continue;
      const long = 3 + Math.floor((2 + noise(i * 5 + 301) * 9) * (0.5 + down));
      const span = field.width + 24;
      const x = ((((noise(i * 5 + 302) * span - this.drift * (0.25 + down * 0.8)) % span) + span) % span) - 12;
      field.rect(Math.round(x), y, long, 1, noise(i * 5 + 304) > 0.5 ? Math.round(9 - 3.4 * down) : Math.round(5 - 3 * down));
    }
    const beat = Math.floor(seconds * 2.4);
    for (let y = horizon + 1; y < field.height; y += 2) {
      const down = (y - horizon) / deep;
      const half = r * (0.92 - 0.2 * down);
      for (let k = 0; k < 4; k++) {
        const long = 3 + Math.floor(noise(y * 37 + k * 5) * r * 0.5);
        const from = Math.round(middle - half + noise(y * 91 + k * 17 + ((beat + y) >> 1) * 7) * (2 * half - long));
        field.rect(from, y, long, 1, k === 3 ? 8 : down < 0.35 ? 13 : down < 0.65 ? 12 : 11);
      }
    }
  }

  /** A ship with the foam it makes. It pitches with the sea: every column of it stands a little higher than the one before. */
  private vessel(field: Field, ship: Vessel, seconds: number) {
    const { size, lane, wind, phase } = ship;
    const x = Math.round(ship.x);
    const lift = Math.round(Math.sin(seconds * 1.2 + phase) * 1.1);
    const pitch = Math.sin(seconds * 1.45 + phase) * 0.035 - Math.min(wind, 1) * 0.03;
    const shape = ship.shapes[wind > 0.75 ? 2 : wind > 0.12 ? 1 : 0][Math.floor(seconds * 3 + phase) % 2];
    const [wide, beat] = [shape.width, Math.floor(seconds * (2.4 + wind * 3))];

    // Its dark image in the water.
    for (let row = 0; row < 11 * size; row++) {
      const inset = 6 * size + noise(row * 7 + ((beat + row) >> 1) * 3 + phase) * 7 + row;
      for (let k = Math.round(inset); k < wide - 12 * size - inset; k++) if (row % 2 === 0 && noise((k >> 2) * 13 + row * 7 + beat) > 0.22) field.dot(x + k, lane + 1 + row, 2);
    }
    const top = lane - Math.round(HULL.water * size) + lift;
    for (let i = 0; i < wide; i++) {
      const down = Math.round((i - wide / 2) * pitch);
      for (let j = 0; j < shape.height; j++) {
        const ink = shape.at[j * wide + i];
        if (ink !== CLEAR && top + j + down <= lane + 1) field.dot(x + i, top + j + down, ink);
      }
    }
    // The lantern at its stern, brighter for a moment whenever it hears of something.
    const lamp = { x: x + Math.round(4 * size), y: top + Math.round(25 * size) + Math.round((-wide / 2) * pitch) };
    field.rect(lamp.x - 1, lamp.y, 3, 3, ship.side === "ours" ? (ship.lamp > 0.3 ? 13 : 12) : ship.lamp > 0.3 ? 11 : 8);
    if (ship.lamp > 0.3) for (const [dx, dy] of [[-3, 1], [3, 1], [0, -2], [0, 4]]) field.dot(lamp.x + dx, lamp.y + dy, 10);
    // Foam along the hull, at the bow, and behind it for as long as it is fast.
    const tail = Math.round((10 + 46 * Math.min(wind, 1.2)) * size);
    for (let k = -tail; k < wide * 0.8; k++) {
      const far = k < 0 ? 1 + k / tail : 1;
      if (noise(k * 3 + beat * 5 + phase) < 0.4 + 0.5 * far) field.dot(x + k + 5, lane + (noise(k * 9) > 0.72 ? 1 : 0), noise(k * 7 + beat) > 0.45 ? 12 : 10);
    }
    const bow = x + Math.round(58 * size);
    const spray = Math.round(3 + 7 * Math.min(wind, 1.3) + ship.lamp * 3);
    for (let i = 0; i < spray * 2; i++) {
      const t = (noise(i * 19 + 3) + seconds * (1.6 + noise(i * 23))) % 1;
      field.dot(bow + Math.round(t * spray * 1.1 - 1), lane - Math.round(Math.sin(t * Math.PI) * spray * (0.35 + 0.5 * noise(i * 29))), noise(i * 31) > 0.5 ? 13 : 11);
    }
  }

  /** What was heard of, on its way over the water to the one that heard of it first. */
  private run(field: Field, step: number) {
    for (const glint of this.glints) {
      if (!glint.on) continue;
      const ship = this.fleet[glint.side === "ours" ? 1 : 0];
      const bow = ship.x + 56 * ship.size;
      glint.x -= step * (90 + Math.max(glint.x - bow, 0) * 0.9);
      if (glint.x <= bow) {
        glint.on = false;
        ship.lamp = 1;
        continue;
      }
      const t = Math.min((glint.x - bow) / Math.max(glint.from - bow, 1), 1);
      // It skips over the water like a flat stone, lower with every hop.
      const [x, water] = [Math.round(glint.x), ship.lane - (ship.lane - this.horizon - 3) * t * glint.high];
      const hop = (at: number) => Math.round(water - Math.abs(Math.sin(at * Math.PI * 3)) * (3 + 9 * at));
      for (let k = 7; k >= 0; k--) field.rect(x + k, hop(Math.min(t + k * 0.018, 1)), 1, k < 3 ? 2 : 1, k < 2 ? 13 : k < 4 ? 12 : k < 6 ? 10 : 8);
      field.rect(x - 1, Math.round(water) + 1, 5, 1, 11);
    }
  }

  /** Two dark waves close to us. They run faster than all the rest. */
  private swell(field: Field, seconds: number) {
    for (const [i, [low, high, long, fast]] of ([[5, 4, 31, 1.5], [1, 4, 23, 2.4]] as const).entries()) {
      for (let x = 0; x < field.width; x++) {
        const at = (x + this.drift * fast) / long + seconds * 0.06;
        const top = field.height - low - Math.round(high * wavy(at, 61 + i * 9) + 1.4 * wavy(at * 5, 67 + i));
        const steep = wavy(at + 0.06, 61 + i * 9) - wavy(at, 61 + i * 9);
        for (let y = top; y < field.height; y++) field.dot(x, y, y === top ? (steep > 0.02 ? 8 : 5) : y === top + 1 && steep > 0.02 ? 4 : 2 - i);
      }
    }
  }
}
