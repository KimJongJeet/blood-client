// The wall of /rpc: a drop for every method of our RPC. They hang from pipes, swell under the pointer, and the one that is
// chosen turns to bone. One that is clicked falls, and another grows in its place. While somebody looks for a method, only what
// fits is lit.

import { Field } from "./pixels";

/** Pixels of the picture for a drop and what is free around it, and CSS pixels for each of them. */
export const CELL = { wide: 20, high: 22, dot: 3 };
const GRAVITY = 260;
const SIZES = [3, 5, 7, 9, 11, 13];
/** Inks of a drop: its light, body and shade, for one at rest, under the pointer or found, chosen, and one that does not fit. */
const TINTS = [[10, 8, 7, 6], [12, 9, 8, 7], [13, 12, 11, 10], [5, 4, 3, 3]];

const shapes = new Map<number, Field>();
/** A drop as wide as this, straight on. */
function drop(wide: number, tint: number): Field {
  const key = wide * 4 + tint;
  const known = shapes.get(key);
  if (known) return known;
  const high = Math.round(wide * 1.36);
  const field = new Field(wide, high);
  const [light, body, shade, rim] = TINTS[tint];
  const middle = (wide - 1) / 2;
  for (let y = 0; y < high; y++) {
    const t = (y + 0.5) / high;
    const half = middle * (t < 0.6 ? (t / 0.6) ** 1.45 : Math.sqrt(Math.max(1 - ((t - 0.6) / 0.42) ** 2, 0))) + 0.4;
    for (let x = 0; x < wide; x++) {
      const u = (x - middle) / Math.max(half, 0.5);
      if (Math.abs(x - middle) > half) continue;
      const lit = wide > 6 && t > 0.44 && t < 0.72 && u > -0.72 && u < -0.32;
      field.dot(x, y, lit ? light : u > 0.52 || t > 0.9 ? (t > 0.9 && wide > 8 ? rim : shade) : body);
    }
  }
  shapes.set(key, field);
  return field;
}

export class Wall {
  chosen = 0;
  over: number | null = null;
  /** Those that fit what is typed. */
  found: number[] | null = null;
  private grown: number[] = [];
  private falls: { x: number; y: number; fast: number; tint: number }[] = [];
  private splashes: { x: number; age: number }[] = [];
  private painted = 0;

  constructor(private readonly count: number) {
    this.grown = Array.from({ length: count }, (_, i) => -0.6 - ((i * 7) % 11) * 0.05);
  }

  /** Lets the drop of this method go. */
  release(i: number) {
    this.falls.push({ x: i, y: -1, fast: 20, tint: 2 });
    this.grown[i] = -0.25;
  }

  paint(field: Field, seconds: number) {
    const step = Math.min(Math.max(seconds - this.painted, 0), 0.1);
    this.painted = seconds;
    const lying = field.height < 5 * CELL.high;
    const across = Math.max(Math.floor(field.width / CELL.wide), 1);
    const down = Math.ceil(this.count / across);
    const spot = (i: number): [number, number] => (lying ? [Math.floor(i / 4) * CELL.wide, (i % 4) * CELL.high] : [(i % across) * CELL.wide, Math.floor(i / across) * CELL.high]);

    for (let row = 0; row < (lying ? 4 : down); row++) {
      const y = row * CELL.high + 1;
      for (let x = 0; x < field.width; x++) {
        field.dot(x, y, 7);
        field.dot(x, y + 1, (x + row * 5) % CELL.wide === 10 ? 8 : 5);
      }
      // Blood on its way through the pipe.
      for (let k = 0; k < 3; k++) field.rect(Math.floor((seconds * (14 + row * 2) + k * (field.width / 3) + row * 31) % field.width), y, 4, 1, 9);
    }
    for (let i = 0; i < this.count; i++) {
      this.grown[i] = Math.min(this.grown[i] + step * 1.1, 1);
      if (this.grown[i] <= 0) continue;
      const tint = this.found ? (i === this.over ? 2 : this.found.includes(i) ? 1 : 3) : i === this.chosen ? 2 : i === this.over ? 1 : 0;
      const breath = 0.9 + 0.1 * Math.sin(seconds * 1.3 + i * 1.7);
      const size = tint === 3 ? 2 : tint ? 5 : Math.min(Math.floor(this.grown[i] * breath * 4.9), 4);
      const shape = drop(SIZES[size], tint);
      const [x, y] = spot(i);
      field.lay(shape, x + ((CELL.wide - shape.width) >> 1), y + 3);
    }
    this.falls = this.falls.filter((fall) => {
      const [x, y] = spot(fall.x);
      if (fall.y < 0) fall.y = y + 6;
      fall.fast += GRAVITY * step;
      fall.y += fall.fast * step;
      if (fall.y > field.height - 6) {
        this.splashes.push({ x: x + CELL.wide / 2, age: 0 });
        return false;
      }
      const shape = drop(9, fall.tint);
      field.lay(shape, x + ((CELL.wide - shape.width) >> 1), Math.round(fall.y));
      return true;
    });
    this.splashes = this.splashes.filter((splash) => {
      splash.age += step;
      const far = Math.round(splash.age * 26);
      for (const side of [-1, 1]) field.rect(splash.x + side * far, field.height - 2 - Math.round(Math.sin(Math.min(splash.age * 6, Math.PI)) * 5), 2, 1, 11);
      return splash.age < 0.5;
    });
  }
}
