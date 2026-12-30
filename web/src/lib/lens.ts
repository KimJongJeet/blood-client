// The night of /verify: a magnifying glass over the block on the table. Every cell under it is a shred. They swim in as they
// came, dark, and light up from the middle on while the signatures are checked. The rim has an arc for each of the five steps.

import { SET, tally } from "./block";
import type { Block } from "./feed-types";
import type { Place, Show } from "./panorama";
import { type Field, mix, noise } from "./pixels";

/** Seconds a cell swims, seconds the cells of one reading are spread over, and by how much they miss that beat. */
const SWIM = 0.9;
const SPREAD = 0.7;
const STRAY = 0.3;
/** How much of a block may light up in a second, and how many cells do at the same time. */
const REACTION = 0.65;
const FRONT = 2 * SET;
/** Seconds the last block takes to leave. */
const LEAVE = 0.7;
/** Where the handle points, and the pixels of the rim: a dark track with the arcs, and the frame around it. */
const HANDLE = [0.74, 0.67];
const TRACK = 5;
const RIM = 12;
/** The largest cell. */
const LARGE = 7;

/** Four inks for a cell: its dent, its body, the side in the light, and its corners. */
const LOOK = { dark: [1, 4, 6, 2], bright: [4, 8, 10, 6], hot: [10, 12, 13, 10] };
type Look = keyof typeof LOOK;

type Fill = { slot: number; lands: Float64Array; full: number; bright: number };

/** The pixels of a cell of every size, as places from its upper left corner with one of the four inks. */
const CELLS = Array.from({ length: LARGE + 1 }, (_, size) => {
  const [middle, reach] = [(size - 1) / 2, size / 2];
  const dots: [x: number, y: number, ink: number][] = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const [dx, dy] = [x - middle, y - middle];
      const far = Math.hypot(dx, dy);
      if (size > 3 && far > reach + 0.1) continue;
      const corner = size === 3 && dx !== 0 && dy !== 0;
      dots.push([x, y, corner ? 3 : size > 2 && far < reach * 0.46 ? 0 : dx + dy < -reach * 0.25 ? 2 : 1]);
    }
  }
  return dots;
});

export class Lens implements Show {
  glow = 3.4;
  drops = 0;
  private now: Fill | null = null;
  private before: { fill: Fill; at: number } | null = null;
  private goal = 0;
  /** How far each of the five steps is, and how far its arc shows it. */
  private steps = [0, 0, 0, 0, 0];
  private arcs = [0, 0, 0, 0, 0];
  private x = 0;
  private y = 0;
  private reach = 1;
  private width = 0;
  private held = -1;
  private shine: [x: number, y: number][] = [];
  private track: { x: number; y: number; step: number; along: number }[] = [];

  /** Stars shine beside the glass and its handle, not through them. */
  sky(x: number, y: number) {
    const [dx, dy] = [x - this.x, y - this.y];
    const beside = Math.abs(dy * HANDLE[0] - dx * HANDLE[1]) > 11 || dx * HANDLE[0] + dy * HANDLE[1] < 0;
    return beside && Math.hypot(dx, dy) > this.reach + RIM + 1;
  }

  /** Takes in what is known about the block. `calm` puts every cell in its place at once. */
  pour(block: Block, seconds: number, calm: boolean) {
    if (this.now?.slot !== block.slot) {
      if (this.now) this.before = { fill: this.now, at: seconds };
      this.now = { slot: block.slot, lands: new Float64Array(block.have.length * SET).fill(Infinity), full: 0, bright: 0 };
      this.held = -1;
    }
    const { lands } = this.now;
    const fresh: number[] = [];
    for (let i = 0; i < lands.length; i++) if (lands[i] === Infinity && (block.have[Math.floor(i / SET)] >>> i % SET) & 1) fresh.push(i);
    fresh.forEach((i, k) => (lands[i] = calm ? 0 : seconds + SWIM + (k / fresh.length) * SPREAD + noise(i) * STRAY));
    if (fresh.length && !calm) this.now.full = seconds + SWIM + SPREAD + STRAY;
    if (fresh.length) this.drops = 4;
    const { sets, shreds, all, signatures, checked, sealed, entries } = tally(block);
    this.goal = signatures ? checked / signatures : 0;
    if (calm) this.now.bright = this.goal;
    this.steps = [all ? shreds / all : 0, sets ? sealed / sets : 0, entries ? 1 : 0, this.goal, block.heir ? 1 : 0];
  }

  /** The shred at a place in the picture. Its cell gets a frame until another place is asked for. */
  at(x: number, y: number): { shred: number; x: number; y: number } | null {
    this.held = -1;
    const cells = this.now?.lands.length ?? 0;
    if (!cells || Math.hypot(x - this.x, y - this.y) > this.reach) return null;
    let best = this.pitch(cells) ** 2;
    for (let i = 0; i < cells; i++) {
      const [far, turn] = [this.reach * 0.97 * Math.sqrt((i + 0.5) / cells), i * 2.399963];
      const off = (this.x + Math.cos(turn) * far - x) ** 2 + (this.y + Math.sin(turn) * far - y) ** 2;
      if (off < best) [best, this.held] = [off, i];
    }
    if (this.held < 0) return null;
    const [far, turn] = [this.reach * 0.97 * Math.sqrt((this.held + 0.5) / cells), this.held * 2.399963];
    return { shred: this.held, x: this.x + Math.cos(turn) * far, y: this.y + Math.sin(turn) * far };
  }

  leave() {
    this.held = -1;
    return null;
  }

  /** Pixels across the picture. */
  get wide() {
    return this.width;
  }

  /** Pixels from one cell to the next if so many fill the glass. */
  private pitch(cells: number) {
    return this.reach * 0.97 * Math.sqrt(Math.PI / cells);
  }

  build(still: Field, { room, phone }: Place) {
    this.width = still.width;
    const [wide, high] = [room.right - room.left, room.bottom - room.top];
    // The handle runs out of the picture at the lower right, so the glass stands to the left of the middle.
    this.reach = Math.floor(Math.min(wide * 0.92, phone ? high : still.height - 22) / 2) - RIM;
    this.x = Math.round(room.left + wide * (phone ? 0.47 : 0.48));
    this.y = Math.round(phone ? room.top + this.reach + RIM : still.height * 0.485);
    const { x: cx, y: cy, reach } = this;
    this.shine = [];
    this.track = [];
    const [ux, uy] = HANDLE;
    for (let y = 0; y < still.height; y++) {
      for (let x = 0; x < still.width; x++) {
        const [dx, dy] = [x - cx, y - cy];
        const far = Math.hypot(dx, dy);
        const along = dx * ux + dy * uy;
        const across = dy * ux - dx * uy;
        const lit = -(dx * 0.62 + dy * 0.78) / Math.max(far, 1);
        if (far < reach) {
          // Under the glass it is lit from below, and dark towards its edge.
          still.dot(x, y, mix(0.7 + 2.7 * (1 - (far / reach) ** 2), x, y));
          if (Math.abs(far - reach * 0.9) < 1 && lit > 0.8 && lit < 0.985) this.shine.push([x, y]);
        } else if (far < reach + TRACK) {
          still.dot(x, y, 1);
          if (far >= reach + 1 && far < reach + TRACK - 2) {
            // Clockwise from the top, with a gap after every arc.
            const turn = ((Math.atan2(dx, -dy) / (2 * Math.PI) + 1) % 1) * 5;
            const [step, part] = [Math.floor(turn), turn % 1];
            if (part > 0.03 && part < 0.97) this.track.push({ x, y, step, along: (part - 0.03) / 0.94 });
          }
        } else if (far < reach + RIM) {
          // The frame is round: its outer half looks into the light where its inner half looks away from it.
          const t = (far - reach - TRACK) / (RIM - TRACK);
          still.dot(x, y, mix(8.6 + 3.6 * lit * (t * 2 - 0.7) + 2.2 * Math.sin(t * Math.PI), x, y));
        } else if (along > 0 && Math.abs(across) < (along < reach + RIM + 11 ? 7 : 10)) {
          const collar = along < reach + RIM + 11;
          const t = across / (collar ? 7 : 10);
          const round = 1 - (t + 0.35) ** 2 * 0.95;
          const ring = collar ? along % 5 < 1.4 : along - reach - RIM - 11 < 2 || (along % 13 < 1.2 && along < reach + RIM + 90);
          still.dot(x, y, mix((collar ? 6.4 + 5.4 * round : 2.4 + 5.6 * round) - (ring ? 2.4 : 0), x, y));
        } else {
          const glow = 2.4 * Math.exp(-(far - reach - RIM) / 13);
          if (glow > 0.3) still.dot(x, y, mix(Math.max(still.at[y * still.width + x], 0) + glow, x, y));
        }
      }
    }
  }

  paint(field: Field, seconds: number, step: number) {
    if (this.before) {
      const gone = (seconds - this.before.at) / LEAVE;
      if (gone < 1) this.cells(field, this.before.fill, seconds, gone);
      else this.before = null;
    }
    if (this.now) {
      if (seconds > this.now.full) this.now.bright = Math.min(this.goal, this.now.bright + step * REACTION);
      this.cells(field, this.now, seconds, 0);
    }
    for (const [x, y] of this.shine) field.dot(x, y, 12);
    this.arcs.forEach((arc, i) => {
      // The arc of the signatures goes with the cells that light up, and an empty one is empty at once.
      const goal = i === 3 ? (this.now?.bright ?? 0) : this.steps[i];
      this.arcs[i] = goal < arc ? goal : arc + (goal - arc) * (1 - Math.exp(-step * 5));
    });
    for (const { x, y, step: at, along } of this.track) field.dot(x, y, along < this.arcs[at] - 0.004 ? 9 : 3);
  }

  private cells(field: Field, { lands, bright }: Fill, seconds: number, gone: number) {
    const { x: cx, y: cy, reach } = this;
    const count = lands.length;
    const size = Math.min(Math.max(Math.floor(this.pitch(count) - 0.35), 1), LARGE);
    const dots = CELLS[size];
    const half = (size - 1) / 2;
    const front = bright * (count + FRONT);
    const edge = (reach - half) ** 2;
    const wash = gone * gone * reach * 2.3;
    for (let i = 0; i < count; i++) {
      const wait = lands[i] - seconds;
      if (wait > SWIM) continue;
      const [far, turn] = [reach * 0.97 * Math.sqrt((i + 0.5) / count), i * 2.399963];
      let x = Math.cos(turn) * far + Math.sin(seconds * 0.8 + i * 1.7) * 0.55 - wash;
      let y = Math.sin(turn) * far + Math.cos(seconds * 0.7 + i * 2.3) * 0.55 + wash * (0.3 + noise(i) * 0.4);
      const swims = wait > 0;
      if (swims) {
        // In from the upper right, in an arc.
        const t = (wait / SWIM) ** 2;
        x += reach * 1.9 * t;
        y -= reach * (0.7 + noise(i + 9) * 0.7) * t * (1.6 - t);
      }
      if (x * x + y * y > edge) continue;
      const turned = (front - i) / FRONT;
      const look: Look = i === this.held && !gone ? "hot" : swims ? "bright" : turned > 0.2 && turned < 0.7 ? "hot" : turned >= 0.7 ? "bright" : "dark";
      const inks = LOOK[look];
      const [left, top] = [Math.round(cx + x - half), Math.round(cy + y - half)];
      for (const [dx, dy, ink] of dots) field.dot(left + dx, top + dy, inks[ink]);
      if (i === this.held && !gone) for (let k = -1; k <= size; k++) for (const [fx, fy] of [[k, -2], [k, size + 1], [-2, k], [size + 1, k]]) field.dot(left + fx, top + fy, 13);
    }
  }
}
