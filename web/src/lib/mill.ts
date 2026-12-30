// The night of /replay: a mill that grinds blocks. They come down a wooden channel as lumps of blood, fall on the wheel and
// turn it. The bigger a block, the harder it pushes.

import type { Place, Show } from "./panorama";
import { type Field, mix, noise } from "./pixels";
import { glints, hills, lake, moon, tree } from "./scenery";

type Lump = { x: number; big: number };
type Spray = { x: number; y: number; fast: number; side: number };

const SPOKES = 8;
const PADDLES = 24;
/** Pixels a second at which a block runs down the channel. */
const RUN = 34;

export class Mill implements Show {
  glow = 5.4;
  stale = false;
  drops = 0;
  private x = 0;
  private y = 0;
  private r = 30;
  private pond = 0;
  private channel = 0;
  private turned = 0;
  private push = 0.35;
  private lumps: Lump[] = [];
  private spray: Spray[] = [];
  private panes: [x: number, y: number][] = [];
  private lit = 0;

  /** Blocks that were just run, each with its transactions as a part of a full one, 0 to 1. They come one after the other. */
  blocks(sizes: number[]) {
    let last = Math.min(...this.lumps.map(({ x }) => x), 0);
    for (const big of sizes) this.lumps.push({ x: (last -= 8 + 5 * big), big: Math.min(Math.max(big, 0.15), 1) });
    if (this.lumps.length > 60) this.lumps.splice(0, this.lumps.length - 60);
  }

  build(still: Field, { room, words, phone }: Place) {
    const [wide, high] = [room.right - room.left, room.bottom - room.top];
    this.r = Math.round(Math.min(high * 0.31, wide * 0.21));
    const { r } = this;
    this.pond = still.height - Math.round(phone ? 12 : 16);
    this.y = this.pond - r + 5;
    this.x = Math.round(room.left + wide * 0.36);
    // The channel passes under the words, never behind them.
    this.channel = Math.max(this.y - r - 7, words.bottom + 3);
    this.panes = [];

    moon(still, this.x - 2, this.y - Math.round(r * 0.35), Math.round(r * 1.16));
    hills(still, this.pond - 4, 13, 31, 2, 5);
    for (const [at, tall, seed] of [[room.right - 6, 44, 3], [room.left - 16, 34, 8]]) tree(still, Math.round(at), this.pond, tall, 5, seed);
    this.house(still, this.x + Math.round(r * 0.72), Math.round(r * 2.15), Math.round(r * 1.75));
    this.wood(still);
    lake(still, this.pond);
  }

  /** Dark planks, a steep roof, and windows that light up with every block. */
  private house(still: Field, left: number, wide: number, high: number) {
    const [foot, top] = [this.pond + 2, this.pond - high];
    for (let y = top; y < foot; y++) {
      for (let x = left; x < left + wide; x++) {
        const beam = y === top || (y - top) % 17 === 16 || (x - left) % 19 === 0 || x === left + wide - 1;
        still.dot(x, y, beam ? 1 : mix(3.2 - (x - left) / wide - (noise(Math.floor(y / 3) * 13 + Math.floor(x / 7)) > 0.7 ? 0.6 : 0), x, y, 0.8));
      }
    }
    still.rect(left, top, 1, foot - top, 8);
    const tall = Math.round(wide * 0.52);
    for (let j = -3; j < tall; j++) {
      const half = (wide / 2 + 5) * (1 - Math.max(j, 0) / tall);
      const [from, to] = [Math.round(left + wide / 2 - half), Math.round(left + wide / 2 + half)];
      for (let x = from; x <= to; x++) still.dot(x, top - j, (j + 30) % 4 === 0 ? 0 : (x + ((j + 30) >> 2) * 3) % 6 === 0 ? 0 : x < from + 2 ? 9 : mix(4.6 - (x - from) / Math.max(to - from, 1) * 3, x, top - j, 0.8));
    }
    // A chimney.
    still.rect(left + Math.round(wide * 0.72), top - tall + 2, 5, Math.round(tall * 0.6), 1);
    still.rect(left + Math.round(wide * 0.72), top - tall + 2, 1, Math.round(tall * 0.5), 6);
    still.rect(left + Math.round(wide * 0.72) - 1, top - tall + 1, 7, 2, 3);
    for (const [px, py] of [[0.42, 0.2], [0.68, 0.2], [0.42, 0.58], [0.68, 0.58]]) this.panes.push([left + Math.round(wide * px), top + Math.round(high * py)]);
    this.panes.push([left + Math.round(wide / 2) - 2, top - Math.round(tall * 0.42)]);
  }

  /** The channel on its stilts, from the left edge to the wheel. */
  private wood(still: Field) {
    const [end, y] = [this.x - 3, this.channel];
    for (let x = end - 9; x > -8; x -= 27) {
      for (const side of [-1, 1]) still.line(x, y + 4, x + side * 5, this.pond + 1, side < 0 ? 5 : 2);
      for (let at = y + 14; at < this.pond - 4; at += 15) still.line(x - 3, at, x + 3, at, 3);
    }
    still.rect(0, y + 1, end, 3, 3);
    still.rect(0, y + 4, end, 1, 1);
    for (let x = 0; x < end; x++) if (x % 9 === 0) still.rect(x, y - 1, 1, 5, 5);
  }

  paint(field: Field, seconds: number, step: number) {
    const { x: x0, y: y0, r, channel, pond } = this;
    this.lit = Math.max(this.lit - step * 1.6, 0);
    this.panes.forEach(([x, y], i) => {
      const warm = 8 + Math.round(3.4 * Math.max(this.lit, 0.25 + 0.2 * Math.sin(seconds * (1.4 + i * 0.3) + i)));
      field.rect(x, y, 5, 6, Math.min(warm, 12));
      field.rect(x + 2, y, 1, 6, 2);
      field.rect(x, y + 3, 5, 1, 2);
    });

    // What runs in the channel, and the blocks in it.
    for (let x = 0; x < x0 - 1; x++) {
      const wave = noise(Math.floor(x / 3 - seconds * RUN * 0.34) * 7);
      field.dot(x, channel, wave > 0.72 ? 10 : 8);
      field.dot(x, channel + 1, 7);
    }
    this.lumps = this.lumps.filter((lump) => {
      lump.x += RUN * step;
      const [wide, high] = [Math.round(5 + 7 * lump.big), Math.round(2 + 4 * lump.big)];
      if (lump.x > x0 - 2) {
        this.push = Math.min(this.push + 0.16 * lump.big, 1.5);
        this.lit = 1;
        for (let k = 0; k < 3; k++) this.spray.push({ x: x0 + 2, y: channel, fast: -14 - noise(this.spray.length * 7 + k + seconds) * 22, side: 6 + noise(k * 5 + seconds * 3) * 22 });
        return false;
      }
      for (let j = 0; j < high; j++) {
        const slim = Math.round(wide * Math.sqrt(1 - (j / high) ** 2));
        field.rect(Math.round(lump.x) - (slim >> 1), channel - j, slim, 1, j === high - 1 ? 12 : j > high / 2 ? 10 : 9);
      }
      return true;
    });

    this.push += (0.35 - this.push) * Math.min(step * 0.7, 1);
    this.turned += this.push * step;
    this.wheel(field, seconds);

    // It leaves the wheel at its foot, and rings run over the pond.
    for (let k = 0; k < 7; k++) {
      const t = (seconds * 1.7 + k / 7) % 1;
      field.rect(Math.round(x0 + r * 0.72 - t * 5 + noise(k * 11) * 6), Math.round(y0 + r * 0.7 + t * (pond - y0 - r * 0.7)), 1, 3, t > 0.8 ? 12 : 9);
    }
    glints(field, pond, seconds);
    for (let k = 0; k < 3; k++) {
      const t = (seconds * 0.55 + k / 3) % 1;
      const reach = 6 + t * r * 1.1;
      const ink = t < 0.35 ? 12 : t < 0.65 ? 10 : 8;
      field.rect(Math.round(x0 + r * 0.4 - reach), pond + 1, 3, 1, ink);
      field.rect(Math.round(x0 + r * 0.4 + reach), pond + 1, 3, 1, ink);
    }
    this.spray = this.spray.filter((drop) => {
      drop.fast += 95 * step;
      drop.y += drop.fast * step;
      drop.x += drop.side * step;
      if (drop.y > pond) return false;
      field.dot(Math.round(drop.x), Math.round(drop.y), 11);
      return true;
    });
  }

  /** Two rims, spokes and paddles. Those on the way down carry blood. */
  private wheel(field: Field, seconds: number) {
    const { x: x0, y: y0, r, turned, pond } = this;
    const ring = (radius: number, ink: number, lit: number) => {
      const around = Math.ceil(radius * 7);
      for (let k = 0; k < around; k++) {
        const angle = (k / around) * Math.PI * 2;
        const [x, y] = [Math.round(x0 + Math.cos(angle) * radius), Math.round(y0 + Math.sin(angle) * radius)];
        if (y <= pond) field.dot(x, y, Math.cos(angle + 2.4) > 0.35 ? lit : ink);
      }
    };
    for (let k = 0; k < SPOKES; k++) {
      const angle = turned + (k / SPOKES) * Math.PI * 2;
      const [dx, dy] = [Math.cos(angle), Math.sin(angle)];
      for (const side of [-1, 0, 1]) field.line(Math.round(x0 + dx * 4 - dy * side * 0.9), Math.round(y0 + dy * 4 + dx * side * 0.9), Math.round(x0 + dx * (r - 5) - dy * side * 0.9), Math.round(y0 + dy * (r - 5) + dx * side * 0.9), side < 0 ? 5 : 1);
    }
    for (let k = 0; k < PADDLES; k++) {
      const angle = turned + (k / PADDLES) * Math.PI * 2;
      const [dx, dy] = [Math.cos(angle), Math.sin(angle)];
      const down = Math.atan2(dy, dx);
      const full = down > -1.5 && down < 0.95;
      for (let t = r - 6; t <= r + 2; t++) {
        const [x, y] = [Math.round(x0 + dx * t), Math.round(y0 + dy * t)];
        if (y > pond) continue;
        field.dot(x, y, 1);
        field.dot(x, y + 1, 1);
        if (full && t > r - 5 && t < r + 1) {
          field.dot(x, y - 1, 9);
          field.dot(x, y - 2, noise(k * 3 + Math.floor(seconds * 9)) > 0.6 ? 11 : 9);
        }
      }
    }
    ring(r - 6, 1, 6);
    ring(r - 5, 1, 1);
    ring(r, 1, 8);
    ring(r + 1, 0, 1);
    for (let j = -4; j <= 4; j++) for (let i = -4; i <= 4; i++) if (i * i + j * j < 19) field.dot(x0 + i, y0 + j, i * i + j * j < 4 ? 10 : i + j < -2 ? 7 : 2);
  }
}
