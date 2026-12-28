import amm from "./amm.json";
import type { Slug } from "./chapters";
import sample from "./sample.json";

// The picture on a chapter's banner: the chapter's subject, laid out of blocks. The grid is 44 places wide
// and 13 high; a block is [column, row, how full it is, 0 to 1].

export const GRID = [44, 13] as const;
export type Cell = readonly [x: number, y: number, full: number];

const bytesOf = (text: string) => Buffer.from(text, "base64");
const cells = (count: number, place: (i: number) => Cell) => Array.from({ length: count }, (_, i) => place(i));

/** Bytes in rows from the left, a cell for each. */
const rows = (bytes: Uint8Array, columns: number, x: number, y: number): Cell[] =>
  Array.from(bytes, (byte, i): Cell => [x + (i % columns), y + Math.floor(i / columns), byte / 255]).filter(([, row]) => row < GRID[1]);

/** A tree that stands on its leaves. */
function tree(counts: readonly number[], step: number): Cell[] {
  const width = (counts[0] - 1) * step;
  const left = GRID[0] - 1 - width;
  let places = Array.from({ length: counts[0] }, (_, i) => left + i * step);
  return counts.flatMap((count, level) => {
    if (level) places = Array.from({ length: count }, (_, i) => (places[2 * i] + (places[2 * i + 1] ?? places[2 * i])) / 2);
    return places.slice(0, count).map((x): Cell => [x, GRID[1] - 1 - level * 2.4, 0.35 + (level / counts.length) * 0.65]);
  });
}

const whole = cells(GRID[0] * GRID[1], (i) => [i % GRID[0], Math.floor(i / GRID[0]), 0]);

export const ART: Record<Slug, () => Cell[]> = {
  // One process with everything going through it: a heart.
  "": () =>
    whole.flatMap(([x, y]): Cell[] => {
      const [u, v] = [(x - 33) / 6.6, (6 - y) / 5.6 + 0.12];
      const inside = (u * u + v * v - 1) ** 3 - u * u * v ** 3;
      return inside <= 0.02 ? [[x, y, 0.35 + Math.min(0.65, -inside * 0.9)]] : [];
    }),
  // 21 bytes there, 27 back.
  joining: () => [...cells(21, (i): Cell => [21 + i, 4, i === 20 ? 1 : 0.22]), ...cells(27, (i): Cell => [15 + i, 8, i > 7 && i < 15 ? 1 : 0.3])],
  // The pull request itself, most of it the filter.
  gossip: () => rows(bytesOf(sample.pull).subarray(77, 77 + 29 * 13), 29, 15, 0),
  // Blocks on their way, one beside the other. The older ones on the left are fuller.
  repair: () => cells(26 * 13, (i): Cell => [18 + (i % 26), Math.floor(i / 26), (((i % 26) * 7 + Math.floor(i / 26) * 5) % 13) / 13 < 1.25 - (i % 26) / 20 ? 0.9 : 0.12]),
  // The shred of this chapter.
  shreds: () => rows(bytesOf(sample.shred.bytes), 30, 14, 0),
  proof: () => tree([16, 8, 4, 2, 1], 1.8),
  "block-id": () => tree([14, 7, 4, 2, 1], 2),
  // Every entry of the block is a cell, fuller with more transactions.
  entries: () => sample.entries.map(([, kinds], i): Cell => [21 + (i % 23), Math.floor(i / 23) + 1, Math.min(1, 0.3 + (kinds as string).length * 0.28 - (kinds === "0" ? 0.12 : 0))]),
  // Many keys, one fits.
  leader: () => cells(29 * 13, (i): Cell => [15 + (i % 29), Math.floor(i / 29), i === 29 * 5 + 17 ? 1 : 0.12]),
  // Full up to the brim and no further.
  limits: () => cells(26 * 13, (i): Cell => [18 + (i % 26), Math.floor(i / 26), Math.floor(i / 26) < 4 ? 0.08 : 0.8]),
  // A pool under the curve it moves along.
  amm: () =>
    whole.flatMap(([x, y]): Cell[] => {
      const [u, v] = [x - 23, 13 - y];
      if (u < 0) return [];
      return u < 9 && v <= 5.6 ? [[x, y, 0.9]] : (u + 1) * v <= 50 ? [[x, y, 0.16]] : [];
    }),
  // What is paid, and its fee under the glass: three parts and one.
  "amm-fees": () => [
    ...cells(30 * 3, (i): Cell => [14 + (i % 30), 1 + Math.floor(i / 30), i % 30 === 29 ? 0.35 : 0.85]),
    ...cells(5, (i): Cell => [43 - i * 7.2, 4.4 + i * 0.75, 0.12]),
    ...cells(30 * 4, (i): Cell => [14 + (i % 30), 8 + Math.floor(i / 30), i % 30 < 22 ? 0.35 : i % 30 === 22 ? 0 : 1]),
  ],
  // A shield.
  "amm-safety": () =>
    whole.flatMap(([x, y]): Cell[] => {
      const [u, v] = [Math.abs(x - 33), (y - 1) / 11];
      if (v < 0) return [];
      const wide = v < 0.42 ? 7.4 : 7.4 * Math.sqrt(Math.max(0, 1 - ((v - 0.42) / 0.6) ** 2));
      return u <= wide ? [[x, y, u > wide - 1.6 || y === 1 ? 1 : 0.32]] : [];
    }),
  // The program's first bytes.
  sbpf: () => rows(bytesOf(amm.text), 30, 14, 0),
};
