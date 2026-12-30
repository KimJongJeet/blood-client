// Where the road of /roadmap and of the front page runs (`lib/climb.ts` paints it), and where along it every lantern stands.

import { HERE, STEPS } from "./road";

export type Spot = readonly [x: number, y: number];
export type Lantern = { step: number; x: number; y: number; size: 0 | 1 | 2 };
/** The bends of the road from the harbour to the gate and the lanterns along it, so that the page can write the names beside
 *  them without asking the picture. Down it is a part of the free room, across it a part of the room as well on a phone, and
 *  of the whole picture where that is wide. */
export type Way = { bends: Spot[]; lanterns: Lantern[] };

/** The road as a line through its bends, `FINE` pieces between two of them. */
const FINE = 160;
export function trace(bends: readonly Spot[]): Spot[] {
  const line: Spot[] = [];
  for (let i = 0; i + 1 < bends.length; i++) {
    const [a, b, c, d] = [bends[Math.max(i - 1, 0)], bends[i], bends[i + 1], bends[Math.min(i + 2, bends.length - 1)]];
    for (let k = 0; k < FINE; k++) {
      const t = k / FINE;
      const at = (n: 0 | 1) => 0.5 * (2 * b[n] + (c[n] - a[n]) * t + (2 * a[n] - 5 * b[n] + 4 * c[n] - d[n]) * t * t + (3 * b[n] - a[n] - 3 * c[n] + d[n]) * t ** 3);
      line.push([at(0), at(1)]);
    }
  }
  line.push(bends[bends.length - 1]);
  return line;
}

/** Three rows up a mountain, for a wide picture. Every lantern stands on its row, `x` along it. */
function wide(): Way {
  const bends: Spot[] = [[0.139, 0.945], [0.25, 0.925], [0.44, 0.945], [0.635, 0.905], [0.833, 0.92], [0.957, 0.83], [0.876, 0.725], [0.716, 0.69], [0.556, 0.715], [0.406, 0.66], [0.347, 0.57], [0.42, 0.495], [0.545, 0.468], [0.7, 0.45], [0.845, 0.4]];
  const line = trace(bends);
  const rows: [from: number, to: number, size: 0 | 1 | 2, at: number[]][] = [[0, 5, 2, [0.225, 0.328, 0.431, 0.534, 0.637, 0.74, 0.843]], [5, 10, 1, [0.882, 0.776, 0.67, 0.455]], [10, 14, 0, [0.385, 0.496, 0.607, 0.716, 0.82]]];
  const lanterns = rows.flatMap(([from, to, size, at]) =>
    at.map((x) => {
      const row = line.slice(from * FINE, to * FINE + 1);
      const near = row.reduce((best, spot) => (Math.abs(spot[0] - x) < Math.abs(best[0] - x) ? spot : best));
      return { x, y: near[1], size };
    }),
  );
  return { bends, lanterns: lanterns.map((lantern, step) => ({ ...lantern, step })) };
}

/** Eight rows with two lanterns each, for a high and narrow one. */
function tall(): Way {
  const [first, pitch, ends] = [0.839, 0.0932, [0.98, 0.02, 1.0, 0.0, 0.97, 0.04, 0.98, 0.03]];
  const bends: Spot[] = [[0.1, 0.934]];
  const lanterns: Lantern[] = [];
  for (let step = 0; step < STEPS.length; step++) {
    const row = step >> 1;
    const [left, y] = [(row + step) % 2 === 0, first - pitch * row];
    // The coach needs its room before the lantern where we are, and the next one stands close to the bend.
    const x = row !== HERE >> 1 || HERE % 2 ? (left ? 0.27 : 0.74) : step === HERE ? 0.5 : left ? 0.13 : 0.87;
    if (step % 2 === 0) bends.push([left ? 0.21 : 0.8, y + 0.002]);
    else bends.push([left ? 0.2 : 0.81, y - 0.004], [ends[row], y - pitch / 2]);
    lanterns.push({ step, x, y, size: 2 });
  }
  bends.push([0.66, 0.131]);
  return { bends, lanterns };
}

/** The strip of the front page: one row from edge to edge, and on a phone only the part of it around the coach, which
 *  has a `gap` before the lantern where we are. */
function strip(from: number, to: number, size: 0 | 1 | 2, [left, right, gap]: [number, number, number], bends: Spot[]): Way {
  const line = trace(bends);
  const pitch = (right - left - gap) / (to - from - 1);
  const lanterns = STEPS.slice(from, to).map((_, i): Lantern => {
    const x = left + pitch * i + (from + i >= HERE ? gap : 0);
    return { step: from + i, x, y: line.find((spot) => spot[0] >= x)![1], size };
  });
  return { bends, lanterns };
}

export const WAYS = { wide: wide(), tall: tall() };
export const STRIPS = {
  wide: strip(0, STEPS.length, 1, [0.045, 0.828, 0.15], [[-0.03, 0.61], [0.2, 0.59], [0.5, 0.62], [0.75, 0.57], [0.915, 0.53]]),
  tall: strip(HERE - 1, HERE + 2, 2, [0.13, 0.84, 0.13], [[-0.05, 0.66], [0.4, 0.65], [0.75, 0.62], [1.06, 0.58]]),
};
