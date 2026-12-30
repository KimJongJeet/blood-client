// A little beast for every hash: its 32 bytes are the 32 pixels of its left half, and the right half is the mirror of it.
// Who sees the same beast twice has seen the same hash twice.

import { decodeBase58 } from "./base58.ts";
import { CLEAR, Field } from "./pixels.ts";

/** How often of a hundred times a pixel belongs to the body: ears, head, eyes, belly, legs. E is an eye. */
const BODY = [
  [38, 26, 20, 8],
  [34, 78, 92, 100],
  [60, 100, -1, 100],
  [84, 100, 100, 100],
  [58, 100, 88, 74],
  [44, 92, 100, 100],
  [34, 70, 64, 40],
  [40, 24, 46, 6],
];

/** As art for `drawn` and `Pixels`, 7 pixels wide and 8 high. */
export function creature(hash: string): string {
  const bytes = decodeBase58(hash);
  // Dark ones and bright ones.
  const skin = 6 + (bytes[31] % 4);
  return BODY.map((row, y) => {
    const half = row.map((often, x) => {
      // The first byte of a number of Light is always small: it goes where the eye is.
      const byte = bytes[(y * 4 + x + 22) % 32] ?? 0;
      if (often < 0) return "d";
      if (byte * 100 >= often * 256) return ".";
      return Math.min(Math.max(skin + (y < 3 ? 1 : y > 5 ? -1 : 0) + (byte % 3) - 1, 4), 11).toString(16);
    });
    return [...half, half[2], half[1], half[0]].join("");
  }).join("\n");
}

/** The same picture, every pixel so many times as wide and high. */
export function larger(small: Field, times: number): Field {
  const large = new Field(small.width * times, small.height * times);
  small.at.forEach((ink, i) => ink !== CLEAR && large.rect((i % small.width) * times, Math.floor(i / small.width) * times, times, times, ink));
  return large;
}
