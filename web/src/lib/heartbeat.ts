// The night of the pulse page: a heart hangs by its vessels and beats once a second, as hard as that second had packets.
// Every beat stays as a peak along the lake below, the newest at the right.

import type { Place, Show } from "./panorama";
import { Field, mix, noise } from "./pixels";
import { glints, lake } from "./scenery";

/** Pixels from one beat to the next. */
const WIDE = 30;
/** Sizes of the heart, from rest to its hardest stroke, and how much larger the last one is. */
const SIZES = 7;
const SWELL = 0.13;
/** Pixels a second, every second. */
const GRAVITY = 210;
/** When in a beat a drop leaves the tip of the heart. */
const LETS_GO = 0.44;

const bump = (u: number, at: number, width: number) => Math.exp(-(((u - at) / width) ** 2));
/** One beat over 0..1, the way a monitor draws it. Its peak is 1 high. */
const peak = (u: number) => 0.14 * bump(u, 0.16, 0.05) - 0.08 * bump(u, 0.3, 0.02) + bump(u, 0.38, 0.034) - 0.16 * bump(u, 0.46, 0.022) + 0.24 * bump(u, 0.68, 0.075);
/** How hard the heart squeezes at that moment, 0 to 1. */
const squeeze = (u: number) => bump(u, 0.4, 0.06) + 0.45 * bump(u, 0.62, 0.07);

const inside = (u: number, v: number) => (u * u + v * v - 1) ** 3 - u * u * v ** 3 <= 0;
/** The vessels that lie on the heart: from where, by which way and to where they bend, in parts of its size from its middle. */
const OVER: [number, number][][] = [
  [[0.04, 0.78], [0.26, 0.2], [0.06, -0.74]],
  [[0.15, 0.34], [-0.2, 0.34], [-0.42, -0.02]],
  [[0.17, 0.02], [-0.06, -0.02], [-0.2, -0.36]],
  [[0.15, 0.3], [0.42, 0.44], [0.78, 0.2]],
  [[0.17, -0.04], [0.36, 0.06], [0.52, -0.22]],
];
/** Those it hangs by: where they leave it, how far they lean on their way up, how thick they are, and which way they run. */
const VESSELS: [at: number, lean: number, thick: number, way: 1 | -1][] = [[-0.5, -0.34, 5, 1], [0.02, 0.1, 7, -1], [0.52, 0.42, 5, 1]];

/** A heart of `r` pixels, lit from the upper left. */
function heart(r: number): Field {
  const [middle, level] = [Math.ceil(r * 1.18), Math.ceil(r * 1.22)];
  const field = new Field(middle * 2 + 1, level + Math.ceil(r * 1.04));
  const has = (x: number, y: number) => inside((x - middle) / r, (level - y) / r);
  for (let y = 0; y < field.height; y++) {
    for (let x = 0; x < field.width; x++) {
      if (!has(x, y)) continue;
      const [u, v] = [(x - middle) / r, (level - y) / r];
      // Two halves, each as round as a ball that is drawn out downwards, and a light from the upper left. The right one lies
      // half in the shadow of the left one, and the lake shines on it from below.
      const [left, down] = [u < 0.02 + 0.1 * (0.9 - v), v < 0.42];
      const [a, b] = [(u - (left ? -0.46 : 0.5)) / 0.72, (v - 0.42) / (down ? 1.5 : 0.72)];
      const lit = -0.55 * a + 0.6 * b + 0.58 * Math.sqrt(Math.max(1 - a * a - b * b, 0));
      const shade = 6 + (left ? 5 : 3.1) * Math.max(lit, 0) ** 1.4 - (left ? 0 : 0.5);
      const rim = !has(x + 1, y) || !has(x, y + 1) ? 8.4 : !has(x - 1, y) || !has(x, y - 1) ? 10.4 : 0;
      field.dot(x, y, mix(rim || shade, x, y, rim ? 0.4 : 0.9));
    }
  }
  for (const [from, by, to] of OVER) {
    const thick = from[1] > 0.5 ? 2 : 1;
    for (let k = 0; k <= r * 2; k++) {
      const t = k / (r * 2);
      const [u, v] = [0, 1].map((i) => (1 - t) ** 2 * from[i] + 2 * t * (1 - t) * by[i] + t * t * to[i]);
      const [x, y] = [Math.round(middle + u * r), Math.round(level - v * r)];
      field.rect(x, y, thick, 1, 6);
      if (t < 0.9) field.dot(x - 1, y, 10);
    }
  }
  // The shine on its left half.
  const shine = Math.max(Math.round(r * 0.1), 2);
  field.rect(Math.round(middle - r * 0.78), Math.round(level - r * 0.86), shine * 2, shine, 13);
  field.rect(Math.round(middle - r * 0.88), Math.round(level - r * 0.7), shine, shine * 2, 12);
  return field;
}

export class Heartbeat implements Show {
  glow = 3.6;
  private rate: number[] = [];
  /** Seconds heard of so far, when the last came, and how far the picture is among them. */
  private heard = 0;
  private came = -1;
  private at = 0;
  private hearts: Field[] = [];
  private tall!: Int16Array;
  private vessels: { xs: Int16Array; foot: number; way: 1 | -1 }[] = [];
  private words = { right: 0, bottom: 0 };
  private x = 0;
  private y = 0;
  private r = 0;
  private base = 0;
  private high = 0;
  private run = 0;

  /** The packets of the last seconds, the newest last, and how many of them are new. */
  hear(rate: number[], fresh: number) {
    this.rate = rate;
    this.heard += fresh;
    this.came = -1;
  }

  build(still: Field, { room, words, phone }: Place) {
    const { width, height } = still;
    this.words = words;
    this.base = Math.round(height * (phone ? 0.87 : 0.8));
    const top = phone ? room.top + 14 : 20;
    this.r = Math.floor(Math.min((this.base - 13 - top) / 2.16, (room.right - room.left) * 0.29));
    this.x = Math.round((room.left + room.right) / 2);
    this.y = Math.round(this.base - 13 - this.r);
    this.high = Math.round(Math.min(this.base * 0.36, this.base - words.bottom - 5));
    this.tall = new Int16Array(width);
    this.hearts = Array.from({ length: SIZES }, (_, i) => heart(this.r * (1 + (SWELL * i) / (SIZES - 1))));

    // The heart shines into the night.
    for (let y = 0; y < this.base; y++) {
      for (let x = 0; x < width; x++) {
        const far = Math.max(Math.hypot(x - this.x, (y - this.y + this.r * 0.2) * 1.05) - this.r, 0) / this.r;
        const shade = 5.4 * Math.exp(-far / 0.42) + 1.7 * Math.exp(-far / 1.5);
        if (shade > 0.4) still.dot(x, y, mix(Math.max(shade, still.at[y * width + x]), x, y));
      }
    }
    lake(still, this.base);
    this.vessels = VESSELS.map(([at, lean, thick, way]) => this.hang(still, at, lean, thick, way, phone));
  }

  /** A vessel from the upper edge down into the heart. Behind the words it lies in the dark. */
  private hang(still: Field, at: number, lean: number, thick: number, way: 1 | -1, phone: boolean) {
    const foot = Math.round(this.y - this.r * 0.72);
    const xs = new Int16Array(foot);
    const wide = phone ? Math.max(thick - 2, 3) : thick;
    for (let y = 0; y < foot; y++) {
      const up = 1 - y / foot;
      const x = Math.round(this.x + this.r * (at + lean * up * up * 1.6) + Math.sin(y / 9 + at * 7) * up * 2.4);
      xs[y] = x;
      const dark = y < this.words.bottom + 2 && x - wide < this.words.right + 3;
      for (let k = 0; k < wide; k++) still.dot(x - (wide >> 1) + k, y, dark ? (k ? 2 : 3) : k === 0 ? 9 : k === wide - 1 ? 5 : k === 1 ? 8 : 7);
    }
    return { xs, foot, way };
  }

  paint(field: Field, seconds: number, step: number) {
    const { width } = field;
    if (this.came < 0) this.came = seconds;
    // A second behind the newest beat, so that the hills never have to wait for the next one.
    const due = this.heard - 1 + Math.min(seconds - this.came, 1.5);
    if (Math.abs(due - this.at) > 3) this.at = due;
    this.at += step * (1 + Math.max(Math.min(due - this.at, 0.5), -0.5) * 0.5);
    const u = this.at - Math.floor(this.at);
    const most = Math.max(...this.rate, 1);
    const hard = this.force(Math.floor(this.at), most);

    this.wave(field, u);
    this.hills(field, width, most, seconds);
    this.pump(field, u, hard, step);
    glints(field, this.base, seconds);
  }

  /** How hard the beat of that second was, 0 to 1. */
  private force(second: number, most: number) {
    const behind = Math.max(this.heard - 1 - second, 0);
    return (this.rate[this.rate.length - 1 - behind] ?? 0) / most;
  }

  private hills(field: Field, width: number, most: number, seconds: number) {
    const { base, high, tall } = this;
    for (let x = 0; x < width; x++) {
      const t = this.at - (width - 1 - x) / WIDE;
      const second = Math.floor(t);
      tall[x] = Math.round(peak(t - second) * high * this.force(second, most));
    }
    for (let x = 0; x < width; x++) {
      const now = tall[x];
      for (let y = base - now + 1; y < base; y++) field.dot(x, y, mix(5.8 - (3.6 * (y - base + now)) / Math.max(now, 1), x, y));
      const before = x ? tall[x - 1] : now;
      const [from, to] = [Math.min(base - now, base - before), Math.max(base - now, base - before)];
      const ink = x > width - WIDE ? 12 : x > width - WIDE * 3 ? 10 : 9;
      field.rect(x, from, 1, Math.max(to - from, 1) + 1, ink);
    }
    // They lie upside down in the lake.
    const deep = Math.min(Math.round(high * 0.5), field.height - base - 3);
    for (let d = 3; d < deep; d++) {
      const sway = Math.round(Math.sin(d * 0.9 + seconds * 2.3) * 1.4);
      for (let x = 0; x < width; x++) if ((tall[x + sway] ?? 0) * 0.5 > d && (x + d) % 2) field.dot(x, base + d, 9);
    }
  }

  /** A ring runs out into the night from every stroke. */
  private wave(field: Field, u: number) {
    const age = u - 0.4;
    if (age < 0) return;
    const far = this.r * (1.25 + age * 3.4);
    const dots = Math.round(far * 5);
    for (let i = 0; i < dots; i++) {
      if (noise(i + Math.floor(this.at) * 613) < age * 1.7) continue;
      const turn = (i / dots) * Math.PI * 2;
      const [x, y] = [Math.round(this.x + Math.cos(turn) * far), Math.round(this.y - this.r * 0.2 + Math.sin(turn) * far)];
      if (y < this.base && (x > this.words.right + 3 || y > this.words.bottom + 3)) field.dot(x, y, age < 0.2 ? 7 : 5);
    }
  }

  private pump(field: Field, u: number, hard: number, step: number) {
    const stroke = squeeze(u) * (0.35 + 0.65 * hard);
    this.run += step * (10 + 70 * stroke);
    for (const { xs, foot, way } of this.vessels) {
      for (let y = Math.floor(way > 0 ? this.run % 11 : 11 - (this.run % 11)); y < foot; y += 11) {
        if (y < this.words.bottom + 2 && xs[y] < this.words.right + 8) continue;
        field.rect(xs[y] - 1, y, 2, 3, 11);
      }
    }
    const now = this.hearts[Math.min(Math.round(stroke * (SIZES - 1)), SIZES - 1)];
    const scale = now.width / this.hearts[0].width;
    field.lay(now, this.x - (now.width >> 1), Math.round(this.y - this.r * 1.22 * scale));
    this.drop(field, u - LETS_GO);
    this.drop(field, u + 1 - LETS_GO);
  }

  /** What falls from its tip, and the ring it leaves in the lake. */
  private drop(field: Field, age: number) {
    if (age < 0) return;
    const tip = this.y + this.r;
    const y = tip + 0.5 * GRAVITY * age * age;
    if (y < this.base) {
      field.rect(this.x - 1, Math.round(y) - 1, 3, 4, 9);
      field.dot(this.x, Math.round(y) - 2, 9);
      field.dot(this.x - 1, Math.round(y), 12);
      return;
    }
    const since = age - Math.sqrt((2 * (this.base - tip)) / GRAVITY);
    const wide = 3 + since * 34;
    if (wide > 24) return;
    for (let x = -wide; x <= wide; x++) {
      const side = Math.sqrt(Math.max(1 - (x / wide) ** 2, 0)) * wide * 0.22;
      const at = this.base + 5;
      field.dot(Math.round(this.x + x), Math.round(at - side), 11);
      field.dot(Math.round(this.x + x), Math.round(at + side), 10);
    }
  }
}
