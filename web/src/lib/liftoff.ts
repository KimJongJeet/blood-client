// The picture of the launchpad: a rocket stands on its pad before the moon, blood is pumped into its tank, the lamps of the
// tower go on from below, it lifts off over a sea of smoke and flies to the moon, where every coin that was launched is a
// dot. While it is on its way the next one rolls in.

import { bank } from "./clouds";
import { Gantry } from "./gantry";
import type { Place, Show } from "./panorama";
import { CLEAR, Field, noise } from "./pixels";
import { type Face, fire, reduced, Rocket, ROCKET } from "./rocket";
import { moon } from "./scenery";
import { type Light, Smoke } from "./smoke";

/** The seconds of a round at which something begins. The next rocket rolls in while the last one still climbs. */
const AT = { arms: 2.9, fill: 3.6, full: 9.4, lamps: 9.7, away: 11.2, fire: 11.8, lift: 13, end: 15.4 };
/** The picture begins with a full tank, and stands still at a lift-off for readers who asked for less motion. */
const FIRST = 9.3;
const STILL = AT.lift + 1.6;
const PULSES = 10;
/** Seconds that a rocket climbs straight up, and seconds of its curve to the moon. */
const CLIMB = 1.95;
const CURVE = 3.5;
const MOST = 40;
const FLAME = 28;
/** The tower is so high, and begins so far to the left of the rocket. */
const TOWER = { high: 93, left: 46 };
/** On a small phone the room under the words is lower than that. Everything stands to the right of the button then, which ends here. */
const BUTTON = 80;

/** A bat near and one further off, each with its wings up and down. */
const BATS = [
  [["#.........#", "##..#.#..##", "###.###.###", ".#########.", "..#.###.#..", ".....#....."], ["....#.#....", "..#######..", ".#########.", "###.###.###", "#.#..#..#.#", "#.........#"]],
  [["#.....#", "##.#.##", ".#####.", ".#.#.#."], ["..#.#..", ".#####.", "##.#.##", "#..#..#"]],
];
/** They fly one behind the other. Beside each other they would give the moon a face. */
const FLOCK: [behind: number, beside: number, size: number][] = [[0, 0, 0], [15, 6, 1], [27, 3, 0], [41, 13, 1], [50, 8, 1], [63, 17, 0]];

const soft = (t: number) => {
  const s = Math.min(Math.max(t, 0), 1);
  return s * s * (3 - 2 * s);
};

export class Liftoff implements Show {
  glow = 5.4;
  /** So many coins were launched: each of them is a dot on the moon. */
  landed = 0;

  private pad = new Rocket(0);
  private air = new Rocket(1);
  private readonly smoke = new Smoke();
  private readonly faces: (Face | null)[] = [];
  private clock = FIRST;
  private hurry = false;
  private calm = false;
  /** Seconds since the rocket in the air lifted off, or -1, and seconds since one came down. */
  private flown = -1;
  private struck = -1;
  private turn = 0;
  /** The dot that belongs to it, and the one of a coin whose rocket has not left yet, or -1. */
  private goal = 0;
  private fresh = -1;
  private count = 0;
  private due = 0;
  private thread = 0;

  private gantry!: Gantry;
  private width = 0;
  private ground = 0;
  private x = 0;
  private words = 0;
  private readonly moon = { x: 0, y: 0, r: 0 };
  private slots: [x: number, y: number][] = [];
  private readonly light: Light = { moon: this.moon, fire: { x: 0, y: 0, power: 0 }, dim: (x) => Math.min(Math.max(0.62 + (x - this.words) / 110, 0.62), 1) };
  /** Where the rocket in the air is: its middle, its size and which way it points. */
  private readonly at = { x: 0, y: 0, size: 1, turn: 0 };
  private readonly shot = new Field(ROCKET.wide, ROCKET.high + FLAME);

  /** The next rocket carries this coin's picture in its window, or with null our own drop. Whatever was given once takes turns
   *  after that. */
  next(face: HTMLImageElement | null) {
    this.faces.push(face && reduced(face));
  }

  /** Starts the rocket at once, with this picture if there is one: a coin was launched while somebody looks. Its dot is the
   *  last of those that have `landed`, and is not seen before the rocket is there. */
  lift(face: HTMLImageElement | null = null) {
    const small = face && reduced(face);
    if (this.clock < AT.fire) {
      this.pad.wear(small);
      this.faces.push(small);
    } else this.faces.unshift(small);
    this.hurry = true;
    this.fresh = Math.min(this.landed, this.slots.length) - 1;
  }

  build(still: Field, { words, room, phone }: Place) {
    const { width, height } = still;
    this.width = width;
    this.words = phone ? -200 : words.right;
    this.ground = Math.min(phone ? room.bottom - 8 : height, height - 17);
    const beside = phone && this.ground - room.top < TOWER.high;
    this.x = Math.round(beside ? Math.max(width * 0.67, BUTTON + TOWER.left) : phone ? width * 0.46 : Math.max(width * 0.655, words.right + 60));
    const { x, ground } = this;
    const r = Math.round(Math.min(Math.max(beside ? (width - x) / 2 - 1 : (ground - (phone ? room.top : 0)) * 0.37, 26), 34));
    this.moon.r = r;
    this.moon.x = x + r - 1;
    this.moon.y = phone ? ground - 44 - Math.round(r * 0.6) : r + 13;
    // Clouds that the moon shines on stand behind the hills.
    bank(still, -12, x - 30, ground - 9, 15, 23, [5, 4, 4, 3]);
    moon(still, this.moon.x, this.moon.y, r);
    bank(still, this.moon.x + r * 0.42, width + 12, ground - 9, 21, 41, [9, 8, 7, 5]);
    this.gantry = new Gantry(still, x, ground, this.moon);
    // The dots, from the middle of what the rocket leaves free of the moon.
    const [mx, my] = [this.moon.x + r * 0.34, this.moon.y - r * 0.12];
    this.slots = Array.from({ length: 92 }, (_, i): [number, number] => [Math.round(this.moon.x + r * 0.88 * Math.sqrt((i + 0.5) / 92) * Math.cos(i * 2.39996) + noise(i + 700) * 2.4 - 1.2), Math.round(this.moon.y + r * 0.88 * Math.sqrt((i + 0.5) / 92) * Math.sin(i * 2.39996) + noise(i + 800) * 2.4 - 1.2)])
      .filter(([sx, sy]) => sx > x + 14 && sy < ground - 18)
      .sort((a, b) => Math.hypot(a[0] - mx, a[1] - my) - Math.hypot(b[0] - mx, b[1] - my))
      .slice(0, MOST);
    if (this.count) return;
    // It is under way when one comes in: the steam of the last seconds lies on the ground already.
    this.calm = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (this.clock = FIRST - 4; this.clock < (this.calm ? STILL : FIRST); ) this.go(0.05);
  }

  paint(field: Field, seconds: number, step: number) {
    if (!this.calm) this.go(step);
    const { clock, x, ground, smoke, light, gantry, pad } = this;
    const power = this.power();
    const up = this.up();
    const flicker = 0.86 + 0.14 * noise(Math.floor(seconds * 17));
    const reach = soft((clock - AT.arms) / 0.7) * (1 - soft((clock - AT.away) / 0.6));
    const hot = power * Math.exp(-up / 46);
    if (hot > 0.02) gantry.blaze(field, hot * flicker);
    this.dots(field, seconds);
    this.bats(field, (clock - 4) / 5, seconds);
    this.bats(field, (clock - AT.fire - 0.3) / 2.6, seconds);
    gantry.stock(field, 1 - 0.72 * (clock > AT.lift ? 1 - soft((clock - AT.lift) / 2.4) : pad.level), seconds);
    gantry.lamps(field, clock < AT.lamps ? 0 : Math.floor((clock - AT.lamps) / 0.18) + 1, seconds);
    gantry.hoses(field, reach, clock > AT.fill && clock < AT.full, seconds);

    light.fire.x = x;
    light.fire.y = ground - 4 - up * 0.6;
    light.fire.power = power * flicker * Math.exp(-up / 80);
    smoke.paint(field, false, light);
    const top = ground - 5 - ROCKET.high;
    if (clock < AT.lift) {
      const roll = clock < AT.arms ? Math.round((this.width + 24 - x) * (1 - clock / AT.arms) ** 1.9) : 0;
      const burning = clock > AT.fire;
      const shake = burning && noise(Math.floor(seconds * 16)) > 0.6 ? 1 : 0;
      gantry.table(field, x + roll, burning);
      if (burning) fire(field, x + shake, top + ROCKET.engine, Math.round(power * 8 + 2 * noise(Math.floor(seconds * 20))), seconds);
      pad.paint(field, x + roll + shake - ROCKET.middle, top, seconds, clock > AT.fill && clock < AT.full);
    } else {
      // The empty table rolls out of the way, to the left.
      gantry.table(field, Math.round(x - 90 * Math.max(clock - AT.lift - 1.75, 0) ** 1.8), up < 40);
    }
    if (this.flown >= 0) this.fly(field, seconds);
    gantry.arms(field, reach);
    smoke.paint(field, true, light);
    gantry.front(field);
  }

  // The round.

  /** Lets time pass for the pad, the smoke and the rocket on its way. */
  private go(step: number) {
    const before = this.clock;
    this.clock += step * (this.hurry && before < AT.fire ? 5 : 1);
    if (before < AT.fire && this.clock >= AT.fire) this.hurry = false;
    if (before < AT.lift && this.clock >= AT.lift) {
      [this.pad, this.air] = [this.air, this.pad];
      this.flown = this.clock - AT.lift;
      const many = Math.min(this.landed, this.slots.length);
      this.goal = this.fresh >= 0 ? this.fresh : many ? this.turn % many : 0;
      this.fresh = -1;
    } else if (this.flown >= 0) {
      this.flown += step;
      if (this.flown >= CLIMB + CURVE) [this.flown, this.struck] = [-1, 0];
    }
    if (this.struck >= 0) this.struck += step;
    if (this.clock >= AT.end) {
      this.clock -= AT.end;
      this.turn++;
      const face = this.faces.shift();
      if (face !== undefined) this.faces.push(face);
      this.pad.wear(face ?? null);
    }
    const { clock } = this;
    const full = Math.min(Math.max((clock - AT.fill) / (AT.full - AT.fill), 0), 1) * PULSES;
    this.pad.level = Math.min(0.06 + (0.94 * (Math.floor(full) + soft((full % 1) * 1.7))) / PULSES, 1);
    this.place();
    this.burn(step);
    this.smoke.roll(step, this.ground + 5);
  }

  /** How far the rocket is above its pad while it climbs. */
  private up() {
    return this.flown < 0 ? 0 : 4.6 * this.flown ** 2.75;
  }

  private power() {
    if (this.flown >= 0) return this.flown < CLIMB + 1.2 ? 1 : 0;
    return this.clock < AT.fire ? 0 : Math.min((this.clock - AT.fire) / 0.7, 1);
  }

  /** Where the rocket in the air is now: straight up first, then smaller and smaller in a curve to its dot on the moon. */
  private place() {
    const { at, x, ground, moon, flown } = this;
    if (flown < 0) return;
    const rest = ground - 5 - ROCKET.high / 2;
    if (flown < CLIMB) {
      at.x = x;
      at.y = rest - this.up();
      at.size = 1;
      at.turn = 0;
      return;
    }
    const [ex, ey] = this.slots[this.goal] ?? [moon.x, moon.y];
    const high = rest - 4.6 * CLIMB ** 2.75;
    const t = Math.min((flown - CLIMB) / CURVE, 1);
    const s = 1 - t;
    const [x1, y1, x2, y2] = [x + 3, high - 16, moon.x + moon.r * 2.5, moon.y - moon.r * 0.7];
    at.x = s ** 3 * x + 3 * s * s * t * x1 + 3 * s * t * t * x2 + t ** 3 * ex;
    at.y = s ** 3 * high + 3 * s * s * t * y1 + 3 * s * t * t * y2 + t ** 3 * ey;
    const [vx, vy] = [s * s * (x1 - x) + 2 * s * t * (x2 - x1) + t * t * (ex - x2), s * s * (y1 - high) + 2 * s * t * (y2 - y1) + t * t * (ey - y2)];
    at.turn = Math.atan2(vx, -vy);
    at.size = Math.exp(-2.9 * t ** 1.1);
  }

  /** New smoke: along the ground to both sides, behind the rocket on its way, and a little steam while it waits. */
  private burn(step: number) {
    const { x, ground, smoke, at, flown } = this;
    const pick = () => noise(this.count++ * 13 + 5);
    const power = this.power();
    if (power) {
      const up = this.up();
      this.due += step * 60 * power * Math.min(Math.max(1.6 - up / 60, 0), 1);
      while (this.due >= 1) {
        this.due--;
        const side = pick() < 0.36 ? 1 : -1;
        const front = pick() > 0.5;
        smoke.puff(x + side * (8 + 8 * pick()), ground + (front ? 3 : -3) - 3 * pick(), side * (side > 0 ? 30 + 130 * pick() : 50 + 260 * pick()) * (0.6 + 0.4 * power), -(front ? 2 : 9) * pick(), 3 + 2.5 * pick(), 4 + 6 * pick(), 3 + 2.6 * pick(), 11, front);
      }
    } else if (this.clock > AT.arms && pick() < step * 9) {
      const side = pick() < 0.5 ? 1 : -1;
      smoke.puff(x + side * (12 + 8 * pick()), ground - 1 - 2 * pick(), side * (8 + 50 * pick()), 0, 1.4 + pick(), 1.6 + 2 * pick(), 1.8 + 1.6 * pick(), 8, pick() > 0.4);
    }
    // Its trail: a thick pillar over the pad, a thin thread by the moon.
    if (flown > 0.5) this.thread += step * 52;
    for (; this.thread >= 1; this.thread--) {
      const back = (ROCKET.high / 2 + 4 + 12 * pick()) * at.size;
      const [px, py] = [at.x - Math.sin(at.turn) * back, at.y + Math.cos(at.turn) * back];
      if (py < ground - 6) smoke.puff(px + (pick() - 0.5) * 10 * at.size, py, (pick() - 0.5) * 18 * at.size, 5 * pick(), 0.6 + (1.4 + 2.6 * pick()) * at.size, 0.4 + (2 + 5 * pick()) * at.size, 1 + 1.7 * pick(), 6 + 5 * at.size, false);
    }
  }

  // What moves.

  /** Every coin that was launched, and the light where the last rocket came down. */
  private dots(field: Field, seconds: number) {
    const { slots, struck, goal } = this;
    const many = Math.min(this.landed, slots.length);
    const dot = ([x, y]: [number, number]) => {
      field.rect(x, y, 2, 2, 8);
      field.dot(x, y - 1, 7);
      field.dot(x + 2, y + 1, 10);
      field.dot(x + 2, y + 2, 10);
    };
    for (let i = 0; i < many; i++) if (i !== this.fresh && (i !== goal || this.flown < 0)) dot(slots[i]);
    if (struck < 0 || struck > 3 || !slots[goal]) return;
    if (struck < 2.4 || Math.sin(seconds * 12) > 0) dot(slots[goal]);
    if (struck > 0.7) return;
    const wide = 2 + struck * 16;
    for (let k = 0; k < 14; k++) field.dot(Math.round(slots[goal][0] + wide * Math.cos(k * 0.4488)), Math.round(slots[goal][1] + wide * 0.8 * Math.sin(k * 0.4488)), struck < 0.35 ? 8 : 10);
  }

  /** A few bats fly before the moon from the right to the left, black, and hardly seen beside it. `along` goes from 0 to 1. */
  private bats(field: Field, along: number, seconds: number) {
    if (along < 0 || along > 1) return;
    const { moon } = this;
    for (let i = 0; i < FLOCK.length; i++) {
      const [behind, beside, size] = FLOCK[i];
      const wings = BATS[size][Math.floor(seconds * (7 + size * 2) + i * 0.7) % 2];
      const x0 = Math.round(moon.x + moon.r * (2 - 6.2 * along) + behind);
      const y0 = Math.round(moon.y + moon.r * (0.1 - 1.2 * along) + beside + Math.sin(seconds * 1.4 + i * 1.7) * 2);
      for (let row = 0; row < wings.length; row++) {
        for (let k = 0; k < wings[row].length; k++) {
          if (wings[row][k] === "#") field.dot(x0 + k, y0 + row, Math.hypot(x0 + k - moon.x, y0 + row - moon.y) < moon.r + 2 ? 0 : 2);
        }
      }
    }
  }

  /** The rocket in the air with its fire, turned and made smaller. */
  private fly(field: Field, seconds: number) {
    const { air, at, shot } = this;
    if (at.size < 0.11) {
      field.rect(Math.round(at.x), Math.round(at.y), 2, 2, 8);
      field.dot(Math.round(at.x - Math.sin(at.turn) * 2.4), Math.round(at.y + Math.cos(at.turn) * 2.4), 11);
      return;
    }
    const middle = ROCKET.middle;
    if (at.size === 1) {
      const [left, top] = [Math.round(at.x) - middle, Math.round(at.y - ROCKET.high / 2)];
      fire(field, Math.round(at.x), top + ROCKET.engine, Math.round(8 + Math.min(this.up() * 0.9, 19) + 2 * noise(Math.floor(seconds * 20))), seconds);
      air.paint(field, left, top, seconds);
      return;
    }
    shot.at.fill(CLEAR);
    fire(shot, middle, ROCKET.engine, 24 + Math.round(4 * noise(Math.floor(seconds * 20))), seconds);
    air.paint(shot, 0, 0, seconds);
    // Sixteen ways to point, so that it does not crawl from pixel to pixel.
    const turn = Math.round((at.turn / Math.PI) * 8) * (Math.PI / 8);
    const [cos, sin] = [Math.cos(turn) / at.size, Math.sin(turn) / at.size];
    const far = Math.ceil((ROCKET.high / 2 + FLAME) * at.size) + 1;
    const [x0, y0] = [Math.round(at.x), Math.round(at.y)];
    for (let dy = -far; dy <= far; dy++) {
      for (let dx = -far; dx <= far; dx++) {
        const sx = Math.floor(dx * cos + dy * sin + middle + 0.5);
        const sy = Math.floor(dy * cos - dx * sin + ROCKET.high / 2);
        if (sx < 0 || sx >= shot.width || sy < 0 || sy >= shot.height) continue;
        const ink = shot.at[sy * shot.width + sx];
        if (ink !== CLEAR) field.dot(x0 + dx, y0 + dy, ink);
      }
    }
  }
}
