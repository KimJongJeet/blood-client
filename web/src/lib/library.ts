// The night of /source: a library in which every file of ours stands as a book. One with many lines fills more volumes. The
// books that the node has in its hands right now glow, and on the desk somebody is still writing.

import type { Place, Show } from "./panorama";
import { type Field, mix, noise } from "./pixels";

/** A file: its folder, its name, its lines, and the first sentence it says about itself. */
export type Book = { folder: string; name: string; lines: number; says: string };
type Spine = { x: number; y: number; wide: number; high: number; book: number; shade: number };

/** Pixels from one shelf to the next, and the thickest a volume gets. */
const SHELF = 26;
const THICK = 8;
/** The colours of a folder's books, from which every book gets one. */
const BINDING: Record<string, number[]> = { node: [7.4, 8.3, 6.5, 7.8], svm: [5.4, 11.6, 4.8, 6, 5.2, 10.4], amm: [9.6, 9.6] };
/** Where on which shelf a candle stands. */
const CANDLES: [shelf: number, along: number][] = [[0, 0.72], [2, 0.16], [3, 0.62]];
const GAP = 9;

export class Library implements Show {
  glow = 2.2;
  private readonly books: Book[];
  private readonly heat: Float32Array;
  private spines: Spine[] = [];
  private flames: [x: number, y: number][] = [];
  private held = -1;
  private width = 0;
  private desk: { x: number; y: number } | null = null;

  constructor(books: Book[]) {
    this.books = books;
    this.heat = new Float32Array(books.length);
  }

  sky() {
    return false;
  }

  /** The node just used these files of its folder. */
  use(...names: string[]) {
    this.books.forEach(({ folder, name }, i) => {
      if (folder === "node" && names.includes(name)) this.heat[i] = 1;
    });
  }

  /** The book at a place in the picture. It stays pulled out until another place is asked for. */
  at(x: number, y: number): { book: Book; x: number; y: number } | null {
    const spine = this.spines.find((one) => x >= one.x - 0.5 && x < one.x + one.wide + 0.5 && y >= one.y - 5 && y < one.y + one.high + 2);
    this.held = spine?.book ?? -1;
    return spine ? { book: this.books[spine.book], x: spine.x + spine.wide / 2, y: spine.y } : null;
  }

  leave() {
    this.held = -1;
    return null;
  }

  /** Pixels across the picture. */
  get wide() {
    return this.width;
  }

  build(still: Field, { words, room, phone }: Place) {
    this.width = still.width;
    const [left, right] = phone ? [6, still.width - 6] : [room.left + 2, still.width - 13];
    const foot = still.height - (phone ? 7 : 11);
    const shelves = Math.max(Math.floor((foot - (phone ? room.top : 14)) / SHELF), 2);
    const top = foot - shelves * SHELF;
    // As thick as they can be while all of them still find room.
    let [low, high] = [0, 0.2];
    for (let i = 0; i < 20; i++) {
      const middle = (low + high) / 2;
      if (this.shelve(middle, left + 3, right - 3, top, shelves)) low = middle;
      else high = middle;
    }
    this.shelve(low, left + 3, right - 3, top, shelves);

    still.rect(left - 1, top - 3, right - left + 2, foot - top + 4, 1);
    for (let i = 0; i <= shelves; i++) {
      const y = top + i * SHELF - 2;
      still.rect(left - 1, y, right - left + 2, 1, 6);
      still.rect(left - 1, y + 1, right - left + 2, 2, 3);
    }
    for (const x of [left - 1, right]) {
      still.rect(x, top - 3, 1, foot - top + 5, 5);
      still.rect(x === right ? x - 1 : x + 1, top - 3, 1, foot - top + 5, 3);
    }
    still.rect(left - 4, top - 5, right - left + 8, 2, 4);
    still.rect(left - 4, top - 5, right - left + 8, 1, 7);
    this.desk = phone ? null : { x: Math.round((words.left + room.left) / 2) - 8, y: foot - 25 };
    this.shine(still, top, foot);
    if (this.desk) this.table(still, foot);
    for (const spine of this.spines) this.spine(still, spine, 0);
    for (const [x, y] of this.flames) still.rect(x - 1, y + 3, 3, 6, 12);
  }

  /** Puts the books onto the shelves at so many pixels a line. False if they need more shelves than there are. */
  private shelve(scale: number, left: number, right: number, top: number, shelves: number): boolean {
    this.spines = [];
    this.flames = [];
    let [x, shelf] = [left, 0];
    const candle = () => {
      const here = CANDLES.find(([on, along]) => on === shelf && x >= left + (right - left) * along - 4);
      if (!here || this.flames.some(([, y]) => y === top + (shelf + 1) * SHELF - 11)) return;
      if (x + GAP < right) this.flames.push([x + 4, top + (shelf + 1) * SHELF - 11]);
      x += GAP;
    };
    for (let i = 0; i < this.books.length; i++) {
      const { folder, lines } = this.books[i];
      const colours = BINDING[folder] ?? BINDING.node;
      const shade = colours[Math.floor(noise(i * 17 + 3) * colours.length)];
      const tall = 14 + Math.floor(noise(i * 17 + 4) * 7);
      const all = Math.max(Math.round(lines * scale), 2);
      const volumes = Math.ceil(all / THICK);
      for (let v = 0; v < volumes; v++) {
        const wide = Math.max(Math.round((all * (v + 1)) / volumes) - Math.round((all * v) / volumes), 2);
        candle();
        if (x + wide > right) {
          [x, shelf] = [left, shelf + 1];
          if (shelf >= shelves) return false;
        }
        this.spines.push({ x, y: top + (shelf + 1) * SHELF - 2 - tall, wide, high: tall, book: i, shade });
        x += wide;
      }
      if (noise(i * 17 + 5) > 0.86) x += 2;
    }
    return true;
  }

  /** How bright it is there, 1 in the full light of a candle. */
  private light(x: number, y: number) {
    let light = 0.6;
    for (const [fx, fy] of this.flames) light += 0.75 * Math.exp(-Math.hypot(x - fx, (y - fy) * 1.25) / 26);
    if (this.desk) light += 0.5 * Math.exp(-Math.hypot(x - this.desk.x - 24, y - this.desk.y) / 40);
    return Math.min(light, 1.25);
  }

  private shine(still: Field, top: number, foot: number) {
    for (let y = top - 12; y < foot; y++) {
      for (let x = 0; x < still.width; x++) {
        let shade = still.at[y * still.width + x];
        for (const [fx, fy] of this.flames) shade += 3.4 * Math.exp(-Math.hypot(x - fx, y - fy) / 9);
        if (this.desk) shade += 3.2 * Math.exp(-Math.hypot(x - this.desk.x - 24, y - this.desk.y + 14) / 15);
        if (shade > 0.4) still.dot(x, y, mix(Math.min(shade, 7), x, y));
      }
    }
  }

  /** One volume, `more` shades brighter than it is. */
  private spine(field: Field, { x, y, wide, high, shade }: Spine, more: number) {
    const lit = this.light(x + wide / 2, y + high / 2);
    for (let j = 0; j < high; j++) {
      const band = wide > 2 && (j === 3 || j === high - 4);
      for (let i = 0; i < wide; i++) {
        const side = i === 0 ? 1 : i === wide - 1 ? -1.6 : 0;
        const base = band ? (shade > 9.5 ? 7 : 10.6) : shade + side + (j === 0 ? 0.8 : 0);
        field.dot(x + i, y + j, mix(Math.min(base * lit + more, 13), x + i, y + j, 0.5));
      }
    }
    if (wide > 4) for (let j = 6; j < high - 6; j += 2) field.rect(x + 2, y + j, wide - 4, 1, Math.min(Math.round((shade > 9.5 ? 7 : 10.4) * lit + more), 13));
  }

  private table(still: Field, foot: number) {
    const { x, y } = this.desk!;
    still.rect(x - 34, y, 72, 1, 8);
    still.rect(x - 34, y + 1, 72, 3, 4);
    for (const leg of [x - 30, x + 31]) still.rect(leg, y + 4, 3, foot - y - 3, 3);
    still.rect(x - 60, foot + 1, 130, 1, 3);
    // The open book, an ink pot, and the candle that all of it is lit by.
    still.rect(x - 19, y - 1, 37, 1, 6);
    still.rect(x - 18, y - 11, 17, 10, 11);
    still.rect(x - 18, y - 11, 17, 1, 12);
    still.rect(x, y - 11, 17, 10, 12);
    still.rect(x, y - 11, 17, 1, 13);
    still.rect(x - 1, y - 10, 1, 9, 9);
    for (let i = 0; i < 4; i++) still.rect(x - 16, y - 9 + i * 2, 7 + Math.floor(noise(i + 60) * 7), 1, 8);
    still.rect(x - 29, y - 5, 6, 5, 5);
    still.rect(x - 29, y - 5, 1, 4, 8);
    still.rect(x - 28, y - 7, 4, 2, 7);
    still.rect(x + 23, y - 9, 3, 9, 12);
    still.rect(x + 21, y - 1, 7, 1, 7);
  }

  paint(field: Field, seconds: number, step: number) {
    this.spines.forEach((spine) => {
      const warm = this.heat[spine.book];
      const held = spine.book === this.held;
      if (warm > 0.06 && !held) this.spine(field, spine, warm * 3);
      if (!held) return;
      // A book that is pulled out stands higher and in the light.
      this.spine(field, { ...spine, y: spine.y - 4 }, 2.4);
      field.rect(spine.x, spine.y - 5, spine.wide, 1, 13);
      field.rect(spine.x, spine.y - 4 + spine.high, spine.wide, 4, 0);
    });
    for (let i = 0; i < this.heat.length; i++) this.heat[i] *= Math.exp(-step * 1.6);
    this.flames.forEach(([x, y], i) => this.flame(field, x, y + 2, seconds + i * 3));
    if (!this.desk) return;
    const { x, y } = this.desk;
    this.flame(field, x + 24, y - 10, seconds);
    this.write(field, x + 2, y - 9, seconds);
  }

  private flame(field: Field, x: number, y: number, seconds: number) {
    const sway = Math.round(Math.sin(seconds * 3.1) * 0.7 + Math.sin(seconds * 7.7) * 0.4);
    const tall = 5 + Math.round(Math.sin(seconds * 5.3) * 0.8);
    field.rect(x - 1, y - 2, 3, 3, 9);
    field.rect(x - 1, y - 1, 3, 2, 11);
    for (let j = 2; j < tall; j++) field.dot(x + (j > 3 ? sway : 0), y - j, j === tall - 1 ? 9 : 11);
    field.rect(x, y - 2, 1, 2, 13);
  }

  /** The quill writes four lines, and then a new page begins. */
  private write(field: Field, x: number, y: number, seconds: number) {
    const at = (seconds * 5) % 66;
    let done = 0;
    for (let i = 0; i < 4; i++) {
      const long = 8 + Math.floor(noise(i + 71 + Math.floor((seconds * 5) / 66) * 4) * 6);
      const here = Math.min(Math.max(at - done, 0), long);
      if (here > 0) field.rect(x, y + i * 2, Math.round(here), 1, 8);
      if (here > 0 && here < long) {
        const [tx, ty] = [x + Math.round(here), y + i * 2];
        field.line(tx, ty, tx + 5, ty - 9, 13);
        field.line(tx + 3, ty - 4, tx + 7, ty - 11, 11);
        return;
      }
      done += long;
    }
  }
}
