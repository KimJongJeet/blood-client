// The launch pad in the window of the launch form. The rocket stands large in the middle, its tank holds the first buy and
// its round window the picture. It counts down while the coin is signed and on its way, and flies off once it is out.

import { LAMPS, Gantry } from "./gantry";
import { type Fees, Outlet } from "./outlet";
import type { Box, Place, Show } from "./panorama";
import { type Field, noise } from "./pixels";
import { fire, Rocket, ROCKET } from "./rocket";
import { moon } from "./scenery";
import { type Light, Smoke } from "./smoke";

export type Stage = "open" | "signing" | "sending" | "out";

/** How much of a second one of the lamps takes, and how long the arms need. */
const LAMP = 0.16;
const ARMS = 0.7;
/** The tank is never quite dry when it takes off. */
const LEAST = 0.3;

export class Stand implements Show {
  glow = 5;
  /** How full the tank is to be. */
  fuel = 0;
  /** Who gets the fees: what stands at the end of the pipe. */
  fees: Fees = "creator";
  /** Whether the picture of the coin lies over the round window. */
  worn = false;
  /** The box that the blood comes from, in pixels of the picture, and the words under it. */
  pump: Box | null = null;
  words: Box | null = null;
  /** How far the rocket has moved from its place. */
  readonly off = { x: 0, y: 0 };
  /** Where its upper left corner stands otherwise. */
  readonly at = { x: 0, y: 0 };

  private stage: Stage = "open";
  private since = 0;
  private rocket = new Rocket();
  private readonly smoke = new Smoke();
  private gantry!: Gantry;
  private outlet!: Outlet;
  private ground = 0;
  private x = 0;
  private arms = 1;
  private power = 0;
  private count = 0;
  private due = 0;
  /** Where the moon stands behind it, and how large it is. */
  readonly moon = { x: 0, y: 0, r: 0 };
  private readonly light: Light = { moon: this.moon, fire: { x: 0, y: 0, power: 0 }, dim: () => 1 };

  constructor() {
    this.rocket.level = 0;
  }

  /** The next step of the countdown, or back to the form. */
  turn(stage: Stage) {
    if (stage === this.stage) return;
    this.stage = stage;
    this.since = 0;
  }

  build(still: Field, { room, phone }: Place) {
    const { width, height } = still;
    this.ground = height - 10;
    // In the middle of what is free: the tower needs 44 pixels on its left, its hull 14 on its right.
    this.x = Math.round(phone ? width * 0.53 : (room.left + 44 + room.right - 14) / 2);
    const { x, ground } = this;
    // The moon stands right behind the rocket, so that words can lie on the sky beside it.
    const r = (this.moon.r = phone ? 25 : 29);
    this.moon.x = x + (phone ? 20 : 2);
    this.moon.y = r + 11;
    moon(still, this.moon.x, this.moon.y, r);
    this.gantry = new Gantry(still, x, ground, this.moon, true, [this.pump, this.words].filter((box) => box !== null));
    this.outlet = new Outlet(still, x + 22, width, ground);
    this.at.x = x - ROCKET.middle;
    this.at.y = ground - 5 - ROCKET.high;
  }

  paint(field: Field, seconds: number, step: number) {
    this.go(step);
    const { x, ground, gantry, rocket, smoke, light, stage, since, power, off } = this;
    const flicker = 0.86 + 0.14 * noise(Math.floor(seconds * 17));
    const hot = power * Math.exp(off.y / 46);
    if (hot > 0.02) gantry.blaze(field, hot * flicker);
    const pumping = rocket.level < this.goal() - 0.004;
    gantry.stock(field, 0.9 - 0.5 * rocket.level, seconds);
    gantry.lamps(field, stage === "open" ? 0 : stage === "signing" ? Math.min(Math.floor(since / LAMP), LAMPS - (seconds % 0.9 < 0.45 ? 1 : 0)) : LAMPS, seconds);
    this.pipe(field, pumping, seconds);
    gantry.hoses(field, this.arms, pumping, seconds);
    this.outlet.kind = this.fees;
    this.outlet.paint(field, seconds, step);

    light.fire.x = x;
    light.fire.y = ground - 4 + off.y * 0.6;
    light.fire.power = power * flicker * Math.exp(off.y / 80);
    smoke.paint(field, false, light);
    const shake = stage === "sending" && noise(Math.floor(seconds * 16)) > 0.55 ? 1 : 0;
    off.x = shake;
    gantry.table(field, x, power > 0);
    if (-off.y < this.at.y + ROCKET.high + 40) {
      const top = this.at.y + Math.round(off.y);
      if (power) fire(field, x + shake, top + ROCKET.engine, Math.round(power * (stage === "out" ? 26 : 8) + 2 * noise(Math.floor(seconds * 20))), seconds);
      rocket.paint(field, this.at.x + shake, top, seconds, pumping);
      if (!this.worn) {
        rocket.plate(field, this.at.x + shake, top);
        this.plus(field, x + shake, top + ROCKET.window.y, seconds % 1.4 < 0.8 ? 12 : 7);
      }
    }
    gantry.arms(field, this.arms);
    smoke.paint(field, true, light);
  }

  /** The round window while no picture is in it. */
  private plus(field: Field, x: number, y: number, ink: number) {
    const { r } = ROCKET.window;
    for (let j = -r; j <= r; j++) for (let i = -r; i <= r; i++) if (Math.hypot(i, j) <= r + 0.5) field.dot(x + i, y + j, (!i || !j) && Math.abs(i + j) < 4 ? ink : 2);
  }

  /** What the tank is filled up to now. */
  private goal() {
    return this.stage === "open" ? this.fuel : Math.max(this.fuel, LEAST);
  }

  private go(step: number) {
    const { rocket, stage, off } = this;
    this.since += step;
    const goal = this.goal();
    rocket.level += (goal - rocket.level) * (1 - Math.exp(-step * 3.4));
    this.arms = Math.min(Math.max(this.arms + (stage === "open" ? step : -step) / ARMS, 0), 1);
    const want = stage === "out" ? 1 : stage === "sending" ? 0.62 : 0;
    this.power += (want - this.power) * (1 - Math.exp(-step * (want ? 2.2 : 5)));
    if (this.power < 0.03 && !want) this.power = 0;
    off.y = stage === "out" ? -4.6 * this.since ** 2.6 : 0;
    // Its fire is far away by then.
    if (stage === "out" && this.since > 3.4) this.power = 0;
    this.burn(step);
    this.smoke.roll(step, this.ground + 5);
  }

  /** Smoke to both sides while the engine burns, and a little steam before that. */
  private burn(step: number) {
    const { x, ground, smoke, power, stage } = this;
    const pick = () => noise(this.count++ * 13 + 5);
    if (power) {
      this.due += step * 58 * power * Math.min(Math.max(1.6 + this.off.y / 60, 0), 1);
      while (this.due >= 1) {
        this.due--;
        const side = pick() < 0.5 ? 1 : -1;
        const front = pick() > 0.5;
        smoke.puff(x + side * (8 + 8 * pick()), ground + (front ? 3 : -3) - 3 * pick(), side * (30 + 170 * pick()) * (0.5 + 0.5 * power), -(front ? 2 : 9) * pick(), 3 + 2.5 * pick(), 4 + 6 * pick(), 2.6 + 2.4 * pick(), 11, front);
      }
    } else if (stage !== "out" && pick() < step * (stage === "signing" ? 14 : 4)) {
      const side = pick() < 0.5 ? 1 : -1;
      smoke.puff(x + side * (12 + 8 * pick()), ground - 1 - 2 * pick(), side * (8 + 40 * pick()), 0, 1.3 + pick(), 1.4 + 2 * pick(), 1.6 + 1.4 * pick(), 8, pick() > 0.4);
    }
  }

  /** The pipe from the box of the first buy into the tanks. */
  private pipe(field: Field, pumping: boolean, seconds: number) {
    const { x, ground, pump } = this;
    if (!pump || this.stage !== "open") return;
    const [px, end] = [x - 63, ground - 27];
    if (px > pump.right) return;
    for (let y = pump.bottom; y < end; y++) {
      const full = pumping && (((y - seconds * 40) % 12) + 12) % 12 < 5;
      field.dot(px - 1, y, 1);
      field.dot(px, y, full ? 11 : 7);
      field.dot(px + 1, y, full ? 9 : 4);
      field.dot(px + 2, y, 1);
    }
  }
}
