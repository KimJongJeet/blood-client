// The picture over the burns and the payments of a coin: a glass tube with what has gathered for the next round. When that
// comes, the blood runs out of it through the pipe of the launchpad, into the furnace or over the heads of the holders.

import { type Fees, Outlet } from "./outlet";
import { Field, mix } from "./pixels";

/** How high the picture is, and where its floor lies. */
export const HIGH = 26;
const GROUND = 24;
/** So much on the right belongs to the furnace or the holders. */
const ROOM = 54;
const TUBE = 10;
/** So many seconds the blood runs in a round, and so many it needs from one end of the tube to the other. */
export const RUNS = 5.6;
const PUSH = 0.7;

export class Gathering {
  private readonly still: Field;
  private readonly outlet: Outlet;
  /** How much of the tube is full, and how far the blood in it reaches. */
  private level = 0;
  private front = 0;
  private painted = 0;
  private last: number | null = null;

  /** `done` says whether there was a round before: until then the holders stand there empty. */
  constructor(readonly width: number, kind: Fees, done: boolean) {
    this.still = new Field(width, HIGH);
    this.still.rect(0, GROUND, width, 1, 2);
    this.still.rect(0, GROUND + 1, width, 1, 1);
    this.outlet = new Outlet(this.still, width - ROOM, width, GROUND);
    this.outlet.kind = kind;
    this.outlet.filled = done;
    this.outlet.flow = { from: -Infinity, until: -Infinity };
  }

  /** `share` is how much of the next round is there, 0 to 1, and `last` when the last one was. */
  paint(field: Field, seconds: number, share: number, last: number) {
    const { outlet, still } = this;
    const step = Math.min(Math.max(seconds - this.painted, 0), 1);
    this.painted = seconds;
    if (this.last === null) this.level = share;
    else if (last > this.last) {
      const from = seconds + (1 - this.front) * PUSH;
      outlet.flow = { from, until: from + RUNS };
    }
    this.last = last;
    const left = outlet.flow.until - seconds;
    if (left > 0) {
      // All of it goes to the end of the tube and out there. Then the tube shows what has come in since.
      this.front = Math.min(this.front + step / PUSH, 1);
      if (this.front === 1) this.level = Math.max(this.level - (this.level * step) / left, 0);
    } else {
      this.level += (share - this.level) * (1 - Math.exp(-2.4 * step));
      this.front = this.level;
    }
    field.lay(still, 0, 0);
    this.tube(field, seconds);
    outlet.paint(field, seconds, step);
  }

  private tube(field: Field, seconds: number) {
    const [end, top, foot] = [this.width - ROOM, GROUND - TUBE, GROUND - 1];
    const inner = end - 2;
    const [from, to] = [(this.front - this.level) * inner, this.front * inner];
    for (let y = top; y <= foot; y++) {
      const glass = y === top || y === foot;
      for (let x = glass ? 1 : 0; x < end; x++) field.dot(x, y, y === foot ? 9 : glass || !x ? 11 : 1);
      if (glass || to - from < 0.5) continue;
      const wave = 0.8 * Math.sin(y * 1.1 + seconds * 2.2);
      const [back, front] = [from && from + wave, to < inner - 0.5 ? to + wave : inner + 1];
      for (let x = Math.max(Math.ceil(back), 0); x < Math.min(front, inner + 1); x++) {
        const rim = Math.min(from ? x - back : 9, to < inner - 0.5 ? front - x : 9);
        field.dot(x + 1, y, rim < 1.4 ? 11 : rim < 2.6 ? 9 : mix(8.2 - (3.2 * (y - top - 1)) / (TUBE - 3), x, y));
      }
    }
    // A quarter, a half, three quarters, and the light on the glass.
    for (const quarter of [1, 2, 3]) field.rect(Math.round((end * quarter) / 4), foot - 2, 1, 2, 10);
    for (let x = 3; x < end - 4; x++) if (x % 19 < 13) field.dot(x, top + 2, x > from && x < to ? 10 : 4);
  }
}
