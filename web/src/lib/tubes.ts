// How fast two RPCs answer, as two tubes of blood that lie one above the other. The faster one fills its tube, the other
// gets as far as its speed is a part of that.

import { type Field, mix, noise } from "./pixels";

/** CSS pixels to one of the picture, and rows of a tube and of its cap. */
export const DOT = 4;
export const TUBE = { high: 17, cap: 7 };

export class Tubes {
  /** How far every tube is to be filled, 0 to 1. */
  goals = [0, 0];
  private at = [0, 0];
  private painted = 0;

  paint(field: Field, seconds: number, tops: number[]) {
    const step = Math.min(Math.max(seconds - this.painted, 0), 0.1);
    this.painted = seconds;
    tops.forEach((top, i) => {
      const goal = this.goals[i];
      const rest = goal - this.at[i];
      this.at[i] = Math.abs(rest) < 0.002 ? goal : this.at[i] + rest * (1 - Math.exp(-step * 3.2));
      this.tube(field, top, i, seconds, Math.abs(rest));
    });
  }

  private tube(field: Field, top: number, i: number, seconds: number, unrest: number) {
    const { high, cap } = TUBE;
    const end = field.width - 1;
    const inner = end - cap - 5;
    const front = cap + 2 + this.at[i] * inner;
    for (let y = 2; y < high - 2; y++) {
      const t = (y - 2) / (high - 5);
      // A round end, as the foot of a tube has.
      const round = Math.round(6 * (1 - Math.sqrt(Math.max(1 - (2 * t - 1) ** 2, 0))));
      const wave = Math.sin(y * 0.9 + seconds * 3) * (0.8 + unrest * 9) + 2.4 * (0.5 - Math.abs(t - 0.5)) * 2;
      const reach = this.at[i] > 0.004 ? Math.min(front + wave, end - 2 - round) : 0;
      for (let x = cap; x < end - 1 - round; x++) {
        if (x >= reach) {
          field.dot(x, top + y, t < 0.2 ? 2 : 1);
          continue;
        }
        const edge = reach - x;
        const flow = noise(((x - Math.floor(seconds * (26 + i * 5))) >> 2) * 31 + y * 7) > 0.93;
        field.dot(x, top + y, edge < 1.5 ? 11 : edge < 3 ? 9 : flow ? 9 : mix(8.4 - 3.2 * t, x, y));
      }
    }
    // Glass, with light along its upper edge.
    field.rect(cap, top + 1, end - cap - 5, 1, 11);
    field.rect(cap, top + high - 2, end - cap - 5, 1, 9);
    for (let y = 2; y < high - 2; y++) {
      const t = (y - 2) / (high - 5);
      field.dot(end - 1 - Math.round(6 * (1 - Math.sqrt(Math.max(1 - (2 * t - 1) ** 2, 0)))), top + y, 10);
    }
    field.rect(cap + 3, top + 4, Math.round((end - cap) * 0.42), 1, 12);
    // Its cap: ours is red, the other one's is bone.
    const [light, body, shade] = i === 0 ? [10, 8, 6] : [13, 11, 9];
    field.rect(0, top, cap, high, body);
    field.rect(0, top, cap, 2, light);
    field.rect(0, top + high - 3, cap, 3, shade);
    for (let x = 1; x < cap; x += 2) field.rect(x, top + 3, 1, high - 7, shade);
  }
}
