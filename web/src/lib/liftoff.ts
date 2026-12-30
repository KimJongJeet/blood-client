// The picture of the launchpad: a rocket stands on its pad before the moon, blood is pumped into its tank, the lamps of the
// tower go on from below, it lifts off over a sea of smoke and lands on the moon, where every coin that was launched is a
// dot. Then the next one rolls in.

import type { Box, Place, Show } from "./panorama";
import { Field, mix, noise, wavy } from "./pixels";
import { fire, reduced, Rocket, ROCKET } from "./rocket";
import { bats, hills, moon } from "./scenery";
import { type Light, Smoke } from "./smoke";

/** The seconds of a round at which something begins. */
const AT = { arms: 3, fill: 3.8, full: 9.2, lamps: 9.5, away: 10.9, fire: 11.5, lift: 12.7, gone: 15.7, end: 16 };
/** The picture begins with a full tank. */
const FIRST = 9.2;
/** What readers see who asked for less motion. */
const STILL = 14.1;
const PULSES = 9;
const LAMPS = 7;
/** Seconds of the way from the edge of the picture to the moon. */
const WAY = 2.6;
const MOST = 40;

const clamp = (t: number) => Math.min(Math.max(t, 0), 1);
const soft = (t: number) => clamp(t) ** 2 * (3 - 2 * clamp(t));

export class Liftoff implements Show {
  glow = 5.4;
  /** So many coins were launched: each of them is a dot on the moon. */
  landed = 0;

  private readonly rocket = new Rocket();
  private readonly smoke = new Smoke();
  private readonly faces: (Field | null)[] = [];
  private turn = 0;
  private clock = FIRST;
  private hurry = false;
  /** Seconds since a rocket left the picture upwards, or -1. */
  private flying = -1;
  private struck = -1;
  private count = 0;
  private due = 0;

  private width = 0;
  private height = 0;
  private ground = 0;
  private x = 0;
  private words: Box = { left: 0, top: 0, right: 0, bottom: 0 };
  private moon = { x: 0, y: 0, r: 0 };
  private slots: [x: number, y: number][] = [];
  /** Pixels that the fire lights up: where, which ink, and how strong it has to burn for that. */
  private lit: { at: Int32Array; ink: Uint8Array; from: Float32Array } = { at: new Int32Array(0), ink: new Uint8Array(0), from: new Float32Array(0) };
  private lights: [at: number, ink: number, from: number][] = [];
  /** The fence stands before everything. */
  private fence: { at: Int32Array; ink: Uint8Array } = { at: new Int32Array(0), ink: new Uint8Array(0) };
  private readonly light: Light = { moon: this.moon, fire: { x: 0, y: 0, power: 0 }, most: (x) => (x < this.words.right + 8 ? 6 : 12) };

  /** The next rocket carries this coin's picture in its window. Pictures that were given once take turns after that. */
  next(face: HTMLImageElement | null) {
    const small = face && reduced(face);
    if (small) this.faces.push(small);
  }

  /** Starts the rocket at once, with this picture if there is one: a coin was launched while somebody looks. */
  lift(face?: HTMLImageElement | null) {
    const small = face && reduced(face);
    if (small) {
      if (this.clock < AT.fire) this.rocket.wear(small);
      else this.faces.unshift(small);
    }
    this.hurry = true;
  }

  build(still: Field, { words, room, phone }: Place) {
    const { width, height } = still;
    this.width = width;
    this.height = height;
    this.words = phone ? { left: 0, top: 0, right: 0, bottom: 0 } : words;
    this.lights = [];
    this.ground = phone ? room.bottom - 8 : height - 17;
    this.x = Math.round(phone ? width * 0.45 : Math.max(width * 0.655, words.right + 84));
    const { ground, x } = this;
    const r = Math.round(Math.min(Math.max((ground - (phone ? room.top : 0)) * 0.36, 26), 34));
    Object.assign(this.moon, { x: x + r - 1, y: phone ? ground - 46 - r * 0.6 : r + 13, r });
    moon(still, Math.round(this.moon.x), Math.round(this.moon.y), r);
    this.moon.y = Math.round(this.moon.y);
    hills(still, ground - 1, 15, 21, 1, 4);
    this.floor(still);
    this.bunker(still);
    this.tower(still);
    this.wire();
    this.lit = { at: Int32Array.from(this.lights, ([at]) => at), ink: Uint8Array.from(this.lights, ([, ink]) => ink), from: Float32Array.from(this.lights, ([, , from]) => from) };
    // The dots on the moon, from the middle of what the rocket leaves free of it.
    const [mx, my] = [this.moon.x + r * 0.32, this.moon.y - r * 0.12];
    this.slots = Array.from({ length: 150 }, (_, i): [number, number] => [Math.round(this.moon.x + r * 0.9 * Math.sqrt((i + 0.5) / 150) * Math.cos(i * 2.39996)), Math.round(this.moon.y + r * 0.9 * Math.sqrt((i + 0.5) / 150) * Math.sin(i * 2.39996))])
      .filter(([sx, sy]) => sx > x + 15 && sy < ground - 20)
      .sort((a, b) => Math.hypot(a[0] - mx, a[1] - my) - Math.hypot(b[0] - mx, b[1] - my))
      .slice(0, MOST);
    if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches && this.clock !== STILL) {
      this.clock = AT.fire;
      while (this.clock < STILL) this.go(0.05);
      this.clock = STILL;
      this.calm = true;
    }
  }
  private calm = false;

  paint(field: Field, seconds: number, step: number) {
    if (!this.calm) this.go(step);
    const { clock, x, ground, rocket, smoke, light } = this;
    const up = this.up();
    const power = this.power();
    const top = ground - 6 - ROCKET.high + 1;
    this.dots(field, seconds);
    bats(field, clock - 4.6, this.moon.x, this.moon.y - 12, this.moon.r * 1.5, (bx, by) => Math.hypot(bx - this.moon.x, by - this.moon.y) < this.moon.r + 8);
    this.fly(field, seconds);
    this.blaze(field, power * Math.exp(-up / 46));
    this.lamps(field, seconds);
    this.hoses(field, seconds);
    Object.assign(light.fire, { x, y: ground - 4 - up * 0.6, power: power * Math.exp(-up / 90) });
    smoke.paint(field, false, light);
    if (clock < AT.gone) {
      const roll = clock < AT.arms ? Math.round((this.width + 24 - x) * (1 - clock / AT.arms) ** 2.1) : 0;
      const shake = power > 0.2 && up < 30 && noise(Math.floor(seconds * 16)) > 0.6 ? 1 : 0;
      this.table(field, x + roll, seconds, power * Math.exp(-up / 30));
      if (power > 0) fire(field, x + shake, top + ROCKET.engine - Math.round(up), Math.round(power * (8 + Math.min(up * 0.9, 18)) + 2 * noise(Math.floor(seconds * 20))), seconds, 5);
      rocket.paint(field, x + roll + shake - ROCKET.middle, top - Math.round(up), seconds, clock > AT.fill && clock < AT.full);
    } else this.table(field, x, seconds, 0);
    this.arms(field);
    smoke.paint(field, true, light);
    this.steam(field, seconds);
    for (let i = 0; i < this.fence.at.length; i++) field.at[this.fence.at[i]] = this.fence.ink[i];
  }

  // The round.

  /** Lets time pass for the pad, the smoke and the rocket on its way. */
  private go(step: number) {
    const before = this.clock;
    const pace = this.hurry && before < AT.fire ? 5 : 1;
    this.clock += step * pace;
    if (before < AT.fire && this.clock >= AT.fire) this.hurry = false;
    if (before < AT.gone && this.clock >= AT.gone) this.flying = 0;
    else if (this.flying >= 0) {
      this.flying += step;
      if (this.flying >= WAY) [this.flying, this.struck] = [-1, 0];
    }
    if (this.struck >= 0) this.struck += step;
    if (this.clock >= AT.end) {
      this.clock -= AT.end;
      this.turn++;
      const face = this.faces.shift() ?? null;
      if (face) this.faces.push(face);
      this.rocket.wear(face);
    }
    const { clock } = this;
    const full = clamp((clock - AT.fill) / (AT.full - AT.fill)) * PULSES;
    this.rocket.level = clock < AT.fill ? 0.05 : Math.min(0.05 + (0.95 * (Math.floor(full) + soft((full % 1) * 1.7))) / PULSES, 1);
    this.burn(step);
    this.smoke.roll(step, this.ground + 5);
  }

  private up() {
    return this.clock > AT.lift ? 4.6 * (this.clock - AT.lift) ** 2.75 : 0;
  }

  private power() {
    return this.clock < AT.fire || this.clock > AT.gone + 0.2 ? 0 : clamp((this.clock - AT.fire) / 0.7);
  }

  /** New smoke: along the ground to both sides, and behind the rocket on its way up. */
  private burn(step: number) {
    const power = this.power();
    if (!power) return;
    const up = this.up();
    const { x, ground } = this;
    const pick = () => noise(this.count++ * 13 + 5);
    this.due += step * 62 * power * clamp(1.5 - up / 70);
    while (this.due >= 1) {
      this.due--;
      const side = pick() < 0.36 ? 1 : -1;
      const fast = (side > 0 ? 40 + 130 * pick() : 50 + 250 * pick()) * (0.6 + 0.4 * power);
      const front = pick() > 0.5;
      this.smoke.puff(x + side * (8 + 8 * pick()), ground + (front ? 3 : -3) - 3 * pick(), side * fast, -(front ? 1 : 7) * pick() * 2, 2.5 + 2.5 * pick(), 4 + 6 * pick(), 3 + 2.6 * pick(), 11, front);
    }
    if (up > 6 && pick() < step * 34) this.smoke.puff(x + (pick() - 0.5) * 5, Math.min(ground - 6 - up + 10, ground - 6), (pick() - 0.5) * 9, 3 * pick(), 2.6 + 1.6 * pick(), 3.4 + 2 * pick(), 2.2 + 1.2 * pick(), 11, false);
  }

  // What moves.

  /** Every coin that was launched, and the light where the last rocket came down. */
  private dots(field: Field, seconds: number) {
    const { slots, landed, struck, turn } = this;
    const many = Math.min(landed, slots.length);
    for (let i = 0; i < many; i++) {
      const [x, y] = slots[i];
      field.rect(x, y, 2, 2, 8);
      field.dot(x, y - 1, 7);
      field.dot(x + 2, y + 1, 10);
    }
    if (struck < 0 || struck > 3 || !slots.length) return;
    const [x, y] = slots[Math.max(turn - 1, 0) % Math.max(many, 1)];
    if (struck < 2.4 || Math.sin(seconds * 9) > 0) {
      field.rect(x, y, 2, 2, 8);
      field.dot(x, y - 1, 7);
    }
    const wide = struck * 14;
    if (struck < 0.6) for (let k = 0; k < 12; k++) field.dot(Math.round(x + wide * Math.cos(k * 0.5236)), Math.round(y + wide * 0.8 * Math.sin(k * 0.5236)), struck < 0.3 ? 8 : 10);
  }

  /** The way of the rocket that left: over the upper edge, round, and down to the moon. */
  private fly(field: Field, seconds: number) {
    const { flying, moon, x, slots, landed, turn } = this;
    if (flying < 0 || !slots.length) return;
    const [ex, ey] = slots[Math.max(this.clock >= AT.gone ? turn : turn - 1, 0) % Math.max(Math.min(landed, slots.length), 1)];
    const at = (t: number): [number, number] => {
      const s = 1 - t;
      return [s ** 3 * (x + 4) + 3 * s * s * t * (x + 26) + 3 * s * t * t * (moon.x + moon.r * 2.1) + t ** 3 * ex, s ** 3 * -8 + 3 * s * s * t * -14 + 3 * s * t * t * (moon.y - moon.r * 0.7) + t ** 3 * ey];
    };
    const head = soft(flying / WAY) * 0.5 + (flying / WAY) * 0.5;
    for (let k = 0; k < 46; k++) {
      const t = head - k * 0.012;
      if (t < 0) break;
      const [px, py] = at(t);
      if (mix(1 - k / 46, Math.round(px), Math.round(py), 1)) field.dot(Math.round(px), Math.round(py), k < 4 ? 12 : k < 12 ? 9 : 7);
    }
    const [px, py] = at(head);
    const [qx, qy] = at(head - 0.02);
    const long = Math.max(px - qx, 0) + Math.abs(py - qy) || 1;
    const size = 7 - 5 * head;
    for (let k = 0; k <= size; k++) {
      const [bx, by] = [Math.round(px + ((px - qx) / long) * k), Math.round(py + ((py - qy) / long) * k)];
      field.rect(bx, by, size > 4 && k < size - 1 ? 2 : 1, size > 3 && k < size - 1 ? 2 : 1, k > size - 2 ? 13 : 8);
    }
    void seconds;
  }

  /** The fire lights up the ground and every edge that looks at it. */
  private blaze(field: Field, power: number) {
    if (power <= 0.02) return;
    const { at, ink, from } = this.lit;
    const now = power * (0.86 + 0.14 * noise(Math.floor(this.clock * 17)));
    for (let i = 0; i < at.length; i++) if (from[i] < now) field.at[at[i]] = ink[i];
  }

  private lamps(field: Field, seconds: number) {
    const { clock, ground, x } = this;
    const on = clock < AT.lamps || clock > AT.gone ? 0 : Math.floor((clock - AT.lamps) / 0.2) + 1;
    for (let k = 0; k < LAMPS; k++) {
      const y = ground - 9 - k * 11;
      for (const lx of [x - 37, x - 22]) {
        const bright = k < on;
        field.rect(lx, y, 2, 2, bright ? 13 : 6);
        if (!bright) continue;
        field.dot(lx - 1, y, 10);
        field.dot(lx + 2, y + 1, 10);
        field.dot(lx, y - 1, 10);
        field.dot(lx + 1, y + 2, 10);
      }
    }
    if (Math.sin(seconds * 3) > 0) field.rect(x - 30, ground - 89, 2, 2, 12);
  }

  /** How far the arms reach over: 1 while they hold the rocket. */
  private reach() {
    const { clock } = this;
    return soft((clock - AT.arms) / 0.8) * (1 - soft((clock - AT.away) / 0.6));
  }

  private arms(field: Field) {
    const { x, ground } = this;
    const reach = this.reach();
    const long = Math.round(3 + 8 * reach);
    for (const [i, high] of [62, 45, 27].entries()) {
      const y = ground - high - Math.round((1 - reach) * (2 + i));
      const from = x - 22;
      field.rect(from, y, long, 1, 9);
      field.rect(from, y + 1, long, 1, 3);
      field.rect(from, y + 3, long, 1, 2);
      for (let k = 0; k < long; k += 3) field.dot(from + k + 1, y + 2, 3);
      field.rect(from + long - 1, y - 1, 1, 5, reach > 0.9 ? 11 : 8);
    }
  }

  /** The hoses between tower and tank, and the pulses of blood in them. */
  private hoses(field: Field, seconds: number) {
    const { x, ground, clock } = this;
    const pumping = clock > AT.fill && clock < AT.full;
    const reach = this.reach();
    for (const [i, [y0, y1]] of [[56, 53], [38, 34]].entries()) {
      const [ax, ay, bx, by] = [x - 22, ground - y0, x - 22 + 11 * reach, ground - y1 + (1 - reach) * 12];
      const steps = 16;
      for (let k = 0; k <= steps; k++) {
        const t = k / steps;
        const [px, py] = [Math.round(ax + (bx - ax) * t), Math.round(ay + (by - ay) * t + (4 + 3 * reach) * Math.sin(Math.PI * t))];
        const beat = pumping && (t * 1.2 - seconds * 1.73 + i * 0.4) % 1;
        const ink = beat !== false && ((beat % 1) + 1) % 1 > 0.62 ? 10 : 6;
        field.rect(px, py, 2, 2, ink === 10 ? 9 : 5);
        field.dot(px, py, ink);
      }
    }
  }

  /** What the rocket stands on: a table on wheels, open in the middle for the fire. */
  private table(field: Field, x: number, seconds: number, burning: number) {
    const { ground } = this;
    const y = ground - 6;
    field.rect(x - 21, y, 43, 1, 10);
    for (let k = -21; k < 22; k++) field.rect(x + k, y + 1, 1, 3, Math.abs(k) < 6 ? (burning > 0.1 ? 11 : 1) : (k + 63) % 6 < 3 ? 8 : 12);
    field.rect(x - 21, y + 4, 43, 1, 1);
    for (const w of [-18, -11, 8, 15]) {
      field.rect(x + w, y + 5, 4, 4, 1);
      field.rect(x + w + 1, y + 5, 2, 1, 7);
      field.dot(x + w + 1, y + 7, 5);
    }
    void seconds;
  }

  /** Steam that creeps over the ground. */
  private steam(field: Field, seconds: number) {
    const { ground, width } = this;
    for (let i = 0; i < 13; i++) {
      const long = 14 + Math.floor(noise(i * 5 + 70) * 22);
      const span = width + long * 2;
      const x0 = Math.round(((noise(i * 5 + 71) * span + seconds * (2 + noise(i * 5 + 72) * 5)) % span) - long);
      const y0 = ground - 1 + Math.floor(noise(i * 5 + 73) * 9);
      for (let row = 0; row < 3; row++) {
        const inset = row === 1 ? 0 : 3 + Math.floor(noise(i * 11 + row) * 5);
        for (let k = inset; k < long - inset; k++) {
          const thick = 0.5 * Math.sin((Math.PI * (k - inset)) / Math.max(long - inset * 2, 1));
          if (mix(thick, x0 + k, y0 + row, 1)) field.dot(x0 + k, y0 + row, row === 0 ? 7 : 5);
        }
      }
    }
  }

  // What stands still.

  /** One pixel of something solid, and what it looks like in the light of the fire. */
  private put(still: Field, x: number, y: number, night: number, day = 0) {
    still.dot(x, y, night);
    if (!day || x < 0 || x >= still.width || y < 0 || y >= still.height) return;
    const far = Math.hypot(x - this.x, y - this.ground);
    const from = far / 210 + 0.12 * noise(x * 31 + y * 57);
    if (from < 1) this.lights.push([y * still.width + x, day, from]);
  }

  private floor(still: Field) {
    const { ground, x, moon } = this;
    for (let y = ground; y < still.height; y++) {
      const deep = (y - ground) / (still.height - ground);
      for (let px = 0; px < still.width; px++) {
        const far = Math.abs(px - moon.x) / moon.r;
        const night = y === ground ? (far < 1.4 ? 8 : 5) : mix(3.4 - 2.6 * deep + 1.3 * Math.exp(-far * far), px, y);
        const near = Math.abs(px - x);
        this.put(still, px, y, night, near < 150 ? mix(Math.max(10.5 - near / 17 - 4 * deep, night), px, y) : 0);
      }
    }
    // The rails.
    for (const [y, ink] of [[ground + 3, 8], [ground + 6, 7]]) for (let px = x - 26; px < still.width; px++) this.put(still, px, y, (px * 7) % 23 < 2 ? ink + 3 : ink, 11);
    for (let px = x - 26; px < still.width; px += 5) for (const dy of [4, 5]) still.dot(px, ground + dy, 5);
  }

  private bunker(still: Field) {
    const { ground, x, words } = this;
    const right = x - 52;
    const left = Math.max(right - 46, words.right + 6);
    if (right - left < 24) return;
    const high = 11;
    for (let k = 0; k < high; k++) for (let px = left + Math.round((high - k) * 0.6); px < right - Math.round((high - k) * 0.6); px++) this.put(still, px, ground - k, k === high - 1 ? 7 : 1, k === high - 1 || px > right - 9 ? 9 : 0);
    for (let px = left + 14; px < right - 10; px += 6) still.rect(px, ground - 7, 4, 2, 11);
  }

  private tower(still: Field) {
    const { ground, x } = this;
    const [left, right] = [x - 36, x - 23];
    const top = ground - 82;
    const leg = (px: number) => {
      for (let y = top; y <= ground; y++) {
        this.put(still, px, y, 1);
        this.put(still, px + 1, y, 6, 10);
      }
    };
    for (let y = top; y < ground; y += 11) {
      still.line(left, y, right, y + 11, 3);
      still.line(right, y, left, y + 11, 3);
    }
    // A ladder in the middle.
    for (let y = top; y < ground; y++) {
      still.dot(x - 31, y, 2);
      still.dot(x - 28, y, 4);
      if (y % 2) still.rect(x - 30, y, 2, 1, 4);
    }
    leg(left);
    leg(right);
    for (let k = 0; k <= LAMPS; k++) for (let px = left - 1; px <= right + 2; px++) this.put(still, px, ground - 5 - k * 11, 7, 11);
    still.rect(x - 29, top - 5, 1, 6, 5);
  }

  /** The barbed fence in the foreground. */
  private wire() {
    const { width, height } = this;
    const at: number[] = [];
    const ink: number[] = [];
    const dot = (x: number, y: number, color: number) => {
      if (x < 0 || x >= width || y < 0 || y >= height) return;
      at.push(y * width + x);
      ink.push(color);
    };
    for (let x = 0; x < width; x++) {
      const sag = Math.round(Math.sin(((x % 26) / 26) * Math.PI));
      for (const up of [9, 5]) dot(x, height - up + sag, x % 6 === 2 ? 6 : 0);
      if (x % 6 === 2) for (const up of [9, 5]) for (const d of [-1, 1]) dot(x, height - up + sag + d, 4);
    }
    for (let x = 6; x < width; x += 26) for (let y = height - 12; y < height; y++) { dot(x, y, 0); dot(x + 1, y, 0); dot(x + 2, y, 5); }
    this.fence = { at: Int32Array.from(at), ink: Uint8Array.from(ink) };
    void wavy;
  }
}
