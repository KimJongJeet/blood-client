// Heavy smoke in large pixels: heaps of balls that roll, grow and thin out, lit by the moon and by the fire they came from.

import { type Field, noise } from "./pixels";

const MANY = 200;
const LARGEST = 17;
const KINDS = 7;

/** The grid of `mix` from 0 to 1, written out here because this runs some ten thousand times a picture. */
export const GRID = Float32Array.from([0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5], (n) => (n + 0.5) / 16);

/** The pixels of a heap of balls that is about `r` large: where they are, and which way its surface looks there, in 1/64. */
function heap(r: number, seed: number): Int8Array {
  const balls: [x: number, y: number, z: number, r: number][] = [[0, 0, 0, r * 0.86]];
  for (let i = 0; i < (r > 4 ? 9 : 4); i++) {
    const turn = i * 2.4 + noise(seed + i) * 1.4;
    const out = r * (0.42 + 0.26 * noise(seed + i + 20));
    balls.push([Math.cos(turn) * out, Math.sin(turn) * out * 0.92, Math.sqrt(Math.max((r * 0.86) ** 2 - out * out, 0)) * 0.72, r * (0.32 + 0.2 * noise(seed + i + 40))]);
  }
  const pixels: number[] = [];
  for (let y = -r; y <= r; y++) {
    for (let x = -r; x <= r; x++) {
      let [near, nx, ny, nz] = [-Infinity, 0, 0, 0];
      for (const [cx, cy, cz, cr] of balls) {
        const [dx, dy] = [(x - cx) / (cr + 0.3), (y - cy) / (cr + 0.3)];
        const flat = dx * dx + dy * dy;
        if (flat > 1 || cz + Math.sqrt(1 - flat) * cr < near) continue;
        [near, nx, ny, nz] = [cz + Math.sqrt(1 - flat) * cr, dx, dy, Math.sqrt(1 - flat)];
      }
      if (near === -Infinity) continue;
      // A little of the round whole in every ball, so that the heap has a light and a dark side.
      const [wx, wy] = [x / r, y / r];
      const wz = Math.sqrt(Math.max(1 - wx * wx - wy * wy, 0));
      pixels.push(x, y, Math.round((nx * 0.62 + wx * 0.38) * 64), Math.round((ny * 0.62 + wy * 0.38) * 64), Math.round((nz * 0.62 + wz * 0.38) * 64));
    }
  }
  return Int8Array.from(pixels);
}
const HEAPS = Array.from({ length: (LARGEST + 1) * KINDS }, (_, i) => heap(Math.max(Math.floor(i / KINDS), 1), i * 61 + 7));

/** What shines on the smoke: the moon, and a fire. `dim` is how much of the light is left at a place, for smoke behind words. */
export type Light = { moon: { x: number; y: number }; fire: { x: number; y: number; power: number }; dim(x: number): number };

export class Smoke {
  private readonly x = new Float32Array(MANY);
  private readonly y = new Float32Array(MANY);
  private readonly dx = new Float32Array(MANY);
  private readonly dy = new Float32Array(MANY);
  private readonly r = new Float32Array(MANY);
  private readonly grow = new Float32Array(MANY);
  private readonly age = new Float32Array(MANY);
  private readonly life = new Float32Array(MANY);
  private readonly heat = new Float32Array(MANY);
  private readonly front = new Uint8Array(MANY);
  private at = 0;

  /** A new heap. It is `heat` bright at first, and grows by `grow` pixels in its first second. */
  puff(x: number, y: number, dx: number, dy: number, r: number, grow: number, life: number, heat: number, front: boolean) {
    const i = this.at;
    this.at = (i + 1) % MANY;
    this.x[i] = x;
    this.y[i] = y;
    this.dx[i] = dx;
    this.dy[i] = dy;
    this.r[i] = r;
    this.grow[i] = grow;
    this.age[i] = 0;
    this.life[i] = life;
    this.heat[i] = heat;
    this.front[i] = front ? 1 : 0;
  }

  /** Lets it roll on. It lies on `ground` and does not sink into it. */
  roll(step: number, ground: number) {
    const slower = Math.exp(-1.05 * step);
    for (let i = 0; i < MANY; i++) {
      if (this.age[i] >= this.life[i]) continue;
      this.age[i] += step;
      this.x[i] += this.dx[i] * step;
      this.y[i] += this.dy[i] * step;
      this.dx[i] *= slower;
      this.dy[i] *= slower;
      this.r[i] = Math.min(this.r[i] + this.grow[i] * step, LARGEST);
      this.grow[i] *= slower;
      const lowest = ground - this.r[i] * 0.4;
      if (this.y[i] > lowest) this.y[i] = lowest;
    }
  }

  /** Paints the half of it that is in `front`, or the other one. The oldest lies behind. */
  paint(field: Field, front: boolean, { moon, fire, dim }: Light) {
    const { width, height, at } = field;
    const half = front ? 1 : 0;
    for (let k = 0; k < MANY; k++) {
      const i = (this.at + k) % MANY;
      const t = this.age[i] / this.life[i];
      if (!(t < 1) || this.front[i] !== half) continue;
      const x0 = Math.round(this.x[i]);
      const y0 = Math.round(this.y[i]);
      const r = Math.min(Math.max(Math.round(this.r[i]), 1), LARGEST);
      if (x0 + r < 0 || x0 - r >= width) continue;
      // The light of both, as one arrow.
      const fx = fire.x - this.x[i];
      const fy = fire.y - this.y[i];
      const far = Math.max(Math.hypot(fx, fy), 1);
      const glow = 5 * fire.power * Math.exp(-far / 48);
      const mx = moon.x - this.x[i];
      const my = moon.y - this.y[i];
      const away = Math.max(Math.hypot(mx, my), 1);
      const pale = 2.2 + 2.6 * Math.exp(-away / 80);
      const ax = ((glow * fx) / far + (pale * mx) / away) / 64;
      const ay = ((glow * fy) / far + (pale * my) / away - 1) / 64;
      const az = 1.3 / 64;
      const cold = Math.min(this.age[i] / 1.3, 1);
      const left = dim(x0);
      const base = (this.heat[i] * (1 - cold) + (front ? 3.6 : 2.6) * cold + glow * 0.4 - 1) * left + 1.5 - 0.375;
      const thin = t > 0.5 ? 2 - t * 2 : 1;
      const pixels = HEAPS[r * KINDS + (i % KINDS)];
      for (let p = 0; p < pixels.length; p += 5) {
        const x = x0 + pixels[p];
        const y = y0 + pixels[p + 1];
        if (x < 0 || x >= width || y < 0 || y >= height) continue;
        const cell = GRID[((y & 3) << 2) | (x & 3)];
        if (cell > thin) continue;
        const shade = base + (ax * pixels[p + 2] + ay * pixels[p + 3] + az * pixels[p + 4]) * left + cell * 0.75;
        at[y * width + x] = shade < 1 ? 1 : shade > 12 ? 12 : shade;
      }
    }
  }
}
