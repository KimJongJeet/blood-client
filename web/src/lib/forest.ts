// The night of /zk: every Merkle tree of the chain as a tree. It parts in two at every fork, as they do, and the more
// accounts are folded into it, the larger it stands. A leaf flares up for every compressed transaction.

import type { Place, Show } from "./panorama";
import { type Field, noise } from "./pixels";
import { hills, moon, tree } from "./scenery";

type Leaf = { x: number; y: number; ink: number; phase: number; lit: number };

/** Where the largest trees stand, as parts of the free room, the largest first. All others stand on the hill behind them. */
export const STANDS = [0.25, 0.6, 0.79, 0.94];

export class Forest implements Show {
  glow = 5.4;
  stale = false;
  drops = 0;
  private sizes: number[] = [];
  private leaves: Leaf[] = [];
  private flares = 0;

  /** How many leaves every tree has, the largest first. */
  plant(leaves: number[]) {
    const sizes = leaves.map((n) => Math.min(Math.max((Math.log2(Math.max(n, 2)) - 15) / 11, 0.24), 1));
    if (sizes.length === this.sizes.length && sizes.every((size, i) => Math.abs(size - this.sizes[i]) < 0.01)) return;
    this.sizes = sizes;
    this.stale = true;
  }

  /** So many transactions came in. */
  flare(transactions: number) {
    this.flares = Math.min(this.flares + transactions, 24);
    this.drops += Math.min(transactions, 6);
  }

  build(still: Field, { room, phone }: Place) {
    const wide = room.right - room.left;
    const ground = Math.min(still.height - (phone ? 26 : 23), room.bottom);
    moon(still, Math.round(room.left + wide * 0.66), Math.round(room.top + (ground - room.top) * 0.36), Math.round(Math.min(wide * 0.15, 25)));
    const hill = hills(still, ground + 1, 9, 21, 2, 5);
    const tall = Math.min(ground - room.top + (phone ? 2 : 10), wide * 0.72);
    this.leaves = [];
    const others = this.sizes.slice(STANDS.length);
    others.forEach((size, i) => {
      const x = Math.floor(((i + 0.2 + 0.6 * noise(i + 5)) / others.length) * still.width);
      this.grow(tree(still, x, hill[x] + 2, (phone ? 6 : 8) + (phone ? 20 : 28) * size, 3, 300 + i * 13), 2, 4);
    });
    const top = hills(still, ground + 5, 5, 4, 1, 4);
    this.sizes.slice(0, STANDS.length).forEach((size, i) => {
      const x = Math.round(room.left + wide * STANDS[i]);
      const forks = size > 0.8 ? 7 : size > 0.5 ? 6 : 5;
      this.grow(tree(still, x, top[Math.min(Math.max(x, 0), still.width - 1)] + 2, tall * (0.3 + 0.7 * size), forks, 70 + i * 13), 5, 7);
    });
  }

  /** So many leaves around every tip, not farther than `far` from each other. */
  private grow(tips: [x: number, y: number][], many: number, far: number) {
    for (const [tx, ty] of tips) {
      for (let k = 0; k < many; k++) {
        const n = this.leaves.length * 7;
        const [dx, dy] = [Math.round((noise(n + 1) - 0.5) * far), Math.round((noise(n + 2) - 0.5) * (far - 1))];
        this.leaves.push({ x: tx + dx, y: ty + dy, ink: 6 + Math.floor(noise(n + 3) ** 1.5 * 5), phase: noise(n + 4) * 6.3, lit: 0 });
      }
    }
  }

  paint(field: Field, seconds: number, step: number) {
    for (; this.flares > 0; this.flares--) {
      const at = Math.floor(Math.random() * this.leaves.length);
      for (let i = at; i < Math.min(at + 9, this.leaves.length); i++) this.leaves[i].lit = 1;
    }
    for (const leaf of this.leaves) {
      leaf.lit = Math.max(leaf.lit - step * 0.7, 0);
      const x = leaf.x + (Math.sin(seconds * 0.7 + leaf.phase + leaf.x / 40) > 0.75 ? 1 : 0);
      field.rect(x, leaf.y, 2, 1, leaf.lit > 0 ? Math.round(leaf.ink + (13 - leaf.ink) * leaf.lit) : leaf.ink);
      if (leaf.ink < 8) field.dot(x, leaf.y + 1, Math.max(leaf.ink - 1, 4));
    }
  }
}
