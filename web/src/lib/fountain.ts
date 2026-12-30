// The night of /pools: a fountain under the moon. Two streams, one for each token, fall into the same basin and are
// blood of one pool from there on.

import type { Place, Show } from "./panorama";
import { type Field, mix, noise } from "./pixels";
import { hills, moon, tree } from "./scenery";

type Ring = { x: number; age: number };
type Spray = { x: number; y: number; fast: number; side: number };

/** Half the width of the basin and of the bowl above it, and how high the bowl stands, for a fountain of size 1. */
const BASIN = 46;
const BOWL = 20;
const STAND = 38;

/** A round block of stone around `x`, lit from the right, with a joint every few pixels. It gets narrower by `taper` towards its foot. */
export function block(still: Field, x: number, half: number, top: number, high: number, taper: number, joint: number) {
  for (let j = 0; j < high; j++) {
    const reach = Math.round(half - (taper * j) / high);
    for (let i = -reach; i <= reach; i++) {
      const seam = (i + 400) % joint === 0 && j > 1;
      const shade = j === 0 ? 11.5 : 4.4 + 4.2 * Math.max(0.25 + (i / reach) * 0.9, 0) ** 1.4 - (seam ? 2 : 0) - (j / high) * 1.6;
      still.dot(x + i, top + j, mix(shade, x + i, top + j, 0.7));
    }
  }
}

/** The blood in a round basin, seen from a little above. */
export function pond(still: Field, x: number, water: number, half: number, size: number) {
  for (let i = -half + 3; i <= half - 3; i++) {
    const deep = Math.round(3.4 * size * Math.sqrt(1 - (i / (half - 2)) ** 2));
    for (let j = -deep; j <= 1; j++) still.dot(x + i, water + j, j === -deep ? 5 : mix(7.2 - Math.abs(i / half) * 1.6, x + i, water + j));
  }
}

export class Fountain implements Show {
  glow = 5;
  stale = false;
  drops = 0;
  private x = 0;
  private water = 0;
  private lip = 0;
  private size = 1;
  private leaves: [x: number, y: number, ink: number, phase: number][] = [];
  private rings: Ring[] = [];
  private spray: Spray[] = [];
  private next = 0;

  build(still: Field, { room }: Place) {
    const [wide, high] = [room.right - room.left, room.bottom - room.top];
    this.size = Math.min(wide / 150, high / 72, 1.25);
    this.x = Math.round(room.left + wide * 0.44);
    const foot = Math.min(still.height - 7, room.bottom + 6);
    this.water = Math.round(foot - 15 * this.size);
    this.lip = Math.round(this.water - STAND * this.size);
    moon(still, Math.round(this.x + 5 * this.size), Math.round(this.lip - 9 * this.size), Math.round(27 * this.size));
    hills(still, foot - 9, 11, 61, 2, 5);
    this.leaves = [];
    for (const [at, high, seed] of [[this.x - 76 * this.size, 58, 5], [this.x + 92 * this.size, 46, 9]]) {
      for (const [tx, ty] of tree(still, Math.round(at), foot, high * this.size, 6, seed)) {
        for (let k = 0; k < 3; k++) {
          const n = this.leaves.length * 5 + seed;
          this.leaves.push([tx + Math.round((noise(n) - 0.5) * 6), ty + Math.round((noise(n + 1) - 0.5) * 5), 5 + Math.floor(noise(n + 2) ** 1.6 * 5), noise(n + 3) * 6.3]);
        }
      }
    }
    hills(still, foot + 2, 4, 12, 1, 4);
    this.stone(still, foot);
    this.rings = [];
    this.spray = [];
  }

  /** The basin with its rim, the pillar and the bowl. All of it is lit from the moon's side. */
  private stone(still: Field, foot: number) {
    const { x, water, lip, size } = this;
    const slab = (half: number, top: number, high: number, taper = 0) => block(still, x, half, top, high, taper, Math.round(11 * size));
    const [basin, bowl] = [Math.round(BASIN * size), Math.round(BOWL * size)];
    slab(Math.round(3 * size), lip + Math.round(8 * size), water - lip, 0);
    slab(Math.round(5 * size), lip + Math.round(17 * size), Math.round(3 * size), 2);
    slab(Math.round(9 * size), water - Math.round(8 * size), Math.round(9 * size), -4);
    // The bowl gets narrower the way a goblet does.
    const deep = Math.round(11 * size);
    for (let j = 0; j < deep; j++) {
      const reach = Math.round(bowl * Math.sqrt(1 - (j / deep) ** 2));
      for (let i = -reach; i <= reach; i++) still.dot(x + i, lip + j, j === 0 ? 11 : mix(3 + 5 * Math.max(0.2 + (i / bowl) * 0.8, 0) - (j / deep) * 1.4, x + i, lip + j, 0.7));
    }
    slab(basin, water, foot - water - 2, 4);
    slab(basin + 4, foot - 3, 6, 0);
    slab(basin + 9, foot + 1, 8, -3);
    pond(still, x, water, basin, size);
    for (let i = -bowl + 2; i <= bowl - 2; i++) {
      const deep = Math.round(2 * size * Math.sqrt(1 - (i / (bowl - 1)) ** 2));
      for (let j = -deep; j <= 0; j++) still.dot(x + i, lip + j, 8);
    }
  }

  paint(field: Field, seconds: number, step: number) {
    const { x, water, lip, size } = this;
    for (const [lx, ly, ink, phase] of this.leaves) field.rect(lx + (Math.sin(seconds * 0.6 + phase) > 0.8 ? 1 : 0), ly, 2, 1, ink);
    // Two streams, thicker at the lip than where they end.
    const fall = water - lip;
    for (const side of [-1, 1]) {
      for (let j = 0; j <= fall; j++) {
        const t = j / fall;
        const at = x + side * (BOWL * size - 1 + Math.sqrt(t) * 13 * size);
        const wide = Math.max(Math.round((3.2 - t * 1.2) * size + noise(Math.floor(j / 3 - seconds * 26)) * 1.4), 1);
        for (let k = 0; k < wide; k++) field.dot(Math.round(at + side * (k - wide / 2)), lip + j, k === 0 ? 7 : noise(Math.floor(j / 4 - seconds * 22) * 3 + k + side) > 0.62 ? 11 : 9);
      }
    }
    // The jet above the bowl.
    const jump = Math.round((9 + 1.6 * Math.sin(seconds * 3)) * size);
    for (let j = 0; j < jump; j++) field.rect(x - (j < jump * 0.4 ? 1 : 0), lip - 2 - j, j < jump * 0.4 ? 3 : 1, 1, j > jump - 3 ? 12 : noise(Math.floor(j - seconds * 24)) > 0.5 ? 10 : 8);
    const end = BOWL * size + 12 * size;
    if (seconds > this.next) {
      this.next = seconds + 0.16;
      const side = noise(Math.floor(seconds * 13)) > 0.5 ? 1 : -1;
      this.rings.push({ x: x + side * end, age: 0 });
      this.spray.push({ x: x + side * end, y: water - 1, fast: -22 - noise(Math.floor(seconds * 17)) * 20, side: (noise(Math.floor(seconds * 19)) - 0.5) * 26 });
    }
    this.rings = this.rings.filter((ring) => (ring.age += step * 1.1) < 1);
    for (const { x: at, age } of this.rings) {
      const reach = 2 + age * 11 * size;
      const ink = age < 0.4 ? 12 : age < 0.7 ? 10 : 8;
      field.rect(Math.round(at - reach), water - 1, 2, 1, ink);
      field.rect(Math.round(at + reach), water - 1, 2, 1, ink);
    }
    this.spray = this.spray.filter((drop) => {
      drop.fast += 90 * step;
      drop.y += drop.fast * step;
      drop.x += drop.side * step;
      if (drop.y > water) return false;
      field.dot(Math.round(drop.x), Math.round(drop.y), 11);
      return true;
    });
  }
}
