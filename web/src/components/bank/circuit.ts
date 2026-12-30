// The picture that runs through the bank, in large pixels: the fees of every day drain into one vein, the heart pumps them
// on, and a blood bag takes them up. The page lays out the cards, this draws across them.

import { type Field, noise } from "@/lib/pixels";
import { bloodBag } from "./bag";

export type Box = { left: number; top: number; right: number; bottom: number };
/** The strip the vein runs in, and the card the bag hangs in, in pixels of the picture. */
export type Places = { vein: Box; room: Box };

/** Coins in a full bag: one in a hundred of the billion that pump.fun makes. */
export const BAG = 10_000_000;

/** Pixels from one cell in the vein to the next. */
const STEP = 8;
/** Seconds a buy is felt. */
const RUSH = 6;
/** Full bags that hang behind the one that fills. */
const BEHIND = 2;

/** How hard the heart squeezes at a point of its beat, 0 to 1: a strong stroke and a weaker one. */
const squeeze = (beat: number) => Math.exp(-(((beat - 0.12) / 0.06) ** 2)) + 0.6 * Math.exp(-(((beat - 0.32) / 0.06) ** 2));

export class Circuit {
  private goal = 0;
  private level = 0;
  private alive = false;
  private run = 0;
  private beat = 0;
  private painted = 0;
  private until = 0;

  /** Takes in how many coins the bank bought. `alive` is false until the coin is launched. */
  fill(bought: number, alive: boolean) {
    this.goal = bought / BAG;
    this.alive = alive;
  }

  /** A buy just happened. It shows from the next frame on, also when the picture was out of sight. */
  rush() {
    this.until = Infinity;
  }

  paint(field: Field, { vein, room }: Places, seconds: number, calm: boolean) {
    const step = Math.min(Math.max(seconds - this.painted, 0), 0.1);
    this.painted = seconds;
    if (this.until === Infinity) this.until = seconds + RUSH;
    const hurry = seconds < this.until && !calm;
    this.beat = calm ? 0.7 : (this.beat + step / (hurry ? 0.46 : this.alive ? 1.05 : 1.5)) % 1;
    const push = calm ? 0 : squeeze(this.beat);
    if (!calm) this.run += step * (this.alive ? 9 + push * 32 : 5 + push * 14) * (hurry ? 2.6 : 1);
    this.level = calm ? this.goal : this.goal - (this.goal - this.level) * Math.exp(-step * 1.5);

    // The bag, and where the vein has to arrive.
    const wide = room.right - room.left;
    // On a narrow card the bag is smaller, so that the words beside it keep their room.
    const width = Math.round(Math.min(wide * 0.4, wide - 62, 43)) | 1;
    const height = Math.round(width * 1.26);
    const full = Math.floor(this.level + 1e-6);
    const shown = Math.min(full, BEHIND);
    const bag = { x: room.right - 11 - width, y: room.top + 11 };
    const middle = bag.x + (width >> 1);
    const port = bag.y + height;

    // Side by side the vein runs straight on into the next card, stacked it comes in again from the left.
    const y0 = Math.round((vein.top + vein.bottom) / 2);
    const beside = room.left > vein.left + 10 && y0 < room.bottom && y0 > room.top;
    const y = beside ? y0 : room.bottom - 16;
    const from = beside ? vein.left : room.left;
    const pipes: [x: number, y: number, wide: number, high: number][] = [[from, y - 2, middle - from + 3, 5], [middle - 2, port, 5, y - port + 3]];
    if (!beside) pipes.unshift([vein.left, y0 - 2, vein.right - vein.left, 5]);
    for (const [px, py, pw, ph] of pipes) field.rect(px, py, pw, ph, 6);
    for (const [px, py, pw, ph] of pipes) field.rect(px + 1, py + 1, pw - 2, ph - 2, this.alive ? (hurry ? 8 : 7) : 2);
    field.rect(middle - 1, port, 3, y - port, this.alive ? (hurry ? 8 : 7) : 2);
    field.dot(middle + 2, y + 2, 255);

    const first = beside ? 0 : vein.right - vein.left;
    const flat = middle - from;
    const length = first + flat + Math.max(y - port, 0);
    const offset = this.run % STEP;
    const turn = Math.floor(this.run / STEP);
    for (let i = 0; offset + i * STEP < length; i++) {
      const s = Math.floor(offset + i * STEP + noise(i - turn) * 4);
      if (s < 3 || s > length - 2) continue;
      const [cx, cy] = s < first ? [vein.left + s, y0] : s < first + flat ? [from + s - first, y] : [middle, y - (s - first - flat)];
      field.rect(cx - 1, cy - 1, 2, 2, this.alive ? (hurry ? 12 : 10) : 5);
    }
    // A collar where the vein goes through the wall of a card.
    for (const [cx, cy] of [[vein.right, y0], [room.left, y]]) {
      field.rect(cx - 1, cy - 4, 3, 9, 11);
      field.rect(cx + 1, cy - 4, 1, 9, 10);
    }

    for (let k = shown; k > 0; k--) bloodBag(field, { x: bag.x + k * 3, y: bag.y, w: width, h: height }, room.top, { behind: true });
    bloodBag(field, { x: bag.x, y: bag.y, w: width, h: height }, room.top, { share: this.level - full, seconds: calm ? 0 : seconds });
    this.heart(field, room.left + 6 + Math.round(Math.min(Math.max(wide * 0.22, 19), 24) / 2), y, Math.min(Math.max(wide * 0.22, 19), 24) * (1 + push * 0.13));
  }

  /** The heart with its beat across it, as large as `size` pixels. */
  private heart(field: Field, x: number, y: number, size: number) {
    const s = size / 22;
    for (let j = -Math.ceil(size / 2); j <= size / 2 + 2; j++) {
      for (let i = -Math.ceil(size / 2) - 1; i <= size / 2 + 1; i++) {
        const [u, v] = [i / (8.6 * s), -(j + 0.8 * s) / (8.4 * s)];
        if ((u * u + v * v - 1) ** 3 - u * u * v ** 3 > 0) continue;
        const side = (u - v) * 0.7;
        field.dot(x + i, y + j, side < -0.75 ? 11 : side < -0.38 ? 10 : side > 0.55 ? 7 : side > 0.25 ? 8 : 9);
      }
    }
    const beat = [[-11, 0], [-5, 0], [-3, -3], [-1, 4], [2, -6], [4, 0], [11, 0]].map(([i, j]) => [Math.round(x + i * s), Math.round(y + j * s)]);
    for (let k = 1; k < beat.length - 2; k++) field.line(beat[k][0], beat[k][1], beat[k + 1][0], beat[k + 1][1], 13);
  }
}
