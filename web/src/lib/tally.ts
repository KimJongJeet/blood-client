// The first picture of /replay: how many blocks in a row came out right, in figures as tall as houses over a sea of blood. They fill up with every block,
// anew for each thousand, and for every block a drop falls from their feet.

import { letter } from "./letters";
import type { Place, Show } from "./panorama";
import { type Field, mix, noise, wavy } from "./pixels";
import { castle, glints, hills, lake, moon } from "./scenery";

/** A figure of the pixel font is ten dots high, and all of them stand equally far apart, so that nothing moves aside while they count. */
const [TALL, CELL, COMMA] = [10, 8, 3];
/** How far a figure stands from the left of its cell: "1" is slimmer than the others. */
const aside = (sign: string) => (sign === "," ? 0 : (CELL - letter(sign)!.wide) >> 1);
/** Blocks that came while nobody could count along are simply there. */
const MOST_AT_ONCE = 40;
/** Seconds that the blocks of one answer take: as long as it is until the next one. */
const SPREAD = 1.05;

type Drop = { x: number; y: number; fast: number };
type Ring = { x: number; age: number };

export class Tally implements Show {
  glow = 4.2;
  stale = false;
  drops = 0;
  /** What stands there. */
  shown: number | null = null;
  /** For readers who asked for less motion the count is simply there, without being played. */
  calm = false;
  /** Nobody says how many there are: the moon hangs where the figures belong. */
  silent = false;
  private goal = 0;
  private pace = 0;
  private part = 0;
  private flash = 0;
  private level = 0;
  private box = { left: 0, top: 0, right: 0, bottom: 0 };
  private words = { left: 0, top: 0, right: 0, bottom: 0 };
  private phone = false;
  private sea = 0;
  private falls: Drop[] = [];
  private rings: Ring[] = [];
  private panes: [x: number, y: number, high: number][] = [];

  /** So many blocks in a row it is now. Less than before means that the run broke, and the figures say so at once. */
  reach(count: number) {
    if (this.shown === null || count < this.shown || count - this.shown > MOST_AT_ONCE || this.calm) [this.shown, this.part] = [count, 0];
    this.goal = count;
    this.pace = (count - this.shown) / SPREAD;
  }

  /** The figures stand in `room`, and `also` is where the words under them are. */
  build(still: Field, { also, room, phone }: Place) {
    this.box = room;
    this.words = also!;
    this.phone = phone;
    this.sea = still.height - Math.round(phone ? 13 : 15);
    if (this.silent) moon(still, Math.round(phone ? still.width / 2 : still.width * 0.56), Math.round((room.top + room.bottom) / 2), Math.round((room.bottom - room.top) * 0.42));
    // Low enough to pass under the words, and the castle stands beside them.
    hills(still, this.sea + 2, phone ? 8 : 9, 31, 2, 5);
    const beside = Math.min(Math.max(still.width * 0.72, also!.right + 5), still.width - 33);
    this.panes = castle(still, Math.round(phone ? beside : still.width * 0.79), this.sea - (phone ? 2 : 4), phone ? 0.62 : 1.12);
    lake(still, this.sea);
  }

  paint(field: Field, seconds: number, step: number) {
    for (const [x, y, high] of this.panes) field.rect(x, y, high, high, 8 + Math.round(2.4 * (0.5 + 0.5 * Math.sin(seconds * 1.3 + x))));
    glints(field, this.sea, seconds);
    this.rings = this.rings.filter((ring) => (ring.age += step * 1.4) < 1);
    for (const { x, age } of this.rings) {
      const [reach, ink] = [2 + age * 15, age < 0.35 ? 12 : age < 0.7 ? 10 : 8];
      for (const side of [-1, 1]) field.rect(Math.round(x + side * reach) - 1, this.sea + 2, 3, 1, ink);
    }
    if (this.shown === null) return;

    this.part += this.pace * step;
    while (this.part >= 1 && this.shown < this.goal) {
      this.part--;
      this.shown++;
      this.flash = 1;
      this.let(seconds);
    }
    this.flash = Math.max(this.flash - step * 7, 0);
    this.figures(field, seconds, step);

    this.falls = this.falls.filter((drop) => {
      drop.fast += 150 * step;
      drop.y += drop.fast * step;
      if (drop.y >= this.sea) {
        this.rings.push({ x: drop.x, age: 0 });
        return false;
      }
      field.rect(Math.round(drop.x) - 1, Math.round(drop.y) - 3, 2, 4, 9);
      field.dot(Math.round(drop.x) - 1, Math.round(drop.y) - 4, 8);
      return true;
    });
  }

  /** A drop from the foot of a figure, where no words stand under it. */
  private let(seconds: number) {
    const { left, right, bottom } = this.box;
    const [from, to] = [Math.max(this.words.right + 5, left + 3), Math.min(right, this.end) - 3];
    if (to - from < 8) this.rings.push({ x: left + noise(seconds * 91) * (right - left), age: 0 });
    else this.falls.push({ x: from + noise(seconds * 91) * (to - from), y: bottom - 6, fast: 12 });
  }

  /** Where the last figure ends. */
  private end = 0;

  private figures(field: Field, seconds: number, step: number) {
    const said = this.shown!.toLocaleString("en-US");
    const dots = [...said].reduce((sum, sign) => sum + (sign === "," ? COMMA : CELL), 0) - 1;
    const { left, top, right, bottom } = this.box;
    const size = Math.max(Math.floor(Math.min((right - left) / dots, (bottom - top) / (TALL + 1.6))), 1);
    const [foot, high] = [top + TALL * size, TALL * size];
    // The first one stands flush with the words under it.
    let x = this.phone ? Math.round((left + right - dots * size) / 2) : left - aside(said[0]) * size;
    // How full they are: a thousand blocks fill them once.
    const full = (this.shown! % 1000) / 1000;
    this.level += (full - this.level) * Math.min(step * 6, 1);
    const surface = (at: number) => foot - high * this.level - 1.6 * wavy(at / 9 + seconds * 0.9, 7) + 0.8;
    [...said].forEach((sign, place) => {
      const cell = sign === "," ? COMMA : CELL;
      const drawn = letter(sign);
      const fresh = place === said.length - 1 && this.flash > 0.3;
      const from = aside(sign);
      for (const [dx, dy] of drawn!.dots) {
        for (let j = 0; j < size; j++) {
          for (let i = 0; i < size; i++) {
            const [px, py] = [x + (dx + from) * size + i, foot + dy * size + j];
            const under = py - surface(px);
            const ink = under < 0 ? (fresh ? 13 : mix(12.9 - ((py - top) / high) * 0.9, px, py, 0.9)) : under < 1 ? 11 : under < 2.2 ? 9 : mix(8.2 - (under / high) * 2.2 + (fresh ? 1 : 0), px, py, 0.9);
            field.dot(px, py, ink);
          }
        }
        // Blood runs from their feet.
        if (dy === -1 && sign !== "," && noise((place * 31 + dx) * 17) > 0.5) this.run(field, x + (dx + from) * size, foot, size, seconds, place * 31 + dx);
      }
      x += cell * size;
    });
    this.end = x - size;
  }

  private run(field: Field, x: number, y: number, size: number, seconds: number, seed: number) {
    const wide = Math.max(Math.round(size * 0.5), 2);
    const from = x + Math.floor(noise(seed * 5) * Math.max(size - wide + 1, 1));
    const long = Math.round(size * (0.5 + 1.9 * noise(seed * 3)) * (0.72 + 0.28 * Math.sin(seconds * (0.5 + noise(seed)) + seed)));
    field.rect(from, y, wide, long, 7);
    field.rect(from, y, 1, long, 8);
    field.rect(from, y + long, wide, 1, 9);
  }
}
