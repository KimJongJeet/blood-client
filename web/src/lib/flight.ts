// The night of one transaction: two towers stand in a lake of blood, and what was sent flies as a drop from the bowl of the
// one to the bowl of the other, before the moon. The more it was worth, the larger the drop. One that failed falls short.

import type { Place, Show } from "./panorama";
import { Field, mix, noise } from "./pixels";
import { castle, glints, hills, lake, moon } from "./scenery";

type Box = { left: number; top: number; wide: number; high: number };
/** What is painted into the frame of a tower. The picture of a coin is laid over it by the page. */
type Who = "wallet" | "program" | "coin" | null;

/** Seconds from bowl to bowl, and until the next one. */
const [AIR, ROUND] = [1.7, 2.7];
const [BOWL, DEEP] = [44, 14];
/** Droplets that follow the drop, and those of a splash. */
const [TRAIL, SPRAY] = [7, 16];

export class Flight implements Show {
  glow = 6.8;
  stale = false;
  width = 0;
  height = 0;
  /** The frames in the towers, and the stones with the names under them, for what the page lays over them. */
  frames: Box[] = [];
  stones: Box[] = [];
  built?: () => void;
  private radius = 4;
  private failed = false;
  private known = false;
  private left = 0;
  private right = 0;
  private rim = 0;
  private water = 0;
  private high = 0;
  private panes: [number, number, number][] = [];

  private who: [Who, Who] = [null, null];

  /** What flies: its worth in dollars, if anybody knows it, whether it arrived, and between whom. */
  send(worth: number | null, failed: boolean, from: Who, to: Who) {
    this.radius = 4.5 + Math.min(Math.max(Math.log10((worth ?? 0) + 1), 0), 6) * 1.1;
    this.failed = failed;
    this.known = true;
    this.who = [from, to];
    this.stale = true;
  }

  build(still: Field, { room, phone }: Place) {
    const { width, height } = still;
    [this.width, this.height] = [width, height];
    const side = phone ? 28 : 22;
    const stone = phone ? 23 : 15;
    const wide = phone ? 46 : 44;
    this.left = Math.round(phone ? 27 : room.left + 26);
    this.right = Math.round(phone ? width - 28 : room.right - 20);
    const [frame, slab] = [height - stone - side - 5, height - stone - side - 12];
    this.rim = slab - DEEP;
    this.water = height - (phone ? 40 : 30);
    const middle = Math.round((this.left + this.right) / 2);
    const r = phone ? 21 : 27;
    this.high = phone ? 50 : 56;
    moon(still, middle, this.rim - this.high + r - 9, r);
    hills(still, this.water - 5, 17, 71, 2, 5);
    this.panes = phone ? [] : castle(still, 26, this.water - 9, 0.82);
    hills(still, this.water + 1, 7, 19, 1, 3);
    lake(still, this.water);
    // The moon lies on the water.
    for (let y = this.water + 1; y < height; y++) {
      const half = (r * 0.7 * (1 - (y - this.water) / (height - this.water + 26))) | 0;
      for (let x = -half; x <= half; x++) if (noise(y * 131 + ((x + 64) >> 2) * 7) > 0.35 + 0.4 * (Math.abs(x) / half)) still.dot(middle + x, y, (y & 1) === 0 ? 10 : 8);
    }
    this.frames = [];
    this.stones = [];
    for (const [i, x] of [this.left, this.right].entries()) {
      this.tower(still, x, slab, wide, i === 0 ? 1 : -1);
      const box = { left: x - (side >> 1), top: frame, wide: side, high: side };
      still.rect(box.left - 2, box.top - 2, side + 4, side + 4, 0);
      still.rect(box.left - 2, box.top - 2, side + 4, 1, 12);
      still.rect(box.left - 2, box.top - 2, 1, side + 4, i ? 12 : 7);
      still.rect(box.left + side + 1, box.top - 2, 1, side + 4, i ? 7 : 12);
      still.rect(box.left - 2, box.top + side + 1, side + 4, 1, 7);
      if (this.who[i] === "wallet") purse(still, x, frame + (side >> 1));
      if (this.who[i] === "program") wheel(still, x, frame + (side >> 1));
      this.frames.push(box);
      this.stones.push({ left: x - (wide >> 1) - 4, top: height - stone, wide: wide + 8, high: stone });
    }
    this.built?.();
  }

  /** `lit` says on which side the moon stands. */
  private tower(still: Field, x: number, top: number, wide: number, lit: 1 | -1) {
    const { height } = still;
    const half = wide >> 1;
    const foot = this.stoneTop(height, wide);
    for (let y = top; y < height; y++) {
      const base = y >= foot;
      const out = half + (base ? 4 : y < top + 3 ? 3 : 0);
      const course = (y - top) >> 2;
      for (let k = -out; k <= out; k++) {
        const near = (k * lit + out) / (2 * out);
        const at = k + 64 + (course & 1) * 5;
        const joint = (y - top) % 4 === 3 || at % 10 === 0;
        let shade = 1 + near * 3.1 + (noise(Math.floor(at / 10) * 37 + course * 911 + lit) - 0.5) * 1.1;
        if (joint) shade -= 1.5;
        if (base) shade = 0.6 + near * 1.2;
        if (k * lit === out) shade = 11;
        else if (k * lit === out - 1) shade = 6;
        still.dot(x + k, y, mix(Math.max(shade, 0), x + k, y));
      }
    }
    still.rect(x - half - 3, top, wide + 7, 1, 11);
    still.rect(x - half - 3, top + 3, wide + 7, 1, 0);
    still.rect(x - half - 4, foot, wide + 9, 1, 8);
  }

  private stoneTop = (height: number, wide: number) => height - (wide === 46 ? 23 : 15);

  paint(field: Field, seconds: number) {
    const { left, right, rim, water, radius, failed } = this;
    for (const [i, [x, y, high]] of this.panes.entries()) if (noise(i * 31 + Math.floor(seconds * 0.4 + i)) > 0.3) field.rect(x, y, 1, high, 9);
    const half = this.stones[0].wide >> 1;
    for (const [from, to, many] of [[0, left - half, 16], [left + half + 1, right - half, 12], [right + half + 1, field.width, 3]]) if (to - from > 12) glints(field, water, seconds, from, to, many);
    const round = this.known ? seconds % ROUND : ROUND - 0.01;
    const since = round - AIR;
    const landing = since > 0 ? Math.exp(-since * 2.4) * Math.sin(since * 13) : 0;
    this.bowl(field, left, 1, true, seconds, round < 0.5 ? (0.5 - round) * 3 : 0);
    this.bowl(field, right, -1, !failed, seconds, failed ? 0 : landing * 2.4);
    if (!this.known) return;

    const middle = (left + right) / 2;
    const goal = failed ? middle + 5 : right;
    const fall = failed ? water + 8 : rim + 1;
    const rise = this.high + (failed ? -6 : 0);
    // Droplets behind, the large one last so that it lies above them.
    for (let i = TRAIL; i >= 0; i--) {
      const t = (round - i * 0.075) / AIR;
      if (t <= 0 || t >= 1) continue;
      const x = left + (goal - left) * t;
      const y = rim + 1 + (fall - rim - 1) * t * t - 4 * rise * t * (1 - t);
      const slope = 2 * (fall - rim - 1) * t - 4 * rise * (1 - 2 * t);
      if (i === 0) this.drop(field, x, y, Math.atan2(slope, goal - left), radius);
      else field.rect(Math.round(x + (noise(i * 9) - 0.5) * radius), Math.round(y + (noise(i * 9 + 1) - 0.5) * radius), i < 4 ? 2 : 1, i < 4 ? 2 : 1, i < 3 ? 8 : 7);
    }
    if (since > 0 && since < 1.1) {
      const strong = 0.7 + radius / 12;
      for (let i = 0; i < SPRAY; i++) {
        const x = goal + (noise(i * 3 + 40) - 0.5) * 62 * strong * since;
        const y = fall - (24 + noise(i * 3 + 41) * 34) * strong * since + 78 * since * since;
        if (y < fall + (failed ? 0 : 26)) field.rect(Math.round(x), Math.round(y), noise(i * 3 + 42) > 0.6 ? 2 : 1, noise(i * 3 + 42) > 0.6 ? 2 : 1, y < fall - 8 ? 10 : 8);
      }
      if (failed) for (const out of [since * 30, since * 30 - 9]) if (out > 0) field.rect(Math.round(goal - out), fall, Math.round(out * 2), 1, since < 0.6 ? 11 : 9);
    }
  }

  /** A bowl of stone, with blood in it that stands higher in the middle right after something fell in. */
  private bowl(field: Field, x: number, lit: 1 | -1, full: boolean, seconds: number, stir: number) {
    const { rim } = this;
    const half = BOWL >> 1;
    if (full) {
      for (let k = -half + 3; k <= half - 3; k++) {
        const wave = Math.sin(k * 0.45 + seconds * 3) * 0.5 + stir * Math.cos((k / half) * 4.6) * 1.3;
        const top = rim + 1 - Math.round(wave + 0.6);
        for (let y = top; y < rim + 5; y++) field.dot(x + k, y, y === top ? 11 : 8);
      }
    } else field.rect(x - half + 3, rim + 2, BOWL - 5, 3, 0);
    for (let j = 0; j < DEEP; j++) {
      const out = Math.round(j < 3 ? half - (j === 0 ? 0 : 1) : j > DEEP - 3 ? half * 0.42 + (j - DEEP + 3) * 2 : half * Math.sqrt(1 - ((j - 2) / (DEEP - 3)) ** 2) + 1);
      for (let k = -out; k <= out; k++) {
        if (j < 2 && Math.abs(k) < half - 2) continue;
        const near = (k * lit + out) / (2 * out);
        const shade = j === 2 ? 6 + near * 5 : 2.6 + near ** 2 * 4.8 - j * 0.14;
        field.dot(x + k, rim + j, k * lit === out ? 12 : mix(shade, x + k, rim + j));
      }
    }
  }

  /** A drop with its head to where it flies. */
  private drop(field: Field, x: number, y: number, angle: number, r: number) {
    const [c, s] = [Math.cos(angle), Math.sin(angle)];
    const [long, reach] = [r * 2.5, Math.ceil(r * 2.6) + 2];
    const [x0, y0] = [Math.round(x), Math.round(y)];
    for (let dy = -reach; dy <= reach; dy++) {
      for (let dx = -reach; dx <= reach; dx++) {
        const u = dx * c + dy * s;
        const v = dy * c - dx * s;
        const half = u >= 0 ? (u > r ? -1 : Math.sqrt(r * r - u * u)) : u < -long ? -1 : r * Math.cos((-u / long) * 1.5708) ** 1.6;
        const inside = half - Math.abs(v);
        if (inside < -1.2) continue;
        if (inside < 0) {
          field.dot(x0 + dx, y0 + dy, 2);
          continue;
        }
        // Light from above and from behind it.
        const light = (-dy - dx * 0.35) / r;
        const shine = Math.hypot(dx + r * 0.28, dy + r * 0.34);
        field.dot(x0 + dx, y0 + dy, shine < r * 0.2 ? 13 : inside < 1.1 && light > 0.35 ? 11 : mix(7.6 + light * 1.3, x0 + dx, y0 + dy));
      }
    }
  }
}

/** A purse, tied up: a wallet. */
function purse(still: Field, x: number, y: number) {
  for (let dy = -9; dy <= 9; dy++) {
    for (let dx = -9; dx <= 9; dx++) {
      const belly = dy > -4 ? Math.sqrt(Math.max(1 - ((dy - 2.5) / 7) ** 2, 0)) * 8.4 : dy === -4 ? 3 : 2.6 + (-4 - dy) * 0.8 + (dy === -9 ? -2 * Math.abs(Math.sin(dx)) : 0);
      if (Math.abs(dx) > belly) continue;
      const light = 7.4 - dx * 0.24 - (dy - 2) * 0.22;
      still.dot(x + dx, y + dy, dy === -4 ? 12 : dx < -belly + 1.2 ? 10 : mix(light, x + dx, y + dy));
    }
  }
  for (const [dx, dy, wide] of [[0, -1, 1], [-1, 0, 3], [-1, 1, 3], [-2, 2, 5], [-2, 3, 5], [-1, 4, 3]]) still.rect(x + dx, y + dy, wide, 1, 13);
}

/** A cogwheel: a program. */
function wheel(still: Field, x: number, y: number) {
  for (let dy = -10; dy <= 10; dy++) {
    for (let dx = -10; dx <= 10; dx++) {
      const far = Math.hypot(dx, dy);
      const out = Math.cos(Math.atan2(dy, dx) * 8) > 0 ? 9.8 : 7.2;
      if (far > out || far < 2.6) continue;
      still.dot(x + dx, y + dy, far < 3.8 ? 4 : far > out - 1.2 && dx + dy < 0 ? 12 : mix(7.6 - (dx + dy) * 0.18, x + dx, y + dy));
    }
  }
}
