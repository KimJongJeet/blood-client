// The castle on its hill, black before the moon.

import { type Field, noise } from "./pixels";

type Pane = [x: number, y: number, high: number];

/** Paints it with its gate at `x` and its foot at `foot`, `size` times as large, and gives back its windows for `lights`. */
export function castle(still: Field, x: number, foot: number, size = 1): Pane[] {
  const panes: Pane[] = [];
  const to = (n: number) => Math.round(n * size);
  const tower = (at: number, broad: number, tall: number, point: number, windows: [x: number, y: number][] = []) => {
    const [left, wide, high, roof] = [x + to(at - 33), Math.max(to(broad), 3), to(tall), to(point)];
    const top = foot - high;
    still.rect(left, top, wide, high + 3, 1);
    still.rect(left, top, 1, high, 6);
    still.rect(left + 1, top, 1, high, 3);
    if (roof) {
      // Eaves, then the roof up to its point.
      still.rect(left - 1, top, wide + 2, 1, 5);
      for (let j = 0; j < roof; j++) {
        const half = ((wide + 1) / 2) * (1 - j / roof);
        const middle = left + (wide - 1) / 2;
        const [from, end] = [Math.round(middle - half), Math.round(middle + half)];
        still.rect(from, top - 1 - j, end - from + 1, 1, 0);
        still.dot(from, top - 1 - j, 7);
      }
      still.rect(left + Math.floor((wide - 1) / 2), top - roof - 3, 1, 3, 1);
    } else for (let k = left - 1; k < left + wide + 1; k += 3) still.rect(k, top - 2, 2, 3, k < left ? 5 : 1);
    for (const [px, py] of windows) panes.push([left + to(px), top + to(py), size < 1 ? 1 : 2]);
  };
  tower(40, 11, 27, 13, [[5, 6], [5, 14]]);
  tower(15, 7, 29, 11, [[3, 6], [3, 13]]);
  tower(10, 46, 16, 0, [[4, 4], [38, 4], [43, 4]]);
  tower(25, 14, 36, 17, [[4, 6], [9, 6], [4, 14], [9, 14]]);
  tower(56, 9, 19, 10, [[4, 5]]);
  tower(1, 9, 21, 10, [[4, 6], [4, 13]]);
  tower(0, 68, 8, 0);
  // The gate.
  const [wide, high] = [to(6), to(8)];
  still.rect(x - 3, foot - high, wide, high + 1, 9);
  still.rect(x - 2, foot - high - 1, wide - 2, 1, 9);
  for (const k of [x - 2, x - 5 + wide]) still.rect(k, foot - high - 1, 1, high + 2, 6);
  still.rect(x - 3, foot - to(5), wide, 1, 6);
  return panes;
}

/** Light behind its windows, for `paint`. Now and then somebody walks past one. */
export function lights(field: Field, panes: Pane[], seconds: number) {
  for (let i = 0; i < panes.length; i++) {
    const [x, y, high] = panes[i];
    const dim = noise(i * 57 + Math.floor(seconds * 1.7 + i * 0.37) * 131) > 0.86;
    field.rect(x, y, 1, high, dim ? 8 : 11);
    field.dot(x, y + high, dim ? 7 : 9);
  }
}
