// The cellars of the castle, as the page of a transaction shows them: every program that it calls is a chamber, what one
// calls itself lies below it, and a drop runs through all of them in the order in which they ran. It stays long where the
// work was, and fills the chamber with it. Where a call failed the drop ends.

import { type Call, type Chamber, chambers } from "./calls";
import type { Place, Show } from "./panorama";
import { CLEAR, Field, mix, noise, wavy } from "./pixels";
import { bones, relic, skull } from "./relics";
import { bats, castle, moon, tree } from "./scenery";

/** What the page says over a chamber. Where that lies is given in parts of the free room of the page, so 0 to 1 is inside of it.
 *  `call` is the one it has its name of, `at` when the drop comes there, in seconds from now, and less than nothing if never. */
export type Sign = { call: number; left: number; top: number; wide: number; high: number; name: string; units: number | null; failed: boolean; at: number };

type Room = { chamber: Chamber; call: Call; x: number; y: number; w: number; h: number; from: number; to: number; level: number; dead: boolean; thing: Field; lamps: number[] };

/** How high a floor is, with the stone above it. */
const FLOOR = { least: 21, most: 40 };
const SLAB = 2;
/** The candles stand so much under the ceiling. */
const LAMP = 9;
/** Blood this deep carries what stands in it. */
const FLOATS = 6;

export class Catacombs implements Show {
  glow = 4.4;
  stale = false;
  drops = 0;
  signs?: (signs: Sign[]) => void;
  private calls: readonly Call[] = [];
  private ok = true;
  private begun = -1;
  private rooms: Room[] = [];
  private told: Room[] | null = null;
  /** The chambers with their candles on, and the same full of blood. */
  private lit = new Field(0, 0);
  private wet = new Field(0, 0);
  /** Every pixel of the way that the drop runs, and when it is there. */
  private way = { x: new Int16Array(0), y: new Int16Array(0), at: new Float32Array(0) };
  private here = 0;
  private panes: [x: number, y: number, high: number][] = [];
  private still = new Field(0, 0);
  private keep = { left: 0, top: 0, right: 0, ground: 0 };
  private moon = { x: 0, y: 0, r: 0 };
  private place?: Place;

  /** Another transaction: the cellars are dug again for it. */
  dig(calls: readonly Call[], ok: boolean) {
    this.calls = calls;
    this.ok = ok;
    this.begun = -1;
    this.stale = true;
    this.drops = 3;
  }

  sky(x: number, y: number): boolean {
    const { left, top, right, ground } = this.keep;
    return y < ground - 3 && this.still.at[y * this.still.width + x] < 4 && !(x > left && x < right && y > top);
  }

  build(still: Field, place: Place) {
    const { width, height } = still;
    const { words, room, phone } = place;
    this.still = still;
    this.place = place;
    const ground = phone ? room.top + 48 : Math.max(words.bottom + 8, Math.round(height * 0.39));

    const size = phone ? 0.86 : Math.min(1.25, (ground - 14) / 50);
    const middle = Math.round(phone ? width * 0.66 : room.left + (room.right - room.left) * 0.6);
    this.keep = { left: middle - 26 * size, top: ground - 52 * size, right: middle + 26 * size, ground };
    this.moon = { x: middle + Math.round(24 * size), y: ground - Math.round(33 * size), r: Math.round(17 * size) };
    moon(still, this.moon.x, this.moon.y, this.moon.r);
    tree(still, Math.min(middle + Math.round(45 * size), width - 12), ground, Math.round(50 * size), 6, 31);
    this.panes = castle(still, middle - Math.round(25 * size), ground, size);

    this.rooms = [];
    this.told = null;
    this.way = { x: new Int16Array(0), y: new Int16Array(0), at: new Float32Array(0) };
    this.here = 0;
    this.earth(still, ground, middle, phone);
    const tree_ = this.calls.length ? this.dug(still, ground, phone) : [];
    this.buried(still, ground);
    if (!tree_.length) return;
    this.lit = new Field(width, height);
    this.wet = new Field(width, height);
    const most = Math.max(...this.rooms.map(({ chamber }) => chamber.own), 1);
    for (const one of this.rooms) {
      this.masonry(still, one, false);
      this.masonry(this.lit, one, true);
      const known = one.chamber.calls.some((i) => this.calls[i].units !== null);
      one.level = known ? Math.round((one.h - SLAB - 5) * (0.08 + 0.5 * Math.sqrt(one.chamber.own / most))) : 2;
      this.fill(one);
    }
    this.route(still, tree_, most, phone);
  }

  /** The ground with its grass and graves. */
  private earth(still: Field, ground: number, middle: number, phone: boolean) {
    const { width, height } = still;
    for (let y = ground; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const stone = noise((y >> 2) * 311 + ((x + (y >> 2) * 5) >> 3) * 17);
        still.dot(x, y, y === ground ? 6 : y === ground + 1 ? 4 : mix(0.8 + (stone > 0.88 ? 0.8 : 0), x, y));
      }
    }
    for (let x = 0; x < width; x += 2) if (noise(x * 7 + 3) > 0.45) still.line(x, ground - 1, x + (noise(x) > 0.5 ? 1 : -1), ground - 1 - Math.floor(noise(x * 3) * 3), noise(x * 5) > 0.7 ? 5 : 2);
    const graves = phone ? [0.09, 0.24, 0.4] : [0.06, 0.145, 0.24, 0.33, 0.42, 0.965];
    graves.forEach((part, i) => {
      const x = Math.round(part * width);
      if (Math.abs(x - middle) < 34) return;
      if (i % 2) {
        still.rect(x, ground - 8, 2, 8, 2);
        still.rect(x - 2, ground - 6, 6, 2, 2);
        still.rect(x, ground - 8, 1, 8, 5);
        still.rect(x - 2, ground - 6, 2, 1, 5);
      } else {
        still.rect(x - 3, ground - 5, 7, 5, 2);
        still.rect(x - 2, ground - 7, 5, 2, 2);
        still.rect(x - 2, ground - 7, 5, 1, 5);
        still.rect(x - 3, ground - 5, 1, 5, 5);
      }
    });
  }

  /** What was in the ground before the cellars were. */
  private buried(still: Field, ground: number) {
    const { width, height } = still;
    const free = height - ground - 14;
    for (let i = 0; i < Math.round((width * free) / 900); i++) {
      const thing = bones(i);
      const [x, y] = [Math.floor(noise(i * 11 + 5) * (width - 14)), ground + 6 + Math.floor(noise(i * 11 + 6) * free)];
      if (!this.rooms.some((one) => x + thing.width > one.x - 3 && x < one.x + one.w + 4 && y + thing.height > one.y - 3 && y < one.y + one.h + 4)) still.lay(thing, x, y);
    }
  }

  /** Where each chamber lies: as wide as its work and what lies below it. */
  private dug(still: Field, ground: number, phone: boolean): Chamber[] {
    const { width, height } = still;
    const free = height - 5 - ground;
    const levels = Math.min(Math.max(...this.calls.map(({ deep }) => deep)) + 1, Math.max(Math.floor(free / FLOOR.least), 1));
    const high = Math.min(Math.floor(free / levels), FLOOR.most);
    const [left, right] = phone ? [6, width - 4] : [11, width - 6];
    const top = chambers(this.calls, Math.floor((right - left) / (phone ? 13 : 16)), levels);

    const ends = (list: Chamber[]): Chamber[] => list.flatMap((one) => (one.inner.length ? ends(one.inner) : [one]));
    const last = ends(top);
    const most = Math.max(...last.map(({ own }) => own), 1);
    const weight = (one: Chamber) => 0.75 + 1.5 * Math.sqrt(one.own / most);
    const all = last.reduce((sum, one) => sum + weight(one), 0);
    const full = Math.min(right - left, 40 + last.length * (phone ? 34 : 60));
    const start = left + Math.floor((right - left - full) / 2);
    // Widths that add up, whatever they are rounded to.
    let done = 0;
    const edges = new Map(last.map((one) => {
      const from = start + Math.round((done / all) * full);
      done += weight(one);
      return [one, [from, start + Math.round((done / all) * full)]] as const;
    }));
    const lay = (list: Chamber[], y: number): Room[] =>
      list.flatMap((chamber) => {
        const inside = lay(chamber.inner, y + high);
        const [x, to] = edges.get(chamber) ?? [inside[0].x, Math.max(...inside.map((one) => one.x + one.w))];
        const call = this.calls[chamber.of];
        const w = to - x;
        const bays = w < 34 ? 1 : 2 * Math.max(Math.round(w / 56), 1);
        const lamps = Array.from({ length: bays }, (_, i) => x + 1 + ((w - 1) / bays) * (i + 0.5));
        return [{ chamber, call, x, y, w, h: high, from: Number.POSITIVE_INFINITY, to: Number.POSITIVE_INFINITY, level: 0, dead: chamber.failed && !chamber.inner.some(({ failed }) => failed), thing: relic(call.name, call.did), lamps }, ...inside];
      });
    this.rooms = lay(top, ground + 1);
    return top;
  }

  /** The stones of one chamber: its vaults, its walls, and by its own light the bricks. */
  private masonry(on: Field, { x, y, w, h, dead, lamps }: Room, lit: boolean) {
    const [x0, x1, y0, y1] = [x + 1, x + w - 1, y + SLAB, y + h - 1];
    const bay = (w - 1) / lamps.length;
    for (let j = y0; j <= y1; j++) {
      const row = (j - y0) >> 2;
      for (let i = x0; i <= x1; i++) {
        const seam = (j - y0) % 4 === 3 || (i + (row & 1) * 4) % 8 === 0;
        const stone = noise(row * 57 + ((i + (row & 1) * 4) >> 3) * 131 + y * 7);
        if (!lit) {
          on.dot(i, j, mix(1.15 + stone * 0.5 - (seam ? 0.7 : 0), i, j));
          continue;
        }
        const far = Math.min(...lamps.map((lamp) => Math.hypot(i - lamp, (j - y0 - LAMP) * 1.15)));
        on.dot(i, j, mix((dead ? 1.5 : 2.1) + stone * 0.7 + (dead ? 1.4 : 3.3) * Math.exp(-far / 10) - (seam ? 1.1 : 0), i, j));
      }
    }
    // The vaults: stone that comes down between the bays, with light on its edge.
    for (let i = x0; i <= x1; i++) {
      const part = Math.abs((((i - x0 + 0.5) % bay) / bay) * 2 - 1);
      const down = Math.min(Math.round((1 - Math.sqrt(Math.max(1 - part ** 2.6, 0))) * Math.min(h * 0.42, 13)), h - 8);
      for (let j = 0; j < down; j++) on.dot(i, y0 + j, j === down - 1 ? (lit ? 6 : 3) : lit ? 3 : 1);
      if (down === 0) on.dot(i, y0, lit ? 5 : 2);
    }
    on.rect(x, y, w + 1, 1, lit ? 7 : 4);
    on.rect(x, y + 1, w + 1, 1, lit ? 4 : 2);
    on.rect(x, y, 1, h, lit ? 5 : 3);
    on.rect(x + w, y, 1, h, lit ? 5 : 3);
    on.rect(x, y + h, w + 1, 1, lit ? 6 : 3);
  }

  /** The same chamber as deep in blood as its own work was, dark at the bottom. A dead one is full of black. */
  private fill({ x, y, w, h, level, dead }: Room) {
    for (let j = y; j <= y + h; j++) {
      const [from, foot] = [j * this.lit.width + x, y + h - 1];
      if (j < this.lit.height) this.wet.at.set(this.lit.at.subarray(from, from + w + 1), from);
      if (j > foot || foot - j > level) continue;
      for (let i = x + 1; i < x + w; i++) this.wet.dot(i, j, mix((dead ? 1.2 : 4.7) + ((dead ? 1 : 3) * (foot - j)) / Math.max(level, 7), i, j));
    }
  }

  /** The way of the drop: down the pipe at the edge, along the floors, into what lies below and up again. */
  private route(still: Field, top: Chamber[], most: number, phone: boolean) {
    const points: { x: number; y: number; slow: number }[] = [];
    const go = (x: number, y: number, slow = 0) => points.push({ x, y, slow });
    const room = new Map(this.rooms.map((one) => [one.chamber, one]));
    const spans: { one: Room; from: number; to: number }[] = [];
    let ended = false;
    const walk = (list: Chamber[]) => {
      for (const chamber of list) {
        if (ended) return;
        const one = room.get(chamber)!;
        const [floor, from] = [one.y + one.h - 2, points.length];
        const slow = 0.5 + 5 * Math.sqrt(chamber.own / most);
        go(one.x + 1, floor);
        if (chamber.inner.length) {
          go(one.x + 4, floor);
          go(one.x + 4, floor + one.h);
          walk(chamber.inner);
          if (!ended) {
            go(one.x + one.w - 4, floor + one.h);
            go(one.x + one.w - 4, floor);
          }
        }
        if (!ended) {
          go(one.dead ? one.x + (one.w >> 1) : one.x + one.w, floor, slow);
          ended = one.dead;
        }
        spans.push({ one, from, to: points.length - 1 });
      }
    };
    const pipe = phone ? 2 : 4;
    const first = room.get(top[0])!;
    go(pipe, 0);
    go(pipe, first.y + first.h - 2);
    walk(top);
    const last = room.get(top[top.length - 1])!;
    // Out of the last chamber it runs into the ground.
    if (!ended) go(last.x + last.w + 2, last.y + last.h - 2);

    // Every pixel of it with its share of the time.
    const [xs, ys, costs, marks]: number[][] = [[], [], [], []];
    points.forEach(({ x, y, slow }, k) => {
      const [px, py] = k ? [points[k - 1].x, points[k - 1].y] : [x, y];
      const long = Math.max(Math.abs(x - px), Math.abs(y - py));
      for (let s = k ? 1 : 0; s <= long; s++) {
        xs.push(Math.round(px + ((x - px) * s) / Math.max(long, 1)));
        ys.push(Math.round(py + ((y - py) * s) / Math.max(long, 1)));
        costs.push(k < 2 ? 0.006 : 0.012 + slow / Math.max(long, 1));
      }
      marks.push(xs.length - 1);
    });
    const total = costs.reduce((sum, cost) => sum + cost, 0);
    const lasts = Math.min(3.5 + this.rooms.length * 0.2, 8);
    const at = new Float32Array(xs.length);
    let time = 0;
    for (let k = 0; k < at.length; k++) at[k] = time += (costs[k] / total) * lasts;
    this.way = { x: Int16Array.from(xs), y: Int16Array.from(ys), at };
    for (const { one, from, to } of spans) [one.from, one.to] = [at[marks[from]], at[marks[to]]];

    // The pipe while it is dry.
    for (const on of [still, this.lit, this.wet]) {
      const dark = on === still;
      for (let k = 0; k < xs.length; k++) {
        if (!dark && on.at[ys[k] * on.width + xs[k]] === CLEAR) continue;
        if (k > 0 && xs[k] === xs[k - 1] && ys[k] !== ys[k - 1]) {
          on.rect(xs[k] - 1, ys[k], 4, 1, 0);
          on.dot(xs[k] - 1, ys[k], dark ? 4 : 6);
          on.dot(xs[k] + 2, ys[k], dark ? 2 : 4);
        } else on.rect(xs[k], ys[k], 1, 2, 0);
      }
    }
  }

  paint(field: Field, seconds: number) {
    bats(field, seconds, this.moon.x, this.moon.y - 8, this.moon.r * 2);
    if (!this.rooms.length) return;
    if (this.begun < 0) this.begun = seconds;
    const time = seconds - this.begun;
    if (this.told !== this.rooms) this.tell(time);
    const { x, y, at } = this.way;
    const long = at.length;
    while (this.here < long - 1 && at[this.here + 1] <= time) this.here++;
    const over = time >= at[long - 1];

    this.rooms.forEach((one, i) => time >= one.from && this.chamber(field, one, time, seconds, i));
    // The blood that the drop leaves behind it.
    for (let k = 0; k <= this.here; k++) {
      const near = over ? long : this.here - k;
      const ink = near < 5 ? 12 : near < 14 ? 9 : 7;
      const upright = k > 0 && x[k] === x[k - 1];
      field.dot(x[k], y[k], ink);
      field.dot(x[k] + (upright ? 1 : 0), y[k] + (upright ? 0 : 1), ink - 1);
    }
    if (!over) this.drop(field, x[this.here], y[this.here]);
    // When it came through, somebody in the castle lights the rooms.
    const glad = over && this.ok;
    this.panes.forEach(([px, py, tall], i) => {
      if (glad ? time > at[long - 1] + i * 0.08 : noise(Math.floor(seconds / 3 + i * 1.7) * 31 + i) > 0.6) field.rect(px, py, 1, tall, glad ? 12 : 8);
    });
  }

  /** Tells the page where the names of the chambers belong. */
  private tell(time: number) {
    this.told = this.rooms;
    const { left, top, right, bottom } = this.place!.room;
    const [wide, high] = [right - left, bottom - top];
    this.signs?.(
      this.rooms.map((one) => ({
        call: one.chamber.of,
        left: (one.x + 1 - left) / wide,
        top: (one.y + SLAB - top) / high,
        wide: (one.w - 1) / wide,
        high: (one.h - SLAB) / high,
        name: one.call.name,
        units: one.chamber.calls.length > 1 || one.call.units === null ? null : one.call.units,
        failed: one.dead,
        at: Number.isFinite(one.from) ? Math.max(one.from - time, 0) : -1,
      })),
    );
  }

  /** A chamber that the drop has reached: its candles burn, and the blood in it rises with the work. */
  private chamber(field: Field, one: Room, time: number, seconds: number, i: number) {
    const { x, y, w, h, from, to, level, dead, thing, lamps } = one;
    const part = Math.min((time - from) / Math.max(to - from, 0.01), 1);
    const gone = dead && part >= 1;
    const foot = y + h - 1;
    const deep = Math.round(level * part);
    for (let j = y; j <= Math.min(y + h, field.height - 1); j++) {
      const start = j * field.width + x;
      field.at.set((j < foot - deep ? this.lit : this.wet).at.subarray(start, start + w + 1), start);
    }
    for (let k = x + 1; k < x + w; k++) {
      const wave = wavy(k / 7 + seconds * 0.8, i * 13) > 0.5 ? 1 : 0;
      field.dot(k, foot - deep - wave, gone ? 3 : 10);
      if (wave) field.dot(k, foot - deep, gone ? 2 : 8);
    }
    if (!gone) for (const lamp of lamps) this.flame(field, Math.round(lamp), y + SLAB + LAMP, seconds);
    const what = gone ? skull() : thing;
    const swims = deep >= FLOATS ? deep - 3 + (wavy(seconds * 0.7, i * 17) > 0.5 ? 1 : 0) : 0;
    field.lay(what, x + ((w - what.width + 1) >> 1), foot - what.height - swims);
  }

  private flame(field: Field, x: number, y: number, seconds: number) {
    const tall = 2 + Math.round(1.4 * wavy(seconds * 7, x * 3 + y));
    field.dot(x, y + 2, 6);
    field.dot(x, y + 1, 11);
    for (let k = 0; k < tall; k++) field.dot(x + (k > 1 && noise(Math.floor(seconds * 9) + x) > 0.5 ? 1 : 0), y - k, k === 0 ? 13 : k === 1 ? 12 : 10);
  }

  private drop(field: Field, x: number, y: number) {
    field.rect(x - 1, y - 1, 4, 3, 10);
    field.rect(x, y - 3, 2, 2, 11);
    field.dot(x, y - 4, 11);
    field.dot(x - 1, y, 13);
    field.dot(x, y - 1, 13);
  }
}
