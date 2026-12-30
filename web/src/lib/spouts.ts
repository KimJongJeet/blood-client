// The night of one pool: two towers, one for each of its tokens, and from the bowls on them both kinds of blood fall into
// one basin. When somebody swaps, what they paid flies from its tower into the basin, and what they got from there to the
// other tower.

import { block, pond } from "./fountain";
import type { Place, Show } from "./panorama";
import { type Field, noise } from "./pixels";
import { hills, moon, tree } from "./scenery";
import { bowl, drop, measures, type Standing, tower } from "./towers";

/** Seconds that a drop is in the air, and until its splash has settled. */
const [AIR, OVER] = [1.3, 2.4];
/** Between the two inner edges of the bowls and the towers' middle. */
const LIP = 20;

/** How one of the two amounts changed: more or less of it, by which part, and when that was seen. */
type Move = { more: boolean; part: number; at: number };

export class Spouts implements Show {
  glow = 5;
  stale = false;
  /** The towers, for what the page lays over them. */
  towers: Standing[] = [];
  built?: (width: number, height: number) => void;
  private has: [number, number] = [0, 0];
  private moves: [Move | null, Move | null] = [null, null];
  private seconds = 0;
  private x: [number, number] = [0, 0];
  private middle = 0;
  private half = 0;
  private rim = 0;
  private water = 0;
  private leaves: [x: number, y: number, ink: number, phase: number][] = [];

  /** What is in the pool now. Whatever has changed since the last time is seen to move. */
  holds(a: number, b: number) {
    const now: [number, number] = [a, b];
    for (const i of [0, 1] as const) {
      const [before, after] = [this.has[i], now[i]];
      if (before && after !== before) this.moves[i] = { more: after > before, part: Math.min(Math.abs(after - before) / Math.max(before, after), 1), at: this.seconds };
    }
    if (!this.has[0] !== !a) this.stale = true;
    this.has = now;
  }

  build(still: Field, { words, room, phone }: Place) {
    const { width, height } = still;
    const ground = phone ? room.bottom - 4 : height;
    this.x = phone ? [27, width - 28] : [Math.round(room.left + 26), Math.round(room.right - 26)];
    const [left, right] = this.x;
    this.middle = Math.round((left + right) / 2);
    this.half = Math.min(Math.round((right - left) / 2) - 34, 46);
    this.rim = measures(ground, phone).rim;
    this.water = ground - 25;
    const r = phone ? 23 : 28;
    moon(still, this.middle, Math.max(this.rim + 5, words.bottom + r + 4), r);
    hills(still, ground - 14, 13, 61, 2, 5);
    this.leaves = [];
    if (!phone) {
      for (const [x, high, seed] of [[left - 44, 60, 5], [right + 46, 52, 9]]) {
        for (const [tx, ty] of tree(still, x, ground - 4, high, 6, seed)) {
          for (let k = 0; k < 3; k++) {
            const n = this.leaves.length * 5 + seed;
            this.leaves.push([tx + Math.round((noise(n) - 0.5) * 6), ty + Math.round((noise(n + 1) - 0.5) * 5), 5 + Math.floor(noise(n + 2) ** 1.6 * 5), noise(n + 3) * 6.3]);
          }
        }
      }
    }
    hills(still, ground - 3, 4, 12, 1, 4);
    block(still, this.middle, this.half, this.water, 20, 5, 11);
    block(still, this.middle, this.half + 4, ground - 6, 6, 0, 11);
    if (this.has[0]) pond(still, this.middle, this.water, this.half, 1);
    this.towers = this.x.map((x, i) => tower(still, x, ground, phone, i ? -1 : 1));
    this.leaves = this.leaves.filter(([x]) => this.towers.every(({ stone }) => x < stone.left - 1 || x > stone.left + stone.wide));
    this.built?.(width, height);
  }

  paint(field: Field, seconds: number) {
    this.seconds = seconds;
    const { x, middle, half, rim, has } = this;
    for (const [lx, ly, ink, phase] of this.leaves) field.rect(lx + (Math.sin(seconds * 0.6 + phase) > 0.8 ? 1 : 0), ly, 2, 1, ink);
    const full = has[0] > 0;
    for (const i of [0, 1] as const) {
      const way = i ? -1 : 1;
      const move = this.moves[i];
      const since = move ? seconds - move.at : OVER;
      const landed = move && since > AIR ? Math.exp(-(since - AIR) * 2.4) * Math.sin((since - AIR) * 13) : 0;
      if (full) this.stream(field, x[i] + way * LIP, middle - way * half * 0.5, seconds, i, move?.more && since < AIR ? 2.4 : 0);
      bowl(field, x[i], rim, way, full, seconds, move && !move.more ? landed * 2.4 : 0);
      if (!move || since > OVER) continue;
      this.fly(field, move, x[i], middle, since);
      if (move.more && landed) this.rings(field, middle, since - AIR);
    }
    if (full) for (const at of [middle - half * 0.5, middle + half * 0.5]) this.rings(field, at, (seconds * 0.9 + at * 0.37) % 1);
  }

  /** The blood that falls from a bowl into the basin, thicker at the lip than where it ends. */
  private stream(field: Field, from: number, to: number, seconds: number, seed: number, more: number) {
    const [top, fall] = [this.rim + 1, this.water - this.rim - 1];
    const way = Math.sign(to - from);
    for (let j = 0; j <= fall; j++) {
      const t = j / fall;
      const at = from + (to - from) * Math.sqrt(t);
      const wide = Math.max(Math.round(3.4 - t * 1.2 + more + noise(Math.floor(j / 3 - seconds * 26) + seed * 99) * 1.4), 1);
      for (let k = 0; k < wide; k++) field.dot(Math.round(at + way * (k - wide / 2)), top + j, k === 0 ? 7 : noise(Math.floor(j / 4 - seconds * 22) * 3 + k + seed) > 0.62 ? 11 : 9);
    }
  }

  private rings(field: Field, at: number, age: number) {
    if (age < 0 || age > 1) return;
    const reach = 2 + age * 11;
    const ink = age < 0.4 ? 12 : age < 0.7 ? 10 : 8;
    field.rect(Math.round(at - reach), this.water - 1, 2, 1, ink);
    field.rect(Math.round(at + reach), this.water - 1, 2, 1, ink);
  }

  /** A drop on its way between a tower and the basin, and the splash where it falls. */
  private fly(field: Field, { more, part }: Move, x: number, middle: number, since: number) {
    const [low, up] = [this.water - 2, this.rim];
    const [x0, y0, x1, y1] = more ? [x, up, middle, low] : [middle, low, x, up];
    const t = since / AIR;
    const r = 3.4 + 4 * Math.min(part * 8, 1);
    if (t < 1) {
      const rise = 26 + (more ? 0 : 14);
      const slope = y1 - y0 - 4 * rise * (1 - 2 * t);
      drop(field, x0 + (x1 - x0) * t, y0 + (y1 - y0) * t - 4 * rise * t * (1 - t), Math.atan2(slope, x1 - x0), r);
      return;
    }
    const after = since - AIR;
    for (let i = 0; i < 14; i++) {
      const dx = (noise(i * 3 + 40) - 0.5) * 56 * after;
      const dy = 78 * after * after - (22 + noise(i * 3 + 41) * 30) * after;
      if (dy < 4) field.rect(Math.round(x1 + dx), Math.round(y1 + dy), noise(i * 3 + 42) > 0.6 ? 2 : 1, 1, 10);
    }
  }
}
