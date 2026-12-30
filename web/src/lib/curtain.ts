// What the race left behind: a drip for every transaction, as long as one of the two was earlier. What the other one had
// first stands above the line instead, pale.

import { type Field, noise } from "./pixels";

/** Pixels above the line, for what the other one had first. */
const ABOVE = 9;

export class Curtain {
  /** By how many milliseconds ours was earlier, one after the other. */
  leads: number[] = [];
  over: number | null = null;
  private readonly grown: number[] = [];
  private painted = 0;

  constructor(private readonly most: number) {}

  /** How many pixels a drip and the gap after it take. */
  private pitch(width: number) {
    return Math.max(Math.floor(width / this.most), 1);
  }

  /** Which of them hangs at this pixel of a picture so wide. */
  at(x: number, width: number): number | null {
    const i = Math.floor(x / this.pitch(width));
    return i >= 0 && i < this.leads.length ? i : null;
  }

  paint(field: Field, seconds: number) {
    const step = Math.min(Math.max(seconds - this.painted, 0), 0.1);
    this.painted = seconds;
    const { width, height } = field;
    const pitch = this.pitch(width);
    const room = height - ABOVE - 5;
    let longest = 100;
    for (const lead of this.leads) longest = Math.max(longest, lead);
    if (this.grown.length > this.leads.length) this.grown.length = this.leads.length;

    for (let x = 0; x < width; x++) field.rect(x, ABOVE, 1, 2, x % 7 === 3 ? 9 : 8);
    for (let k = 0; k < 4; k++) field.rect(Math.floor((seconds * 24 + (k * width) / 4) % width), ABOVE, 5, 1, 11);
    this.leads.forEach((lead, i) => {
      const goal = lead < 0 ? Math.max(-ABOVE, Math.floor((lead / longest) * room) - 1) : Math.round((lead / longest) * room);
      const had = this.grown[i] ?? 0;
      const long = Math.round((this.grown[i] = had + (goal - had) * Math.min(step * (3 + 4 * noise(i)), 1)));
      const [x, on] = [i * pitch, i === this.over];
      const wide = pitch > 2 ? pitch - 1 : 1;
      if (long < 0) return field.rect(x, ABOVE + long, wide, -long, on ? 13 : 11);
      const body = on ? 12 : noise(i * 7) > 0.7 ? 8 : 7;
      field.rect(x, ABOVE + 2, wide, long, body);
      // The last pixels are the drop itself, with a light on it.
      field.rect(x, ABOVE + 2 + long, wide, 2, on ? 13 : 9);
      if (pitch > 1 && long > 4) field.rect(x + wide, ABOVE + 1 + long, 1, 2, on ? 12 : 8);
      field.rect(x, ABOVE + 2 + Math.floor(long * ((seconds * (0.25 + 0.3 * noise(i * 3)) + noise(i * 5)) % 1)), wide, 1, on ? 13 : 9);
    });
  }
}
