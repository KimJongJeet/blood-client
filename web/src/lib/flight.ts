// The night of one transaction: two towers stand in a lake of blood, and what was sent flies as a drop from the bowl of the
// one to the bowl of the other, before the moon. The more it was worth, the larger the drop. One that failed falls short.

import type { Place, Show } from "./panorama";
import { Field, mix, noise } from "./pixels";
import { castle, glints, hills, lake, moon } from "./scenery";
import { bowl, drop, measures, type Standing, tower } from "./towers";

/** What is painted into the frame of a tower. The picture of a coin is laid over it by the page. */
type Who = "wallet" | "program" | "coin" | null;

/** Seconds from bowl to bowl, and until the next one. */
const [AIR, ROUND] = [1.7, 2.7];
/** Droplets that follow the drop, and those of a splash. */
const [TRAIL, SPRAY] = [7, 16];

export class Flight implements Show {
  glow = 6.8;
  stale = false;
  /** The towers, for what the page lays over them. */
  towers: Standing[] = [];
  built?: (width: number, height: number) => void;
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
    this.left = Math.round(phone ? 27 : room.left + 26);
    this.right = Math.round(phone ? width - 28 : room.right - 20);
    this.rim = measures(height, phone).rim;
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
    this.towers = [this.left, this.right].map((x, i) => {
      const standing = tower(still, x, height, phone, i ? -1 : 1);
      const middle = standing.frame.top + (standing.frame.high >> 1);
      if (this.who[i] === "wallet") purse(still, x, middle);
      if (this.who[i] === "program") wheel(still, x, middle);
      return standing;
    });
    this.built?.(width, height);
  }

  paint(field: Field, seconds: number) {
    const { left, right, rim, water, radius, failed } = this;
    for (const [i, [x, y, high]] of this.panes.entries()) if (noise(i * 31 + Math.floor(seconds * 0.4 + i)) > 0.3) field.rect(x, y, 1, high, 9);
    const half = this.towers[0].stone.wide >> 1;
    for (const [from, to, many] of [[0, left - half, 16], [left + half + 1, right - half, 12], [right + half + 1, field.width, 3]]) if (to - from > 12) glints(field, water, seconds, from, to, many);
    const round = this.known ? seconds % ROUND : ROUND - 0.01;
    const since = round - AIR;
    const landing = since > 0 ? Math.exp(-since * 2.4) * Math.sin(since * 13) : 0;
    bowl(field, left, rim, 1, true, seconds, round < 0.5 ? (0.5 - round) * 3 : 0);
    bowl(field, right, rim, -1, !failed, seconds, failed ? 0 : landing * 2.4);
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
      if (i === 0) drop(field, x, y, Math.atan2(slope, goal - left), radius);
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
