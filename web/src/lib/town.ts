// An old town by the water in the rain, for /shreds: low clouds, steep roofs, and a clock tower whose face is the only
// moon of the night.

import type { Box, Place } from "./panorama";
import { type Field, mix, noise, wavy } from "./pixels";

export type Pane = { x: number; y: number; wide: number; high: number; since: number };
/** What the rain has to know: the windows, how high the roofs are at every x, where the water begins, and the clock. */
export type Town = { panes: Pane[]; roofs: number[]; quay: number; clock: { x: number; y: number; r: number } };

/** How a row of houses looks: its walls, its roofs, the edge that the clock lights, and the edge that it does not. */
type Row = { wall: number; roof: number; rim: number; dark: number; pane: number };
const FAR: Row = { wall: 1, roof: 2, rim: 4, dark: 2, pane: 0 };
const NEAR: Row = { wall: 1, roof: 2, rim: 8, dark: 4, pane: 4 };

export function town(still: Field, { words, room, phone }: Place): Town {
  const { width, height } = still;
  const quay = height - (phone ? 46 : 32);
  const here: Town = { panes: [], roofs: Array.from({ length: width }, () => quay), quay, clock: { x: 0, y: 0, r: phone ? 11 : 12 } };
  const x = Math.round(phone ? width * 0.6 : room.left + (room.right - room.left) * 0.62);
  const face = room.top + (phone ? 44 : 46);
  clouds(still, words, phone);
  halo(still, here, x, face, words);
  skyline(still, here, words);
  tower(still, here, x, face);
  street(still, here, words);
  water(still, here);
  // The windows light up here and there, and not one house after the other.
  here.panes.sort((a, b) => noise(a.x * 7 + a.y * 3) - noise(b.x * 7 + b.y * 3));
  return here;
}

/** Clouds that hang from the upper edge, lit from the town below. */
function clouds(still: Field, words: Box, phone: boolean) {
  const { width } = still;
  for (const [seed, deep, rim] of [[3, 27, 6], [8, 17, 4.6]]) {
    const puffs: [number, number, number][] = [];
    for (let x = -8, i = 0; x < width + 12; i++) {
      const r = 7 + noise(seed * 31 + i) * 9;
      puffs.push([x, deep * (0.25 + 0.6 * noise(seed * 37 + i)), r]);
      x += r * 1.05;
    }
    for (let x = 0; x < width; x++) {
      let low = 0;
      for (const [px, py, r] of puffs) if (Math.abs(x - px) < r) low = Math.max(low, py + Math.sqrt(r * r - (x - px) ** 2) * 0.8);
      const dark = phone || x < words.right + 8 ? 0.42 : Math.min(0.42 + (x - words.right - 8) / 30, 1);
      for (let y = 0; y < low; y++) {
        const t = y / low;
        still.dot(x, y, mix((0.8 + (rim - 1.6) * t ** 3 + (low - y < 1.6 ? 1.6 : 0) + (wavy(x / 6 + y / 5, seed) - 0.5) * 1.2) * dark, x, y));
      }
    }
  }
}

/** The light of the clock in the wet air. */
function halo(still: Field, { clock, quay }: Town, x: number, y: number, words: Box) {
  for (let j = y - 60; j < quay; j++) {
    for (let i = x - 70; i < x + 70; i++) {
      const far = Math.hypot(i - x, j - y) - clock.r;
      if (far <= 0 || i < 0 || i >= still.width || j < 0 || (i < words.right + 4 && j < words.bottom + 4)) continue;
      still.dot(i, j, mix(Math.min(still.at[j * still.width + i] + 4.2 * Math.exp(-far / 15), 8), i, j));
    }
  }
}

/** The town behind the first street: only what its roofs look like against the sky. */
function skyline(still: Field, { quay }: Town, words: Box) {
  const { width } = still;
  for (let x = -4, i = 0; x < width; i++) {
    const wide = 9 + Math.floor(noise(i * 9 + 200) * 9);
    const most = quay - (x < words.right + 8 ? words.bottom + 6 : 62);
    const high = Math.min(24 + noise(i * 9 + 201) * 22, most * 0.7);
    const rise = Math.min(9 + noise(i * 9 + 203) * 9, most * 0.3);
    if (noise(i * 9 + 202) > 0.72) spire(still, x + 1, quay - high, 5, high, Math.min(16, most - high));
    else still.poly([[x, quay], [x, quay - high], [x + wide / 2, quay - high - rise], [x + wide, quay - high], [x + wide, quay]], 2);
    x += wide - 2;
  }
}

function spire(still: Field, x: number, top: number, wide: number, high: number, roof: number) {
  still.poly([[x, top + high], [x, top], [x - 1, top], [x + wide / 2, top - roof], [x + wide + 1, top], [x + wide, top], [x + wide, top + high]], 2);
  still.rect(Math.round(x + wide / 2) - 1, Math.round(top - roof) - 3, 1, 4, 2);
}

/** The first street, house by house. */
function street(still: Field, here: Town, words: Box) {
  const { width } = still;
  const { clock, quay } = here;
  for (let x = -5, i = 0; x < width; i++) {
    const long = noise(i * 13 + 5) > 0.62;
    const wide = long ? 25 + Math.floor(noise(i * 13 + 1) * 9) : 14 + Math.floor(noise(i * 13 + 1) * 6);
    // Nobody builds before the clock.
    if (x + wide > clock.x - 17 && x < clock.x + 17) {
      x = clock.x + 17;
      continue;
    }
    const most = quay - (x < words.right + 8 ? words.bottom + 7 : clock.y + 14);
    const rise = Math.min(long ? 10 + noise(i * 13 + 3) * 4 : wide * (0.62 + 0.3 * noise(i * 13 + 3)), most * 0.52);
    const high = Math.min(12 + noise(i * 13 + 2) * 16, most - rise);
    (long ? eaves : gable)(still, here, x, wide, Math.round(high), Math.round(rise), i, x < clock.x);
    x += wide + (noise(i * 13 + 7) > 0.8 ? 3 : 0);
  }
}

/** A house that turns its gable to the water. `left` of the clock its right side is the bright one. */
function gable(still: Field, here: Town, x: number, wide: number, high: number, rise: number, seed: number, left: boolean) {
  const { quay, roofs } = here;
  const top = quay - high;
  const [wall, beam] = seed % 2 ? [NEAR.wall, 3] : [2, 4];
  const middle = x + (wide - 1) / 2;
  for (let k = 0; k <= rise; k++) {
    const half = (wide / 2) * (1 - k / rise);
    const [from, to] = [Math.round(middle - half), Math.round(middle + half)];
    still.rect(from, top - k, to - from + 1, 1, wall);
    // The roof is thicker than a line.
    for (const [at, away, ink] of [[from, 1, left ? NEAR.dark : NEAR.rim], [to, -1, left ? NEAR.rim : NEAR.dark]]) {
      still.dot(at - away, top - k, ink);
      still.dot(at, top - k, ink - 2);
      if (at - away >= 0 && at - away < roofs.length) roofs[at - away] = Math.min(roofs[at - away], top - k);
    }
    for (let at = Math.max(from, 0); at <= to && at < roofs.length; at++) roofs[at] = Math.min(roofs[at], top - k);
  }
  still.rect(x, top, wide, high, wall);
  // Beams, on every other house.
  if (seed % 3 !== 1) {
    still.rect(x, top, wide, 1, beam);
    if (high > 15) still.rect(x, top + 9, wide, 1, beam);
    still.line(x, top + 8, x + 3, top + 1, beam);
    still.line(x + wide - 1, top + 8, x + wide - 4, top + 1, beam);
  }
  if (rise > 8) pane(still, here, Math.round(middle), top - Math.round(rise * 0.36), 2, 3);
  windows(still, here, x + 1, top + 2, wide - 2, high - 3);
}

/** A house that turns its roof to the water. */
function eaves(still: Field, here: Town, x: number, wide: number, high: number, rise: number, seed: number, left: boolean) {
  const { quay, roofs } = here;
  const top = quay - high;
  const wall = seed % 2 ? 2 : 1;
  still.rect(x, top, wide, high, wall);
  for (let k = 0; k <= rise; k++) {
    const slope = Math.round((k / rise) * 5);
    const [from, to] = [x - 1 + slope, x + wide - slope];
    for (let at = from; at <= to; at++) {
      const near = left ? (at - from) / (to - from) : (to - at) / (to - from);
      still.dot(at, top - k, k === rise ? 8 : k === 0 ? 1 : (k + (at >> 1)) % 3 === 0 ? 2 : mix(2.4 + near * 2.2, at, top - k, 0.9));
      if (at >= 0 && at < roofs.length) roofs[at] = Math.min(roofs[at], top - k);
    }
    still.dot(left ? to : from, top - k, 7);
  }
  // Chimneys and dormers.
  for (const part of [0.16, 0.78]) {
    const at = Math.round(x + wide * part);
    still.rect(at, top - rise - 5, 4, 7, 1);
    still.rect(at - 1, top - rise - 6, 6, 1, 6);
    still.rect(left ? at + 3 : at, top - rise - 5, 1, 7, 6);
  }
  if (rise > 8) {
    const many = Math.floor(wide / 11);
    for (let k = 0; k < many; k++) {
      const at = Math.round(x + (wide * (k + 0.5)) / many) - 2;
      still.poly([[at - 1, top - 2], [at - 1, top - 6], [at + 2, top - 10], [at + 5, top - 6], [at + 5, top - 2]], 1);
      still.line(at - 2, top - 5, at + 1, top - 9, left ? 4 : 7);
      still.line(at + 5, top - 5, at + 2, top - 9, left ? 7 : 4);
      pane(still, here, at + 1, top - 5, 2, 3);
    }
  }
  windows(still, here, x + 1, top + 3, wide - 2, high - 4);
}

function windows(still: Field, here: Town, x: number, y: number, wide: number, high: number) {
  const many = Math.max(Math.floor(wide / 5), 1);
  const from = x + Math.round((wide - (many * 5 - 3)) / 2);
  for (let j = y; j + 4 <= y + high; j += 8) for (let k = 0; k < many; k++) pane(still, here, from + k * 5, j, 2, 4);
}

function pane(still: Field, here: Town, x: number, y: number, wide: number, high: number) {
  if (x < 1 || x + wide >= still.width) return;
  still.rect(x, y, wide, high, 0);
  here.panes.push({ x, y, wide, high, since: -99 });
}

/** The clock tower. Its face is the brightest thing in the night. */
function tower(still: Field, here: Town, x: number, face: number) {
  const { clock, quay, roofs } = here;
  const { r } = clock;
  [clock.x, clock.y] = [x, face];
  const half = r + 3;
  const top = face - r - 6;
  const roof = Math.min(top - 14, 32);
  for (let y = top; y < quay; y++) {
    for (let i = -half; i <= half; i++) still.dot(x + i, y, i === -half ? 6 : i < -half + 3 ? 3 : i > half - 4 ? 0 : noise(((x + i) >> 1) * 37 + (y >> 1) * 91) > 0.88 ? 2 : 1);
  }
  // The roof, bright on one side and black on the other, with four little ones at its foot.
  for (let k = 0; k < roof; k++) {
    const wide = (half + 1) * (1 - k / roof) ** 1.35;
    for (let i = -Math.round(wide); i <= Math.round(wide); i++) {
      const part = (i + wide) / (2 * wide + 0.01);
      still.dot(x + i, top - 1 - k, i === -Math.round(wide) ? 8 : part < 0.45 ? mix(4.6 - part * 5 - ((k % 4) === 0 ? 1.4 : 0), x + i, top - k, 0.9) : 1);
    }
  }
  still.rect(x, top - roof - 4, 1, 5, 9);
  still.rect(x - 1, top - roof - 2, 3, 1, 9);
  for (const side of [-1, 1]) {
    const at = x + side * (half + 1);
    still.rect(at - 2, top - 3, 5, 6, 1);
    still.rect(at - 2, top - 3, 1, 6, 6);
    for (let k = 0; k < 11; k++) {
      const wide = k < 4 ? 2 : k < 8 ? 1 : 0;
      still.rect(at - wide, top - 4 - k, wide * 2 + 1, 1, 1);
      still.dot(at - wide, top - 4 - k, 7);
    }
  }
  for (const [y, wide] of [[top + 1, half + 3], [face + r + 4, half + 1], [face + r + 6, half + 1], [quay - 10, half + 2]]) {
    still.rect(x - wide, y, wide * 2 + 1, 1, 6);
    still.rect(x - wide, y + 1, wide * 2 + 1, 1, 0);
  }
  for (let j = -r - 2; j <= r + 2; j++) {
    for (let i = -r - 2; i <= r + 2; i++) {
      const far = Math.hypot(i, j);
      if (far > r + 2.3) continue;
      still.dot(x + i, face + j, far > r + 1.2 ? 8 : far > r + 0.2 ? 0 : mix(13.2 - 0.1 * Math.max(i + j, 0) - (far > r - 1 ? 1 : 0), x + i, face + j, 0.5));
    }
  }
  for (let k = 0; k < 12; k++) {
    const [sin, cos] = [Math.sin((k * Math.PI) / 6), Math.cos((k * Math.PI) / 6)];
    for (const long of k % 3 ? [1.8] : [1.8, 2.8, 3.8]) still.dot(Math.round(x + sin * (r - long)), Math.round(face - cos * (r - long)), 5);
  }
  for (const side of [-9, -2, 5]) for (let y = face + r + 10; y + 11 < quay - 10; y += 17) pane(still, here, x + side, y, 4, 11);
  for (let i = x - half - 3; i <= x + half + 3; i++) if (i >= 0 && i < roofs.length) roofs[i] = Math.min(roofs[i], top - 2);
}

function water(still: Field, { quay }: Town) {
  const { width, height } = still;
  for (let x = 0; x < width; x++) {
    still.dot(x, quay, 7);
    for (let k = 1; k < 5; k++) still.dot(x, quay + k, (x + (k > 2 ? 4 : 0)) % 9 === 0 || k === 2 ? 1 : 3);
    still.dot(x, quay + 5, 0);
    for (let y = quay + 6; y < height; y++) still.dot(x, y, mix(3.6 - 2.6 * ((y - quay) / (height - quay)) + (wavy(x / 11, y >> 1) - 0.5) * 2, x, y));
  }
}
