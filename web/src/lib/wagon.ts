// The night of one block: the train of the explorer, so close that a single wagon fills the picture. Blood stands in it as
// high as the block was full. The wagon behind it and the one before it are the blocks around it, and where a slot had no
// block there is no wagon.

import type { Place, Show } from "./panorama";
import { Field, mix, noise, wavy } from "./pixels";
import { hills, moon } from "./scenery";
import { BRIM } from "./viaduct";

/** What is known of a wagon: how many transactions, `null` for a slot without a block, or nothing yet. */
export type Load = number | null | undefined;
type Box = { left: number; top: number; wide: number; high: number };

const [WIDE, HIGH, GAP] = [78, 47, 9];
/** Pixels between the body and the rails, the radius of a wheel, and how fast the ground runs. */
const [UNDER, WHEEL, FAST] = [14, 7, 34];
const POLES = 92;

export class Wagon implements Show {
  glow = 6.4;
  stale = false;
  /** Where the wagons behind, here and before are, for what the page lays over them. */
  boxes: Box[] = [];
  width = 0;
  height = 0;
  built?: () => void;
  private loads: Load[] = [undefined, undefined, undefined];
  /** How high the blood stands right now. It rises to where it belongs. */
  private levels = [0, 0, 0];
  private rails = 0;
  private x = 0;
  private firs = new Field(0, 0);
  private wall = new Field(0, 0);

  /** The wagon behind, this one, and the one before it. */
  load(loads: Load[]) {
    this.loads = loads;
  }

  build(still: Field, { room, phone }: Place) {
    const { width, height } = still;
    [this.width, this.height] = [width, height];
    this.rails = height - (phone ? 26 : 22);
    this.x = (width - WIDE) >> 1;
    const top = this.rails - UNDER - HIGH;
    moon(still, Math.round(phone ? width * 0.8 : room.right - 22), Math.round(top - (phone ? 6 : 14)), phone ? 17 : 24);
    hills(still, this.rails - 22, 15, 33, 2, 5);
    this.boxes = [-1, 0, 1].map((side) => ({ left: this.x + side * (WIDE + GAP), top, wide: WIDE, high: this.rails - top }));
    this.firs = forest(width + 40, 40);
    this.wall = stones(Math.ceil((width + 36) / 12) * 12, height - this.rails);
    this.built?.();
  }

  paint(field: Field, seconds: number, step: number) {
    const { rails } = this;
    const way = seconds * FAST;
    roll(field, this.firs, way * 0.28, rails - this.firs.height + 3);
    this.wires(field, way);
    roll(field, this.wall, way, rails);
    // A joint of the rails lifts the body a little.
    const jolt = way % 60 < 3 ? 1 : 0;
    this.boxes.forEach(({ left }, i) => {
      const load = this.loads[i];
      if (load === null) return field.rect(left - GAP, rails - 10, WIDE + GAP * 2, 2, 4);
      const wish = load === undefined ? 0 : 0.06 + 0.94 * Math.min(load / BRIM, 1);
      this.levels[i] += (wish - this.levels[i]) * Math.min(step * 1.6, 1);
      this.wagon(field, left, this.levels[i], i === 1, load ?? 0, jolt, seconds, way);
    });
  }

  private wires(field: Field, way: number) {
    const { rails } = this;
    const top = rails - 78;
    for (let x = -Math.round(way * 0.7) % POLES; x < field.width + POLES; x += POLES) {
      field.rect(x, top, 2, 78, 1);
      field.rect(x, top, 1, 78, 4);
      field.rect(x - 6, top + 5, 14, 1, 3);
      field.rect(x - 4, top + 10, 10, 1, 3);
      for (let k = 0; k < POLES; k += 1) {
        const sag = Math.round(7 * (1 - (2 * k / POLES - 1) ** 2));
        field.dot(x + 6 + k, top + 5 + sag, 2);
        field.dot(x + 5 + k, top + 10 + sag, 2);
      }
    }
  }

  private wagon(field: Field, x: number, level: number, mine: boolean, many: number, jolt: number, seconds: number, way: number) {
    const { rails } = this;
    const floor = rails - UNDER + jolt;
    const top = floor - HIGH;
    const [frame, light, cap] = mine ? [3, 11, 13] : [2, 6, 8];
    const [left, right] = [x + 5, x + WIDE - 6];
    // Coupling and buffers.
    field.rect(x - GAP, floor + 5, GAP, 1, 5);
    field.rect(x - 3, floor + 2, 3, 6, 1);
    field.rect(x - 4, floor + 2, 1, 6, 6);
    field.rect(x + WIDE, floor + 2, 3, 6, 1);
    field.rect(x + WIDE + 3, floor + 2, 1, 6, 6);
    // The glass, and the blood in it.
    const inside = HIGH - 9;
    const base = floor - 3;
    field.rect(left, base - inside, right - left + 1, inside, 1);
    const high = level * inside;
    if (level > 0.02) {
      for (let k = left; k <= right; k++) {
        const wave = Math.sin(k * 0.16 + seconds * 2.1) * 0.9 + Math.sin(k * 0.07 - seconds * 1.3) * 0.9;
        const at = Math.min(Math.max(Math.round(high + wave), 1), inside);
        for (let j = 0; j < at; j++) {
          const deep = at - j;
          field.dot(k, base - 1 - j, deep === 1 ? (mine ? 11 : 9) : deep === 2 && mine ? 9 : mix((mine ? 8.2 : 6) - 2.4 * (deep / inside) - (k > right - 6 ? 0.8 : 0), k, base - j));
        }
      }
      // One bubble for every forty transactions.
      const bubbles = Math.min(Math.ceil(many / 40), 34);
      for (let i = 0; i < bubbles; i++) {
        const rise = (seconds * (3 + noise(i * 7 + 1) * 5) + noise(i * 7 + 2) * 60) % Math.max(high - 3, 1);
        const bx = left + 3 + Math.floor(noise(i * 7 + 3) * (right - left - 6)) + Math.round(Math.sin(seconds * 1.4 + i) * 0.8);
        const by = base - 2 - Math.round(rise);
        field.dot(bx, by, mine ? 10 : 8);
        if (noise(i * 7 + 4) > 0.6) field.dot(bx + 1, by, mine ? 9 : 7);
      }
    }
    // Light on the glass, and a mark at every quarter.
    for (let j = 2; j < inside - 2; j++) {
      const k = left + 9 + ((inside - j) >> 1);
      for (const at of [k, k + 1, k + 4]) {
        const [px, py] = [at, base - inside + j];
        const behind = px >= 0 && px < field.width && py >= 0 ? field.at[py * field.width + px] : 0;
        field.dot(px, py, Math.min(behind + 1, 12));
      }
    }
    for (let q = 1; q < 4; q++) field.rect(right - (q === 2 ? 7 : 4), base - Math.round((inside * q) / 4), q === 2 ? 7 : 4, 1, mine ? 12 : 7);
    // Iron around it.
    field.rect(x, top + 2, 5, HIGH - 2, frame);
    field.rect(x + WIDE - 5, top + 2, 5, HIGH - 2, frame);
    field.rect(x, top + 2, 1, HIGH - 2, light);
    field.rect(x + WIDE - 5, top + 2, 1, HIGH - 5, light);
    field.rect(x + 4, top + 5, 1, HIGH - 8, 1);
    field.rect(x + 4, top + 2, WIDE - 8, 4, frame);
    field.rect(x + 1, top + 2, WIDE - 2, 1, light);
    field.rect(x + 5, top + 5, WIDE - 10, 1, 1);
    for (const px of [x - 1, x + WIDE - 6]) {
      field.rect(px, top, 7, 2, light);
      field.rect(px + 1, top - 1, 5, 1, cap);
    }
    for (let k = x + 12; k < x + WIDE - 8; k += 9) field.dot(k, top + 4, light);
    for (let j = top + 9; j < floor - 4; j += 8) {
      field.dot(x + 2, j, light);
      field.dot(x + WIDE - 3, j, light);
    }
    field.rect(x, floor - 3, WIDE, 4, frame);
    field.rect(x, floor - 3, WIDE, 1, light);
    // Beam, springs and wheels.
    field.rect(x + 2, floor + 1, WIDE - 4, 3, 1);
    field.rect(x + 2, floor + 3, WIDE - 4, 1, 5);
    for (const middle of [x + 16, x + WIDE - 17]) {
      const y = rails - WHEEL;
      field.rect(middle - 9, floor + 4, 19, 1, 6);
      field.rect(middle - 6, floor + 5, 13, 1, 4);
      for (let dy = -WHEEL; dy <= WHEEL; dy++) {
        for (let dx = -WHEEL; dx <= WHEEL; dx++) {
          const far = Math.hypot(dx, dy);
          if (far > WHEEL + 0.2) continue;
          const spoke = Math.abs(Math.sin(2.5 * (Math.atan2(dy, dx) - way / WHEEL))) < 0.24;
          field.dot(middle + dx, y + dy, far > WHEEL - 1.6 ? (dy < -2 ? light : 5) : far < 2 ? (mine ? 9 : 6) : spoke ? (mine ? 7 : 5) : 1);
        }
      }
    }
  }
}

/** Lays a strip that joins at its ends over the whole width, `along` pixels further. */
function roll(field: Field, strip: Field, along: number, y: number) {
  const at = Math.round(along) % strip.width;
  field.lay(strip, -at, y);
  field.lay(strip, strip.width - at, y);
}

/** Firs in two rows, black before the sky. */
function forest(width: number, height: number): Field {
  const strip = new Field(width, height);
  for (const [row, many, ink, rim] of [[0, 0.09, 3, 4], [1, 0.12, 1, 3]] as const) {
    for (let i = 0; i < width * many; i++) {
      const n = i * 5 + row * 991;
      const x = Math.floor(noise(n) * width);
      const high = Math.round(height * (row ? 0.42 : 0.62) * (0.6 + 0.4 * noise(n + 1)));
      for (let j = 0; j < high; j++) {
        const half = Math.round(((j % 5) + 1) * 0.5 + j * 0.17);
        for (let k = -half; k <= half; k++) strip.dot((x + k + width) % width, height - high + j, k === -half ? rim : ink);
      }
    }
  }
  for (let x = 0; x < width; x++) strip.rect(x, height - 3, 1, 3, 1);
  return strip;
}

/** The rails and the wall they lie on. */
function stones(width: number, height: number): Field {
  const strip = new Field(width, height, 1);
  strip.rect(0, 0, width, 1, 11);
  strip.rect(0, 1, width, 1, 6);
  strip.rect(0, 2, width, 1, 0);
  for (let x = 0; x < width; x += 12) strip.rect(x, 2, 6, 1, 4);
  for (let y = 4; y < height; y++) {
    const course = (y - 4) >> 2;
    for (let x = 0; x < width; x++) {
      const at = x + (course & 1) * 6;
      const joint = (y - 4) % 4 === 0 || at % 12 === 0;
      strip.dot(x, y, joint ? 0 : noise(Math.floor((at % width) / 12) * 37 + course * 911) > 0.6 ? 2 : 1 + (wavy(x / 5, course) > 0.8 ? 1 : 0));
    }
  }
  strip.rect(0, 3, width, 1, 5);
  return strip;
}
