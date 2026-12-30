// The blood in a coin's vessel. It stands as high as the coin's curve is full, goes too far first when it moves, as blood
// in a glass does, and swells under the pointer.

import { type Field, mix, noise } from "./pixels";

const BUBBLES = 5;
/** Pixels above a full vessel that its waves have to themselves. */
const REST = 3;

export class Vat {
  private level = 0;
  private speed = 0;
  private painted = -1;

  /** `share` is how full it is, 0 to 1, and `near` whether the pointer is on it. */
  paint(field: Field, seconds: number, share: number, near: boolean) {
    const { width, height } = field;
    const since = this.painted < 0 ? 0 : seconds - this.painted;
    this.painted = seconds;
    const want = share && Math.min(share + (near ? 0.09 : 0), 1);
    if (since > 0.6) [this.level, this.speed] = [want, 0];
    else {
      this.speed += ((want - this.level) * 34 - this.speed * 5) * Math.min(since, 0.1);
      this.level += this.speed * Math.min(since, 0.1);
    }
    if (this.level <= 0.002) return;
    const deep = Math.min(this.level, 1.02) * (height - REST);
    const wild = 0.45 + (near ? 0.75 : 0) + Math.min(Math.abs(this.speed) * 4, 2.2);
    // A full one glows, and its glow breathes.
    const foot = share >= 1 ? 5 + 0.45 * Math.sin(seconds * 1.8) : 4.2;
    for (let x = 0; x < width; x++) {
      const back = Math.round(height - deep - 1.2 + wild * Math.sin(x / 9 - seconds * 1.4 + 2));
      const top = Math.round(height - deep + wild * (Math.sin(x / 6.5 + seconds * 2.1) + 0.45 * Math.sin(x / 2.9 - seconds * 1.2)));
      for (let y = Math.max(back, 0); y < top; y++) field.dot(x, y, 5);
      for (let y = Math.max(top, 0); y < height; y++) field.dot(x, y, y === top ? 10 : y === top + 1 ? 8 : mix(foot + (7.4 - foot) * Math.exp((top - y) / 7), x, y));
    }
    for (let i = 0; i < BUBBLES; i++) {
      const life = seconds * (0.1 + 0.09 * noise(i)) + noise(i + 20);
      const up = (life % 1) * deep;
      if (up < deep - 3) field.dot(Math.floor(noise(Math.floor(life) * 31 + i) * width), Math.round(height - up), 9);
    }
  }
}
