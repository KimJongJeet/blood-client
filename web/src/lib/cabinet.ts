// The black cabinet that the swap card stands in, and every window that opens from it: lacquer in a red frame, corners of
// bone, and blood that hangs from the upper edge.

import { type Drip, Drips } from "./drips";
import { CLEAR, drawn, Field, mix, noise } from "./pixels";

/** Its corner, in bone. */
const CORNER = `
...0000000000
..00dddddddd0
.00dcccccccb0
00dcccccccb00
0dccca9ab0000
0dcca999a0...
0dcc9999a0...
0dcca999a0...
0dccca9a00...
0dcccbb00....
0dccb000.....
0dbb00.......
00000........`;

/** The four corners out of the one that is drawn: the light always comes from the upper left. */
const corners = (() => {
  const rows = CORNER.trim().split("\n");
  const shade: Record<string, string> = { d: "b", c: "a", b: "9" };
  const dark = (row: string) => row.replace(/[dcb]/g, (ink) => shade[ink]);
  const turned = (list: string[]) => list.map((row) => [...row].reverse().join(""));
  return [rows, turned(rows), [...rows].reverse().map(dark), turned([...rows].reverse().map(dark))].map((list) => drawn(list.join("\n")));
})();

/** The lacquer, before anything stands on it. */
export function lacquer(width: number, height: number): Field {
  const still = new Field(width, height);
  for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) still.dot(x, y, mix(0.1 + 1.5 * (y / height) ** 3, x, y));
  return still;
}

/** The blood along the upper edge. Within `gap`, where nothing stands below it, it runs down towards `floor` and lets drops go. */
export function bleeding(width: number, gap: [from: number, to: number], floor: number): Drips {
  const drips: Drip[] = [];
  for (let x = 14, i = 0; x < width - 15; x += 6 + Math.floor(noise(i * 7 + 51) * 9), i++) {
    const free = x > gap[0] + 1 && x < gap[1] - 3;
    const most = free ? 4 + Math.floor(noise(i * 7 + 52) * (floor - 9)) : 1 + Math.floor(noise(i * 7 + 52) * 3);
    drips.push({ x, y: 3, long: most * noise(i * 7 + 53), most, wide: free && noise(i * 7 + 54) > 0.4 ? 3 : 2, pace: 1 + noise(i * 7 + 55) * 2, wait: 0, holds: !free });
  }
  return new Drips(drips, () => floor - 1);
}

/** The frame and its corners, over everything that ran down behind them. */
export function frame(field: Field) {
  const { width, height } = field;
  for (let x = 10; x < width - 10; x++) {
    field.dot(x, 0, 0);
    if (field.at[width + x] === 1 || field.at[width + x] === 0) field.dot(x, 1, 7);
    field.dot(x, height - 1, 0);
    field.dot(x, height - 2, 6);
    field.dot(x, height - 3, 8);
    field.dot(x, height - 4, 0);
  }
  for (let y = 10; y < height - 10; y++) {
    field.dot(0, y, 0);
    field.dot(1, y, 9);
    field.dot(2, y, 7);
    field.dot(3, y, 0);
    field.dot(width - 1, y, 0);
    field.dot(width - 2, y, 6);
    field.dot(width - 3, y, 8);
    field.dot(width - 4, y, 0);
  }
  const [a, b, c, d] = corners;
  field.lay(a, 0, 0);
  field.lay(b, width - b.width, 0);
  field.lay(c, 0, height - c.height);
  field.lay(d, width - d.width, height - d.height);
  // What lies behind shows at the corners.
  for (const [x, y] of [[0, 0], [1, 0], [0, 1]]) for (const [i, j] of [[x, y], [width - 1 - x, y], [x, height - 1 - y], [width - 1 - x, height - 1 - y]]) field.at[j * width + i] = CLEAR;
}

/** A cabinet with nothing in it: a window. */
export class Cabinet {
  stale = false;
  private still = new Field(0, 0);
  private drips!: Drips;
  /** What the drips were hung up for. A window that only gets longer keeps them. */
  private hung = "";
  private painted = -1;
  private next = 0;

  fits({ width, height }: Field): boolean {
    return !this.stale && width === this.still.width && height === this.still.height;
  }

  build({ width, height }: Field, gap: [from: number, to: number], floor: number) {
    this.stale = false;
    this.still = lacquer(width, height);
    const hung = `${width} ${gap} ${floor}`;
    if (hung !== this.hung) this.drips = bleeding(width, gap, floor);
    this.hung = hung;
  }

  paint(field: Field, seconds: number, calm: boolean) {
    const step = calm || this.painted < 0 ? 0 : Math.min(seconds - this.painted, 0.1);
    this.painted = seconds;
    this.next ||= seconds + 1.5;
    field.at.set(this.still.at);
    if (!calm && seconds > this.next) {
      this.drips.bleed(1);
      this.next = seconds + 3.4;
    }
    this.drips.paint(field, step);
    frame(field);
  }
}
