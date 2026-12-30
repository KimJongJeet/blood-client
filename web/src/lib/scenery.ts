// What stands in more than one night: the moon, hills, a tree, and blood that lies still.

import { type Field, mix, noise, wavy } from "./pixels";

const CRATERS: [x: number, y: number, r: number][] = [[-0.42, 0.2, 0.16], [0.18, 0.42, 0.2], [0.42, -0.24, 0.13], [-0.12, -0.38, 0.1], [0.55, 0.3, 0.09], [-0.2, 0.68, 0.11]];

/** A bone-white moon with its glow, for `build`. */
export function moon(still: Field, x0: number, y0: number, r: number) {
  for (let y = Math.max(Math.floor(y0 - r * 3), 0); y < Math.min(y0 + r * 3, still.height); y++) {
    for (let x = Math.max(Math.floor(x0 - r * 3), 0); x < Math.min(x0 + r * 3, still.width); x++) {
      const far = Math.hypot(x - x0, y - y0) - r;
      if (far <= 0) continue;
      const behind = still.at[y * still.width + x];
      still.dot(x, y, mix(Math.min(behind + 3.4 * Math.exp(-far / (r * 0.34)), 8), x, y));
    }
  }
  for (let y = -r; y <= r; y++) {
    for (let x = -r; x <= r; x++) {
      const far = Math.hypot(x, y);
      if (far > r + 0.3) continue;
      const side = (x * 0.62 + y * 0.78) / r;
      let shade = 12.6 - 1.7 * Math.max(side, 0) - (far > r - 1.2 ? 1 : 0);
      for (const [cx, cy, cr] of CRATERS) {
        const [dx, dy] = [x - cx * r, y - cy * r];
        const deep = Math.hypot(dx, dy) - cr * r;
        if (deep < 0) shade = 11;
        else if (deep < 1 && dx + dy > 0) shade = 13;
      }
      still.dot(x0 + x, y0 + y, mix(shade, x0 + x, y0 + y, 0.6));
    }
  }
}

/** A line of hills from edge to edge, black against the sky with a thin lit rim. Gives back how high it stands at every x. */
export function hills(still: Field, base: number, rise: number, seed: number, ink = 1, rim = 3): number[] {
  return Array.from({ length: still.width }, (_, x) => {
    const top = Math.round(base - rise * wavy(x / 46, seed) - rise * 0.24 * wavy(x / 9, seed + 1));
    for (let y = Math.max(top, 0); y < still.height; y++) still.dot(x, y, y === top ? rim : noise(y * 733 + x * 97 + seed) > 0.94 ? ink + 1 : ink);
    return top;
  });
}

/** The branches of a tree that parts in two at every fork, as a Merkle tree does. Gives back where its twigs end. */
export function tree(still: Field, x: number, y: number, high: number, forks: number, seed: number, ink = 1): [x: number, y: number][] {
  const tips: [number, number][] = [];
  const grow = (x0: number, y0: number, angle: number, long: number, left: number, n: number) => {
    const [x1, y1] = [x0 + Math.cos(angle) * long, y0 - Math.sin(angle) * long];
    const wide = Math.max(Math.round((left / forks) ** 1.6 * high * 0.085), 1);
    for (let k = 0; k < wide; k++) {
      const side = k - (wide - 1) / 2;
      still.line(Math.round(x0 + side), Math.round(y0), Math.round(x1 + side * 0.7), Math.round(y1), k === 0 && wide > 1 ? ink + 3 : ink);
    }
    if (left === 1) return void tips.push([Math.round(x1), Math.round(y1)]);
    const open = 0.42 + 0.2 * noise(seed + n * 3);
    grow(x1, y1, angle + open * (0.75 + 0.4 * noise(seed + n * 3 + 1)), long * (0.7 + 0.12 * noise(seed + n * 5)), left - 1, n * 2);
    grow(x1, y1, angle - open * (0.75 + 0.4 * noise(seed + n * 3 + 2)), long * (0.7 + 0.12 * noise(seed + n * 5 + 1)), left - 1, n * 2 + 1);
  };
  grow(x, y, Math.PI / 2, high * 0.3, forks, 1);
  return tips;
}

/** Blood that lies still from `top` down, for `build`. */
export function lake(still: Field, top: number, left = 0, right = still.width) {
  for (let y = top; y < still.height; y++) for (let x = left; x < right; x++) still.dot(x, y, y === top ? 9 : mix(6.4 - 4.2 * ((y - top) / Math.max(still.height - top, 1)), x, y));
}

/** The light that runs over it, for `paint`. */
export function glints(field: Field, top: number, seconds: number, left = 0, right = field.width, many = 26) {
  for (let i = 0; i < many; i++) {
    const y = top + 2 + Math.floor(noise(i * 5 + 900) ** 1.4 * (field.height - top - 3));
    const long = 3 + Math.floor(noise(i * 5 + 901) * 9);
    const x = left + ((noise(i * 5 + 902) * (right - left) + seconds * (0.6 + noise(i * 5 + 903) * 1.6)) % Math.max(right - left - long, 1));
    if (Math.sin(seconds * 0.8 + noise(i * 5 + 904) * 6.3) > -0.2) field.rect(Math.round(x), y, long, 1, noise(i * 5 + 905) > 0.8 ? 10 : 8);
  }
}

/** A castle of `size` 1 is 50 pixels wide and 48 high. Black before the sky, its roofs lit from above, for `build`. Gives back its
 *  windows, so that `paint` can light them. */
export function castle(still: Field, left: number, foot: number, size = 1): [x: number, y: number, high: number][] {
  const panes: [number, number, number][] = [];
  const at = (n: number) => Math.round(n * size);
  const tower = (x: number, wide: number, high: number, roof: number, lights: [x: number, y: number][]) => {
    const [x0, w, top] = [left + at(x), Math.max(at(wide), 3), foot - at(high)];
    still.rect(x0, top, w, foot - top + 3, 1);
    still.rect(x0, top, 1, foot - top, 6);
    if (roof) {
      still.rect(x0 - 1, top, w + 2, 1, 6);
      for (let j = 0; j < at(roof); j++) {
        const half = ((w + 1) / 2) * (1 - j / at(roof));
        const [from, to] = [Math.round(x0 + (w - 1) / 2 - half), Math.round(x0 + (w - 1) / 2 + half)];
        still.rect(from, top - 1 - j, to - from + 1, 1, 0);
        still.dot(from, top - 1 - j, 8);
      }
      still.rect(x0 + ((w - 1) >> 1), top - at(roof) - 3, 1, 3, 1);
    } else for (let k = x0 - 1; k < x0 + w + 1; k += 3) still.rect(k, top - 2, 2, 3, k < x0 ? 6 : 1);
    for (const [px, py] of lights) panes.push([x0 + Math.min(at(px), w - 2), top + at(py), size < 0.9 ? 1 : 2]);
  };
  tower(26, 9, 26, 12, [[4, 6], [4, 14]]);
  tower(5, 24, 13, 0, [[5, 4], [17, 4]]);
  tower(11, 9, 33, 15, [[4, 5], [4, 12], [4, 20]]);
  tower(18, 5, 24, 8, [[2, 5]]);
  tower(0, 7, 22, 10, [[3, 5], [3, 12]]);
  tower(38, 12, 11, 0, [[4, 4], [8, 4]]);
  return panes;
}

const WINGS = [["#...#", "#####", "..#.."], ["..#..", "#####", "#...#"]];
const FLOCK: [behind: number, beside: number][] = [[0, 0], [11, -7], [13, 5], [22, -3], [27, 7]];

/** A few bats that fly by every 21 seconds, for `paint`: from the right to the left through a place `wide` pixels to both sides
 *  of `x`, and only where they are `seen`. Black, so they need a moon behind them. */
export function bats(field: Field, seconds: number, x: number, y: number, wide: number, seen?: (x: number, y: number) => boolean) {
  const along = ((seconds + 4) % 21) / 9;
  if (along > 1) return;
  for (const [i, [behind, beside]] of FLOCK.entries()) {
    const [x0, y0] = [Math.round(x + wide * (1.2 - 2.6 * along) + behind), Math.round(y + 16 * along + beside + Math.sin(seconds * 1.3 + i * 1.7) * 2)];
    for (const [row, line] of WINGS[Math.floor(seconds * 7 + i * 0.6) % 2].entries()) for (let k = 0; k < line.length; k++) if (line[k] === "#" && (!seen || seen(x0 + k, y0 + row))) field.dot(x0 + k, y0 + row, 0);
  }
}
