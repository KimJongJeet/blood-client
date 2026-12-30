// The swap card is a machine: two tanks of glass in a black cabinet, a pipe from one to the other, and a wheel on the pipe
// that turns the two round. What is paid stands in the upper tank as blood, and what comes out of it runs into the lower one.

import { type Drip, Drips } from "./drips";
import type { Box } from "./panorama";
import { CLEAR, drawn, Field, mix, noise } from "./pixels";

/** Where things stand, in pixels of the picture. The title and the buttons beside it leave `gap` free for the drips. */
export type Plan = { upper: Box; lower: Box; screen: Box; gap: [from: number, to: number] };

/** What the card shows: how full the tanks are, 0 to 1. */
export interface Now {
  upper: number;
  lower: number;
  /** There is blood in the pipe, and it runs from one to the other all the time. */
  through: boolean;
  runs: boolean;
  /** The lower one is full of what was bought, and glows. */
  full: boolean;
  /** The screen says something that has to be read. */
  alarm: boolean;
  /** How often the two were turned round, and whether the pointer is on the wheel. */
  turns: number;
  near: boolean;
}

/** Rows of metal above and below the glass. */
const LID = 3;
/** How far the ends of the pipe stand from the wheel. */
const REACH = 27;

/** The corner of the cabinet, in bone. */
const CORNER = `
...0000000000
..00dddddddd0
.00dcccccccb0
00dcccccccb00
0dccca9ab0000
0dcca999a0...
0dcc9999a0...
0dcca999a0...
0dccca9a00...
0dcccbb00....
0dccb000.....
0dbb00.......
00000........`;

/** Two arrows, one for each way. */
const TURN = drawn(`
..d...9..
.ddd..9..
ddddd.9..
..d...9..
..d...9..
..d...9..
..d.99999
..d..999.
..d...9..`);

/** The four corners out of the one that is drawn: the light always comes from the upper left. */
const corners = (() => {
  const rows = CORNER.trim().split("\n");
  const shade: Record<string, string> = { d: "b", c: "a", b: "9" };
  const dark = (row: string) => row.replace(/[dcb]/g, (ink) => shade[ink]);
  const turned = (list: string[]) => list.map((row) => [...row].reverse().join(""));
  return [rows, turned(rows), [...rows].reverse().map(dark), turned([...rows].reverse().map(dark))].map((list) => drawn(list.join("\n")));
})();

/** The blood in a tank: it goes a little too far first when it moves, as blood in a glass does. */
class Tide {
  at = 0;
  speed = 0;

  move(want: number, step: number, slow: boolean) {
    const [pull, drag] = slow ? [2.2, 3] : [34, 6.4];
    this.speed += ((want - this.at) * pull - this.speed * drag) * step;
    this.at = Math.max(this.at + this.speed * step, 0);
  }
}

export class Transfusion {
  stale = false;
  private still = new Field(0, 0);
  private plan!: Plan;
  private tides = [new Tide(), new Tide()];
  private drips!: Drips;
  /** How far the blood has come through the pipe, 0 to 1, and how far the wheel is turned. */
  private came = 0;
  private turn = 0;
  private spin = 0;
  private painted = -1;
  private next = 3;

  fits({ width, height }: Field): boolean {
    return !this.stale && width === this.still.width && height === this.still.height;
  }

  build({ width, height }: Field, plan: Plan) {
    this.stale = false;
    this.plan = plan;
    const still = (this.still = new Field(width, height));
    this.cabinet(still);
    for (const box of [plan.upper, plan.lower]) tank(still, box);
    this.pipe(still);
    glow(still, plan.screen, 4);
    const { gap, upper } = plan;
    const drips: Drip[] = [];
    for (let x = 14, i = 0; x < width - 15; x += 6 + Math.floor(noise(i * 7 + 51) * 9), i++) {
      const free = x > gap[0] + 1 && x < gap[1] - 3;
      const most = free ? 4 + Math.floor(noise(i * 7 + 52) * (upper.top - 9)) : 1 + Math.floor(noise(i * 7 + 52) * 3);
      drips.push({ x, y: 3, long: most * noise(i * 7 + 53), most, wide: free && noise(i * 7 + 54) > 0.4 ? 3 : 2, pace: 1 + noise(i * 7 + 55) * 2, wait: 0, holds: !free });
    }
    this.drips = new Drips(drips, () => upper.top - 1);
  }

  paint(field: Field, seconds: number, now: Now, calm: boolean) {
    const step = this.painted < 0 ? 0 : Math.min(seconds - this.painted, 0.1);
    const first = this.painted < 0;
    this.painted = seconds;
    const [up, low] = this.tides;
    const wants = now.through;
    if (calm || first) {
      [up.at, up.speed, low.at, low.speed, this.came] = [now.upper, 0, now.lower, 0, wants ? 1 : 0];
      [this.turn, this.spin] = [now.turns * Math.PI, 0];
    } else {
      for (let part = 0; part < 2; part++) {
        up.move(now.upper, step / 2, now.runs);
        // Nothing arrives before it is through the pipe.
        low.move(wants && this.came < 1 && now.lower > low.at ? low.at : now.lower, step / 2, now.runs);
        this.spin += ((now.turns * Math.PI + (now.near ? 0.24 : 0) - this.turn) * 70 - this.spin * 9) * (step / 2);
        this.turn += this.spin * (step / 2);
      }
      this.came = Math.min(Math.max(this.came + (wants ? step : -step) / 0.3, 0), 1);
    }
    const clock = calm ? 0 : seconds;

    field.at.set(this.still.at);
    this.blood(field, this.plan.upper, up, clock, 4.4);
    this.blood(field, this.plan.lower, low, clock, now.full ? 6 + 0.5 * Math.sin(clock * 2) : 4.4);
    this.stream(field, clock, now.runs || low.speed > 0.03);
    this.wheel(field);
    if (now.alarm) glow(field, this.plan.screen, Math.sin(clock * 3) > 0 || calm ? 9 : 7);
    if (clock > this.next) {
      this.drips.bleed(1);
      this.next = clock + 3.4;
    }
    this.drips.paint(field, calm ? 0 : step);
    frame(field, this.still);
  }

  /** Black lacquer in a red frame. */
  private cabinet(still: Field) {
    const { width, height } = still;
    for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) still.dot(x, y, mix(0.1 + 1.5 * (y / height) ** 3, x, y));
  }

  /** From the foot of the upper tank to the lid of the lower one, past the wheel. */
  private pipe(still: Field) {
    const { middle, y, ends } = this.way();
    const { upper, lower } = this.plan;
    for (const [grown, ink] of [[1, 12], [0, 1]] as const) {
      still.rect(ends[0] - 2 - grown, y - 2 - grown, ends[1] - ends[0] + 5 + 2 * grown, 5 + 2 * grown, ink);
      still.rect(ends[0] - 2 - grown, upper.bottom, 5 + 2 * grown, y - upper.bottom + 1, ink);
      still.rect(ends[1] - 2 - grown, y, 5 + 2 * grown, lower.top - y, ink);
    }
    // The shade of the glass, and the rings that hold it.
    still.rect(ends[0] + 4, y + 3, ends[1] - ends[0] - 6, 1, 10);
    for (const [x, at] of [[ends[0], upper.bottom], [ends[1], lower.top - 2]]) {
      still.rect(x - 5, at, 11, 2, 7);
      still.rect(x - 5, at, 11, 1, 9);
      still.rect(x + 5, at, 1, 2, 5);
    }
    for (const side of [-1, 1]) {
      still.rect(middle + side * 13 - 1, y - 4, 3, 9, 7);
      still.rect(middle + side * 13 - 1, y - 4, 1, 9, 9);
      still.rect(middle + side * 13 - 1, y + 4, 3, 1, 5);
    }
  }

  private way() {
    const { upper, lower } = this.plan;
    const middle = Math.floor((upper.left + upper.right) / 2);
    return { middle, y: Math.floor((upper.bottom + lower.top) / 2), ends: [middle - REACH, middle + REACH] };
  }

  /** What is in the pipe, and what falls out of it. */
  private stream(field: Field, clock: number, falls: boolean) {
    if (this.came <= 0) return;
    const { y, ends } = this.way();
    const { upper, lower } = this.plan;
    const [down, across, on] = [y - upper.bottom, ends[1] - ends[0], lower.top - y];
    const reach = this.came * (down + across + on);
    const ink = (s: number, o: number) => (o === 0 ? 10 : o === 4 ? 6 : mix(7.6 + (falls ? 0.9 * Math.sin(s / 2.6 - clock * 15) : 0.3 * Math.sin(s / 7 - clock)), s, o));
    for (let o = 0; o < 5; o++) {
      for (let s = 0; s < down && s < reach; s++) field.dot(ends[0] - 2 + o, upper.bottom + s, ink(s, o));
      for (let s = 0; s <= across + 4 && down + s < reach + 4; s++) field.dot(ends[0] - 2 + s, y - 2 + o, ink(down + s, o));
      for (let s = 0; s < on && down + across + s < reach; s++) field.dot(ends[1] - 2 + o, y + s, ink(down + across + s, o));
    }
    // The rings go over it again.
    for (const [x, at] of [[ends[0], upper.bottom], [ends[1], lower.top - 2]]) for (let i = x - 5; i <= x + 5; i++) for (let k = at; k < at + 2; k++) field.dot(i, k, this.still.at[k * field.width + i]);
    if (!falls || this.came < 1) return;
    const from = lower.top + LID;
    const to = lower.bottom - LID - Math.round(this.tides[1].at * (lower.bottom - lower.top - 2 * LID - 2));
    for (let k = from; k < to; k++) {
      const wide = k - from < 2 ? 5 : 3;
      for (let i = 0; i < wide; i++) field.dot(ends[1] - (wide >> 1) + i, k, i === 0 ? 10 : i === wide - 1 ? 7 : noise(Math.floor(k - clock * 60) * 3 + i) > 0.7 ? 10 : 8);
    }
    for (let i = 0; i < 6; i++) {
      const fly = (clock * 2.4 + i / 6) % 1;
      field.dot(Math.round(ends[1] + (noise(i + Math.floor(clock * 2.4 + i / 6) * 9) - 0.5) * 18 * fly), Math.round(to - 1 - 5 * Math.sin(fly * Math.PI)), 9);
    }
  }

  private blood(field: Field, { left, top, right, bottom }: Box, tide: Tide, clock: number, foot: number) {
    const [from, to, roof, ground] = [left + 1, right - 1, top + LID, bottom - LID];
    const deep = Math.min(tide.at, 1.02) * (ground - roof - 2);
    if (deep < 0.4) return;
    const wild = 0.45 + Math.min(Math.abs(tide.speed) * 4, 2.4);
    for (let x = from; x < to; x++) {
      const back = Math.round(ground - deep - 1.2 + wild * Math.sin(x / 9 - clock * 1.4 + 2));
      const high = Math.round(ground - deep + wild * (Math.sin(x / 6.5 + clock * 2.1) + 0.45 * Math.sin(x / 2.9 - clock * 1.2)));
      for (let y = Math.max(back, roof); y < high; y++) field.dot(x, y, 5);
      for (let y = Math.max(high, roof); y < ground; y++) field.dot(x, y, y === high ? 10 : y === high + 1 ? 8 : mix(foot + (7.5 - foot) * Math.exp((high - y) / 9), x, y));
    }
    for (let i = 0; i < 7; i++) {
      const life = clock * (0.1 + 0.09 * noise(i + left)) + noise(i + 20);
      const up = (life % 1) * deep;
      if (up < deep - 3) field.dot(from + 3 + Math.floor(noise(Math.floor(life) * 31 + i) * (to - from - 6)), Math.round(ground - up), 9);
    }
    // The light on the glass lies over it, too.
    for (let y = Math.max(roof + 2, Math.round(ground - deep) + 1); y < ground - 2; y++) {
      field.dot(left + 2, y, 9);
      if (y % 7 > 1) field.dot(right - 3, y, 6);
    }
    marks(field, { left, top, right, bottom }, Math.round(ground - deep));
  }

  /** The wheel of the valve, with a sign in its hub that says what it does. The sign turns with it, an eighth at a time. */
  private wheel(field: Field) {
    const { middle, y } = this.way();
    const knobs = Array.from({ length: 6 }, (_, k) => [Math.round(9.4 * Math.cos(this.turn + (k * Math.PI) / 3)), Math.round(9.4 * Math.sin(this.turn + (k * Math.PI) / 3))]);
    for (const [a, b] of knobs) field.rect(middle + a - 2, y + b - 2, 5, 5, 0);
    const hub = (Math.round((this.turn * 4) / Math.PI) * Math.PI) / 4;
    const [cos, sin] = [Math.cos(hub), Math.sin(hub)];
    for (let b = -10; b <= 10; b++) {
      for (let a = -10; a <= 10; a++) {
        const far = Math.hypot(a, b);
        if (far > 9.6) continue;
        const light = (-a - b) / Math.max(far, 1);
        field.dot(middle + a, y + b, far > 8.7 ? 0 : far > 6.1 ? (light > 0.75 ? 10 : light > 0 ? 9 : light > -0.9 ? 8 : 6) : far > 5.4 ? 5 : 1);
        const [across, down] = [Math.round(a * cos + b * sin) + 4, Math.round(b * cos - a * sin) + 4];
        const sign = across >= 0 && across < TURN.width && down >= 0 && down < TURN.height ? TURN.at[down * TURN.width + across] : CLEAR;
        if (sign !== CLEAR) field.dot(middle + a, y + b, sign);
      }
    }
    for (const [a, b] of knobs) {
      field.rect(middle + a - 1, y + b - 1, 3, 3, 12);
      field.dot(middle + a - 1, y + b - 1, 13);
      field.rect(middle + a - 1, y + b + 1, 3, 1, 10);
    }
  }
}

/** A tank: metal above and below, and glass between. */
function tank(still: Field, box: Box) {
  const { left, top, right, bottom } = box;
  const wide = right - left;
  for (let y = top + LID; y < bottom - LID; y++) for (let x = left; x < right; x++) still.dot(x, y, mix(0.6 + 1.3 * ((y - top) / (bottom - top)) ** 2, x, y));
  for (const y of [top, bottom - LID]) {
    still.rect(left + 1, y, wide - 2, LID, 11);
    still.rect(left + 1, y, wide - 2, 1, 13);
    still.rect(left + 1, y + LID - 1, wide - 2, 1, 9);
    still.rect(left, y + 1, 1, 1, 12);
    still.rect(right - 1, y + 1, 1, 1, 10);
    for (let x = left + 5; x < right - 4; x += 12) still.dot(x, y + 1, 6);
  }
  still.rect(left, top + LID, 1, bottom - top - 2 * LID, 12);
  still.rect(right - 1, top + LID, 1, bottom - top - 2 * LID, 10);
  // Light on the glass.
  still.rect(left + 2, top + LID + 2, 1, bottom - top - 2 * LID - 4, 3);
  marks(still, box, bottom);
}

/** A mark for every quarter of a tank. Those in the blood are brighter. */
function marks(field: Field, { top, right, bottom }: Box, level: number) {
  const high = bottom - top - 2 * LID - 2;
  for (const part of [0.25, 0.5, 0.75]) {
    const y = Math.round(bottom - LID - part * high);
    field.rect(right - (part === 0.5 ? 6 : 4), y, part === 0.5 ? 5 : 3, 1, y > level ? 12 : 6);
  }
}

/** The frame and its corners, over everything that ran down behind them. */
function frame(field: Field, { width, height }: Field) {
  for (let x = 10; x < width - 10; x++) {
    field.dot(x, 0, 0);
    if (field.at[field.width + x] === 1 || field.at[field.width + x] === 0) field.dot(x, 1, 7);
    field.dot(x, height - 1, 0);
    field.dot(x, height - 2, 6);
    field.dot(x, height - 3, 8);
    field.dot(x, height - 4, 0);
  }
  for (let y = 10; y < height - 10; y++) {
    field.dot(0, y, 0);
    field.dot(1, y, 9);
    field.dot(2, y, 7);
    field.dot(3, y, 0);
    field.dot(width - 1, y, 0);
    field.dot(width - 2, y, 6);
    field.dot(width - 3, y, 8);
    field.dot(width - 4, y, 0);
  }
  const [a, b, c, d] = corners;
  field.lay(a, 0, 0);
  field.lay(b, width - b.width, 0);
  field.lay(c, 0, height - c.height);
  field.lay(d, width - d.width, height - d.height);
  // The scene behind the card shows at its corners.
  for (const [x, y] of [[0, 0], [1, 0], [0, 1]]) for (const [i, j] of [[x, y], [width - 1 - x, y], [x, height - 1 - y], [width - 1 - x, height - 1 - y]]) field.at[j * width + i] = 255;
}

/** The screen under the tanks: black, with a line around it that lights up when there is something to read. */
function glow(field: Field, { left, top, right, bottom }: Box, ink: number) {
  if (ink === 4) field.rect(left + 1, top + 1, right - left - 2, bottom - top - 2, 0);
  for (let x = left + 1; x < right - 1; x++) for (const y of [top, bottom - 1]) field.dot(x, y, ink);
  for (let y = top + 1; y < bottom - 1; y++) for (const x of [left, right - 1]) field.dot(x, y, ink);
}
