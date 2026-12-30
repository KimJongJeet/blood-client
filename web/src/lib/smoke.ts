// Heavy smoke in large pixels: balls that roll, grow and thin out, each lit by the moon and by the fire it came from.

import { type Field, mix } from "./pixels";

const MANY = 220;
const LARGEST = 18;

/** For every radius the pixels of a ball: where they are, and which way its surface looks there, in 1/64. */
const BALLS = Array.from({ length: LARGEST + 1 }, (_, r) => {
  const pixels: number[] = [];
  for (let y = -r; y <= r; y++) {
    for (let x = -r; x <= r; x++) {
      const far = (x * x + y * y) / ((r + 0.4) * (r + 0.4));
      if (far <= 1) pixels.push(x, y, Math.round((x / (r + 0.4)) * 64), Math.round((y / (r + 0.4)) * 64), Math.round(Math.sqrt(1 - far) * 64));
    }
  }
  return Int8Array.from(pixels);
});

/** What shines on the smoke: the moon from above, and a fire. `most` caps how bright it may get at a place. */
export type Light = { moon: { x: number; y: number }; fire: { x: number; y: number; power: number }; most(x: number): number };

export class Smoke {
  private readonly x = new Float32Array(MANY);
  private readonly y = new Float32Array(MANY);
  private readonly dx = new Float32Array(MANY);
  private readonly dy = new Float32Array(MANY);
  private readonly r = new Float32Array(MANY);
  private readonly grow = new Float32Array(MANY);
  private readonly age = new Float32Array(MANY).fill(1);
  private readonly life = new Float32Array(MANY);
  private readonly heat = new Float32Array(MANY);
  private readonly front = new Uint8Array(MANY);
  private at = 0;

  /** A new ball. It is `heat` bright at first, and grows by `grow` pixels a second at first. */
  puff(x: number, y: number, dx: number, dy: number, r: number, grow: number, life: number, heat: number, front: boolean) {
    const i = this.at;
    this.at = (i + 1) % MANY;
    [this.x[i], this.y[i], this.dx[i], this.dy[i], this.r[i], this.grow[i], this.age[i], this.life[i], this.heat[i], this.front[i]] = [x, y, dx, dy, r, grow, 0, life, heat, front ? 1 : 0];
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
      if (this.y[i] > ground - this.r[i] * 0.4) this.y[i] = ground - this.r[i] * 0.4;
    }
  }

  /** Paints the half of it that is in `front`, or the other one. The oldest lies behind. */
  paint(field: Field, front: boolean, light: Light) {
    for (let k = 0; k < MANY; k++) {
      const i = (this.at + k) % MANY;
      const t = this.age[i] / this.life[i];
      if (t >= 1 || (this.front[i] === 1) !== front) continue;
      const [x0, y0] = [Math.round(this.x[i]), Math.round(this.y[i])];
      const ball = BALLS[Math.max(Math.round(this.r[i]), 1)];
      const cold = Math.min(this.age[i] / 1.5, 1);
      const [fx, fy] = [light.fire.x - this.x[i], light.fire.y - this.y[i]];
      const far = Math.max(Math.hypot(fx, fy), 1);
      const glow = 5.2 * light.fire.power * Math.exp(-far / 52);
      const [mx, my] = [light.moon.x - this.x[i], light.moon.y - this.y[i]];
      const away = Math.max(Math.hypot(mx, my), 1);
      const pale = 1.6 + 2.6 * Math.exp(-away / 90);
      // The light from both, as one arrow.
      const ax = (glow * fx) / far + (pale * mx) / away;
      const ay = (glow * fy) / far + (pale * my) / away - 0.8;
      const az = 1.1;
      const base = this.heat[i] * (1 - cold) + (front ? 4.1 : 3) * cold + glow * 0.45;
      const most = light.most(x0);
      const thin = t > 0.55 ? 1 - (t - 0.55) / 0.45 : 1;
      for (let p = 0; p < ball.length; p += 5) {
        const [x, y] = [x0 + ball[p], y0 + ball[p + 1]];
        if (x < 0 || x >= field.width || y < 0 || y >= field.height) continue;
        if (thin < 1 && !mix(thin, x, y, 1)) continue;
        const shade = base + (ax * ball[p + 2] + ay * ball[p + 3] + az * ball[p + 4]) / 64;
        field.at[y * field.width + x] = mix(Math.min(Math.max(shade, 1), most), x, y);
      }
    }
  }
}
