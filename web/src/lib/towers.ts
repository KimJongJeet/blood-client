// Towers of stone with a bowl of blood on them. In the front of each is a frame for a picture, and under it a stone for a
// name: the page lays both over it. And the drops that fly between them.

import { type Field, mix, noise } from "./pixels";

export type Spot = { left: number; top: number; wide: number; high: number };
export type Standing = { frame: Spot; stone: Spot };
/** On which side of a tower the moon stands. */
type Lit = 1 | -1;

const [BOWL, DEEP] = [44, 14];

/** The measures of a tower that stands on row `ground`: its frame, its stone, its width, its top, and the rim of its bowl. */
export function measures(ground: number, phone: boolean) {
  const [side, stone, wide] = phone ? [28, 23, 46] : [22, 15, 44];
  const top = ground - stone - side - 12;
  return { side, stone, wide, top, rim: top - DEEP };
}

export function tower(still: Field, x: number, ground: number, phone: boolean, lit: Lit): Standing {
  const { side, stone, wide, top } = measures(ground, phone);
  const [half, foot] = [wide >> 1, ground - stone];
  for (let y = top; y < ground; y++) {
    const base = y >= foot;
    const out = half + (base ? 4 : y < top + 3 ? 3 : 0);
    const course = (y - top) >> 2;
    for (let k = -out; k <= out; k++) {
      const near = (k * lit + out) / (2 * out);
      const at = k + 64 + (course & 1) * 5;
      const joint = (y - top) % 4 === 3 || at % 10 === 0;
      let shade = 1 + near * 3.1 + (noise(Math.floor(at / 10) * 37 + course * 911 + lit) - 0.5) * 1.1;
      if (joint) shade -= 1.5;
      if (base) shade = 0.6 + near * 1.2;
      if (k * lit === out) shade = 11;
      else if (k * lit === out - 1) shade = 6;
      still.dot(x + k, y, mix(Math.max(shade, 0), x + k, y));
    }
  }
  still.rect(x - half - 3, top, wide + 7, 1, 11);
  still.rect(x - half - 3, top + 3, wide + 7, 1, 0);
  still.rect(x - half - 4, foot, wide + 9, 1, 8);
  const frame = { left: x - (side >> 1), top: foot - side - 5, wide: side, high: side };
  still.rect(frame.left - 2, frame.top - 2, side + 4, side + 4, 0);
  still.rect(frame.left - 2, frame.top - 2, side + 4, 1, 12);
  still.rect(frame.left - 2, frame.top - 2, 1, side + 4, lit > 0 ? 7 : 12);
  still.rect(frame.left + side + 1, frame.top - 2, 1, side + 4, lit > 0 ? 12 : 7);
  still.rect(frame.left - 2, frame.top + side + 1, side + 4, 1, 7);
  return { frame, stone: { left: x - half - 4, top: foot, wide: wide + 8, high: stone } };
}

/** The bowl on it, for `paint`. What is in it stands higher in the middle right after something fell in: that is `stir`. */
export function bowl(field: Field, x: number, rim: number, lit: Lit, full: boolean, seconds: number, stir = 0) {
  const half = BOWL >> 1;
  if (full) {
    for (let k = -half + 3; k <= half - 3; k++) {
      const wave = Math.sin(k * 0.45 + seconds * 3) * 0.5 + stir * Math.cos((k / half) * 4.6) * 1.3;
      const top = rim + 1 - Math.round(wave + 0.6);
      for (let y = top; y < rim + 5; y++) field.dot(x + k, y, y === top ? 11 : 8);
    }
  } else field.rect(x - half + 3, rim + 2, BOWL - 5, 3, 0);
  for (let j = 0; j < DEEP; j++) {
    const out = Math.round(j < 3 ? half - (j === 0 ? 0 : 1) : j > DEEP - 3 ? half * 0.42 + (j - DEEP + 3) * 2 : half * Math.sqrt(1 - ((j - 2) / (DEEP - 3)) ** 2) + 1);
    for (let k = -out; k <= out; k++) {
      if (j < 2 && Math.abs(k) < half - 2) continue;
      const near = (k * lit + out) / (2 * out);
      const shade = j === 2 ? 6 + near * 5 : 2.6 + near ** 2 * 4.8 - j * 0.14;
      field.dot(x + k, rim + j, k * lit === out ? 12 : mix(shade, x + k, rim + j));
    }
  }
}

/** A drop of radius `r` with its head to where it flies. */
export function drop(field: Field, x: number, y: number, angle: number, r: number) {
  const [c, s] = [Math.cos(angle), Math.sin(angle)];
  const [long, reach] = [r * 2.5, Math.ceil(r * 2.6) + 2];
  const [x0, y0] = [Math.round(x), Math.round(y)];
  for (let dy = -reach; dy <= reach; dy++) {
    for (let dx = -reach; dx <= reach; dx++) {
      const u = dx * c + dy * s;
      const v = dy * c - dx * s;
      if (u > r || u < -long) continue;
      const half = u >= 0 ? Math.sqrt(r * r - u * u) : r * Math.cos((-u / long) * 1.5708) ** 1.6;
      const inside = half - Math.abs(v);
      if (inside < -1.2) continue;
      if (inside < 0) {
        field.dot(x0 + dx, y0 + dy, 2);
        continue;
      }
      // Light from above and from behind it.
      const light = (-dy - dx * 0.35) / r;
      const shine = Math.hypot(dx + r * 0.28, dy + r * 0.34);
      field.dot(x0 + dx, y0 + dy, shine < r * 0.2 ? 13 : inside < 1.1 && light > 0.35 ? 11 : mix(7.6 + light * 1.3, x0 + dx, y0 + dy));
    }
  }
}
