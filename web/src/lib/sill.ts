// The night of /clients: a rack of blood tubes before the moon, one for every client that the nodes of Solana run. Each has
// the colour of a real one and is as full as the client has nodes, and the pipe above lets a drop go into it whenever one of
// those nodes answers.

import { capColour } from "./clients";
import type { Place, Show } from "./panorama";
import { type Field, INK, mix, noise, SPILL } from "./pixels";
import { hills, moon } from "./scenery";

type Tube = { id: number; goal: number; level: number; unrest: number; lift: number };
type Drop = { tube: number; beside: number; at: number };

/** Rows of the coloured ring around the mouth of a tube, and pixels a chosen one is pulled up. */
const RING = 6;
const PULLED = 5;
/** How far above the tubes the pipe lies, and where its taps end. */
const PIPE = 15;
const TAP = 7;
/** Pixels a second, every second. */
const GRAVITY = 210;
/** Pixels under the tubes, for the lines about them. On a phone those stand below the picture. */
const UNDER = { wide: 36, phone: 11 };

/** Three inks of its own for every tube: the colour in the light, the colour, and the colour in the shade. */
const ring = (tube: number) => INK.length + tube * 3;
function dye(tube: number, hex: string) {
  const parts = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  [(part: number) => part + (255 - part) * 0.45, (part: number) => part, (part: number) => part * 0.6].forEach((of, i) => {
    const [r, g, b] = parts.map((part) => Math.round(of(part)));
    SPILL[ring(tube) + i] = 0xff000000 | (b << 16) | (g << 8) | r;
  });
}

export class Sill implements Show {
  glow = 4;
  stale = false;
  chosen = 0;
  private tubes: Tube[] = [];
  private falling: Drop[] = [];
  private width = 0;
  private left = 0;
  private pitch = 1;
  private wide = 9;
  private top = 0;
  private foot = 1;

  /** The clients and how many nodes run each of them, most first. */
  set(clients: [id: number, nodes: number][]) {
    const most = Math.max(...clients.map(([, nodes]) => nodes), 1);
    if (clients.length !== this.tubes.length) this.stale = true;
    const had = new Map(this.tubes.map((tube) => [tube.id, tube]));
    this.tubes = clients.map(([id, nodes], i) => {
      dye(i, capColour(id));
      return { ...(had.get(id) ?? { id, level: 0, unrest: 0, lift: 0 }), goal: nodes / most };
    });
  }

  /** A node of that client answers at `at`, in seconds. */
  drop(id: number, at: number) {
    const tube = this.tubes.findIndex((one) => one.id === id);
    if (tube >= 0 && this.falling.length < 160) this.falling.push({ tube, beside: noise(at * 1000) - 0.5, at });
  }

  /** The tube at a place in the picture, or -1. */
  at(x: number, y: number): number {
    const i = Math.floor((x - this.left) / this.pitch);
    return y > this.top - PULLED && i >= 0 && i < this.tubes.length ? i : -1;
  }

  /** Pixels across the picture. */
  get across() {
    return this.width;
  }

  build(still: Field, { words, room, phone }: Place) {
    this.width = still.width;
    this.left = words.left;
    this.pitch = (still.width - 2 * words.left) / Math.max(this.tubes.length, 1);
    const wide = Math.min(Math.max(Math.floor(this.pitch * 0.62), 6), 15);
    this.wide = wide - (wide % 2 ? 0 : 1);
    this.foot = still.height - (phone ? UNDER.phone : UNDER.wide);
    this.top = Math.max((phone ? room.top : words.bottom + 5) + PIPE, this.foot - 100);

    moon(still, Math.round(still.width * 0.79), this.top - (phone ? 16 : 13), phone ? 24 : 33);
    hills(still, this.foot - 2, phone ? 22 : 34, 21, 1, 4);
    // What the rack stands on.
    for (let y = this.foot + 6; y < still.height; y++) for (let x = 0; x < still.width; x++) still.dot(x, y, y === this.foot + 6 ? 6 : y === this.foot + 7 ? 4 : noise(y * 911 + (x >> 2) * 37) > 0.9 ? 3 : 2);
    const end = still.width - this.left;
    for (const x of [this.left - 5, end + 2]) this.bone(still, x, this.bar - 2, this.foot + 4 - this.bar, true);

    // The pipe comes in from the right and ends at the first tube.
    const y = this.top - PIPE;
    const first = Math.round(this.left + this.pitch / 2) - 4;
    [10, 9, 8, 7, 11].forEach((ink, j) => still.rect(first + (j % 4 ? 0 : 1), y + j, still.width, 1, ink));
    still.rect(first - 1, y + 1, 1, 3, 11);
    for (let i = 0; i < this.tubes.length; i++) {
      const x = Math.round(this.left + (i + 0.5) * this.pitch) - 1;
      still.rect(x - 1, y - 1, 5, 7, 11);
      still.rect(x - 1, y - 1, 5, 1, 13);
      still.rect(x + 3, y, 1, 6, 9);
      still.rect(x, y + 6, 3, PIPE - TAP - 6, 10);
      still.rect(x + 2, y + 6, 1, PIPE - TAP - 6, 8);
    }
  }

  /** Where the bone lies that holds the tubes. */
  private get bar() {
    return Math.round(this.top + (this.foot - this.top) * 0.3);
  }

  /** A long bone with a knob at every corner. */
  private bone(field: Field, x: number, y: number, long: number, upright = false) {
    const put = (along: number, across: number, ink: number) => (upright ? field.dot(x + across, y + along, ink) : field.dot(x + along, y + across, ink));
    const shades = [11, 13, 11, 9];
    // With a dark line on both sides, so that it stands out before the moon.
    for (let i = 0; i < long; i++) for (let j = -1; j < 5; j++) put(i, j, j < 0 || j > 3 ? 1 : shades[j]);
    for (const end of [0, long - 1]) {
      for (const side of [-1, 4]) {
        for (let j = -3; j <= 3; j++) {
          for (let i = -3; i <= 3; i++) {
            const far = Math.hypot(i, j);
            if (far <= 3.2) put(end + i, side + j, i + j < -2 ? 13 : far > 2.5 && i + j > 1 ? 8 : i + j > 2 ? 9 : 12);
          }
        }
      }
    }
  }

  paint(field: Field, seconds: number, step: number) {
    const { tubes, falling, left, pitch, wide, top, foot } = this;
    if (!tubes.length) return;
    tubes.forEach((tube, i) => {
      tube.level += (tube.goal - tube.level) * (1 - Math.exp(-step * 1.7));
      tube.unrest *= Math.exp(-step * 2.4);
      tube.lift += ((i === this.chosen ? PULLED : 0) - tube.lift) * (1 - Math.exp(-step * 11));
      this.tube(field, tube, Math.round(left + (i + 0.5) * pitch - wide / 2), Math.round(tube.lift), i, seconds);
    });
    for (let k = falling.length - 1; k >= 0; k--) {
      const { tube, beside, at } = falling[k];
      const since = seconds - at;
      if (since < 0) continue;
      const one = tubes[tube];
      const goal = one ? this.surface(one) - Math.round(one.lift) : 0;
      const y = top - TAP + 1 + (GRAVITY / 2) * since * since;
      if (!one || y >= goal) {
        if (one) one.unrest = Math.min(one.unrest + 0.6, 1.5);
        falling.splice(k, 1);
        continue;
      }
      const x = Math.round(left + (tube + 0.5) * pitch + beside);
      // It falls in behind the ring.
      const mouth = top - Math.round(one.lift);
      for (let j = -2; j <= 1; j++) {
        const at = Math.round(y) + j;
        if (at >= top - TAP && (at < mouth + 1 || at >= mouth + RING)) field.rect(x, at, j < -1 ? 1 : 2, 1, j === 1 ? 10 : 9);
      }
    }
    // Blood runs through the pipe.
    const from = Math.round(left + pitch / 2) - 2;
    for (let i = 0; i < 14; i++) {
      const x = field.width - ((seconds * (24 + (i % 3) * 5) + i * 23) % (field.width - from));
      if (field.at[(top - PIPE + 2) * field.width + Math.round(x)] === 8) field.rect(Math.round(x), top - PIPE + 2, 3, 1, 10);
    }
    this.bone(field, left - 4, this.bar, field.width - 2 * left + 8);
    this.bone(field, left - 4, foot + 1, field.width - 2 * left + 8);
  }

  /** The height of the blood in a tube that is not pulled up. Even a single node leaves a little of it. */
  private surface({ level, goal }: Tube) {
    const [deepest, high] = [this.foot - 3, this.foot - this.top - RING - 5];
    return goal > 0 ? Math.min(deepest - Math.round(level * high), deepest) : this.foot;
  }

  private tube(field: Field, tube: Tube, x: number, lift: number, i: number, seconds: number) {
    const { wide } = this;
    const [top, foot] = [this.top - lift, this.foot - lift];
    const middle = (wide - 1) / 2;
    const surface = this.surface(tube) - lift;
    const chosen = i === this.chosen;
    for (let dx = 0; dx < wide; dx++) {
      const round = Math.round(middle + 0.5 - Math.sqrt(Math.max((middle + 0.5) ** 2 - (dx - middle) ** 2, 0)));
      const end = foot - round;
      const t = (dx + 0.5) / wide;
      const wall = dx === 0 || dx === wide - 1;
      const wave = surface + Math.round((0.35 + tube.unrest) * 0.8 * Math.sin(dx * 0.9 + seconds * (4 + tube.unrest * 3) + i));
      for (let y = top + RING; y <= end; y++) {
        let ink: number;
        if (wall || y === end) ink = dx < middle ? (chosen ? 13 : 11) : chosen ? 11 : 8;
        else if (y >= wave) {
          const deep = (y - wave) / Math.max(foot - wave, 8);
          ink = y === wave ? 11 : y === wave + 1 ? 9 : mix(8.7 - 2.4 * deep - (t > 0.74 ? 1.5 : 0) + (dx === 2 ? 1.4 : 0), x + dx, y);
        } else {
          // The night shows through, a little paler where the glass bends into the light.
          const behind = field.at[y * field.width + x + dx];
          ink = dx === 2 && y < foot - 14 ? Math.min(behind + 4, 13) : behind > 8 ? behind - 1 : Math.max(behind, 1);
        }
        field.dot(x + dx, y, ink);
      }
    }
    // Marks on the glass, ten from full to empty.
    for (let k = 1; k < 10; k++) field.rect(x + wide - 4, Math.round(top + RING + 5 + ((foot - top - RING - 8) * k) / 10), k === 5 ? 3 : 2, 1, 9);
    // The ring, open at the top.
    const ink = ring(i);
    field.rect(x - 2, top, wide + 4, RING, ink + 1);
    field.rect(x - 2, top, wide + 4, 1, ink);
    field.rect(x - 1, top + 1, wide + 2, 1, 1);
    field.rect(x - 2, top + 2, 1, RING - 2, ink);
    field.rect(x - 2, top + RING - 2, wide + 4, 2, ink + 2);
    field.rect(x + wide + 1, top + 1, 1, RING - 1, ink + 2);
  }
}
