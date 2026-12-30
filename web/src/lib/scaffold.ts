// The night of /record: a scaffold on the town square. The record comes down from its roll, the blade cuts it into its parts,
// and every part is nailed to the board. A square is a byte, the larger the darker, and black where we left it out.

import type { Field as Part } from "./feed-types";
import type { Place, Show } from "./panorama";
import { type Field, mix, noise } from "./pixels";

/** Bytes in a row, pixels from one to the next, and rows that a piece has at most. */
const ROW = 8;
const PITCH = 4;
const ROWS = 8;
/** Pixels across a piece, the least and the most between two on the board, and from the board's edge to the first. */
export const PIECE = 35;
const GAP = [3, 9];
export const EDGE = { x: 5, y: 9 };
/** Seconds from one cut to the next, and before the first of them. */
export const BEAT = 0.46;
export const LEAD = 0.75;
/** Seconds the paper moves on, the blade falls and rises, and a piece flies. */
const MOVE = 0.2;
const FALL = 0.09;
const RISE = 0.26;
const FLY = 0.5;
/** Pixels from the ground to the cut: the longest piece and the wood under it. */
const CUT = 45;

/** Where a part hangs: in which of the two columns, how far down, and how high it is. */
export type Seat = { column: number; top: number; high: number };

/** The places of all parts on a board with room for `room` pixels below each other. */
export function seats(parts: Part[], room: number): Seat[] {
  const highs = parts.map(([, hex]) => Math.max(Math.min(Math.ceil(hex.length / 2 / ROW), ROWS) * PITCH + 3, 11));
  const total = (some: number[]) => some.reduce((sum, high) => sum + high, 0);
  // The first column gets as many as fill half of it.
  let first = 0;
  while (first < highs.length && total(highs.slice(0, first + 1)) - highs[first] / 2 <= total(highs) / 2) first++;
  return [highs.slice(0, first), highs.slice(first)].flatMap((some, column) => {
    const gap = Math.min(Math.max(Math.floor((room - total(some)) / Math.max(some.length - 1, 1)), GAP[0]), GAP[1]);
    return some.map((high, i) => ({ column, top: total(some.slice(0, i)) + i * gap, high }));
  });
}

export class Scaffold implements Show {
  glow = 3;
  /** The part that the reader looks at. */
  chosen = -1;
  private parts: Part[] = [];
  private bytes: number[][] = [];
  private seats: Seat[] = [];
  private start = -Infinity;
  private width = 0;
  private x = 0;
  private top = 0;
  private ground = 0;
  private board = { x: 0, y: 0, wide: 1, high: 1 };
  private torch: { x: number; y: number } | null = null;

  /** Another record is cut from now on. `calm` nails all of it to the board at once. */
  cut(parts: Part[], seconds: number, calm: boolean) {
    this.bytes = parts.map(([, hex]) => (hex.match(/../g) ?? []).slice(0, ROW * ROWS).map((pair) => (pair === "--" ? -1 : parseInt(pair, 16))));
    this.parts = parts;
    this.nail();
    this.start = calm ? -Infinity : seconds + LEAD;
  }

  private nail() {
    this.seats = seats(this.parts, this.board.high - 2 * EDGE.y);
  }

  /** The part at a place in the picture, or -1. */
  at(x: number, y: number): number {
    return this.seats.findIndex((seat, i) => {
      const [left, top] = this.place(i);
      return x >= left - 1 && x < left + PIECE + 1 && y >= top - 2 && y < top + seat.high + 2;
    });
  }

  /** Pixels across the picture. */
  get across() {
    return this.width;
  }

  /** Where a part hangs in the picture. */
  private place(i: number): [x: number, y: number] {
    const { column, top } = this.seats[i];
    return [Math.round(this.board.x + EDGE.x + column * (this.board.wide / 2 - 4)), this.board.y + EDGE.y + top];
  }

  sky(x: number, y: number) {
    const { board } = this;
    return y < this.ground - 30 && !(x > board.x - 5 && x < board.x + board.wide + 5) && Math.abs(x - this.x) > 26;
  }

  build(still: Field, { words, room, phone }: Place) {
    this.width = still.width;
    this.ground = still.height - (phone ? 11 : 15);
    this.x = phone ? room.left + 28 : words.left + 44;
    this.top = (phone ? room.top + 5 : words.bottom + 3) + 6;
    const beside = phone ? 62 : 0;
    const from = room.top + (phone ? 6 : 1);
    this.board = { x: room.left + beside, y: from, wide: room.right - room.left - beside, high: this.ground - from - 7 };
    this.nail();
    this.torch = phone ? null : { x: room.left - 13, y: this.ground - 50 };
    const { ground, board, torch, x: gx, top } = this;

    // Roofs of the town, and the stones of the square.
    for (let x = 0, i = 0; x < still.width; i++) {
      const wide = 12 + Math.floor(noise(i * 7 + 500) * 13);
      const high = 16 + Math.floor(noise(i * 7 + 501) * 20);
      for (let dx = 0; dx < wide; dx++) {
        const roof = Math.round(high + 7 - Math.abs(dx - wide / 2) * 1.3);
        for (let y = ground - Math.max(roof, high - 3); y < ground; y++) still.dot(x + dx, y, y === ground - roof ? 3 : 1);
      }
      if (noise(i * 7 + 502) > 0.45) still.rect(x + (wide >> 1) - 1, ground - high + 7, 2, 3, 7);
      x += wide;
    }
    for (let y = ground; y < still.height; y++) {
      for (let x = 0; x < still.width; x++) {
        const row = Math.floor((y - ground) / 4);
        const joint = (y - ground) % 4 === 0 || (x + row * 5) % 11 === 0;
        still.dot(x, y, y === ground ? 5 : joint ? 1 : noise(row * 97 + Math.floor((x + row * 5) / 11) * 13) > 0.6 ? 3 : 2);
      }
    }
    if (torch) {
      for (let y = torch.y - 50; y < ground + 8; y++) {
        for (let x = torch.x - 54; x < torch.x + 54; x++) {
          const shade = 4.2 * Math.exp(-Math.hypot(x - torch.x, (y - torch.y) * 0.9) / 13);
          if (shade > 0.35 && x >= 0) still.dot(x, y, mix(Math.min(still.at[y * still.width + x] + shade, 8), x, y));
        }
      }
      still.rect(torch.x - 1, torch.y + 4, 3, ground - torch.y - 3, 4);
      still.rect(torch.x - 1, torch.y + 4, 1, ground - torch.y - 3, 7);
      still.rect(torch.x - 3, torch.y + 1, 7, 4, 6);
      still.rect(torch.x - 3, torch.y + 1, 7, 1, 9);
    }

    // The board, on two legs and under a small roof.
    for (const x of [board.x + 8, board.x + board.wide - 12]) still.rect(x, board.y + board.high, 4, ground - board.y - board.high + 1, 3);
    for (let y = 0; y < board.high; y++) {
      for (let x = 0; x < board.wide; x++) {
        const edge = x < 2 || y < 2 || x >= board.wide - 2 || y >= board.high - 2;
        const plank = Math.floor(x / 14);
        still.dot(board.x + x, board.y + y, edge ? (x === 0 || y === 0 ? 7 : 5) : x % 14 === 0 ? 1 : noise(plank * 31 + ((y + plank * 9) >> 3) * 7 + (x & 3) * 3) > 0.93 ? 3 : 2);
      }
    }
    still.rect(board.x - 4, board.y - 3, board.wide + 8, 3, 4);
    still.rect(board.x - 4, board.y - 3, board.wide + 8, 1, 8);

    // The scaffold: a floor with steps, two posts, the beam, and the roll above it.
    still.rect(gx - 34, ground - 6, 68, 7, 3);
    still.rect(gx - 34, ground - 6, 68, 1, 8);
    for (let x = gx - 28; x < gx + 34; x += 9) still.rect(x, ground - 5, 1, 6, 1);
    still.rect(gx + 34, ground - 3, 7, 4, 3);
    still.rect(gx + 34, ground - 3, 7, 1, 7);
    for (const x of [gx - 25, gx + 20]) {
      still.rect(x, top, 6, ground - 6 - top, 4);
      still.rect(x, top, 1, ground - 6 - top, 8);
      still.rect(x + 5, top, 1, ground - 6 - top, 2);
      for (let y = top + 5; y < ground - 9; y += 5) if (noise(y * 3 + x) > 0.4) still.rect(x + 2 + Math.floor(noise(y + x) * 2), y, 1, 3, 3);
      const out = x < gx ? -1 : 1;
      still.line(x + (out < 0 ? 0 : 5), ground - 24, x + (out < 0 ? 0 : 5) + out * 8, ground - 7, 5);
    }
    const roll = [9, 12, 13, 12, 11, 9];
    roll.forEach((ink, j) => still.rect(gx - 17, top - 6 + j, PIECE, 1, ink));
    for (const x of [gx - 20, gx + 18]) still.rect(x, top - 6, 3, 6, 6);
    still.rect(gx - 29, top, 58, 7, 5);
    still.rect(gx - 29, top, 58, 1, 9);
    still.rect(gx - 29, top + 6, 58, 1, 2);
  }

  paint(field: Field, seconds: number, _step: number) {
    const { x: gx, top, ground, seats, start } = this;
    const line = ground - CUT;
    const parts = seats.length;
    const since = seconds - start;
    // The cut that is next, and the time since the last one.
    const next = since === Infinity ? parts : Math.min(Math.max(Math.floor((since - FALL) / BEAT) + 1, 0), parts);
    const last = next > 0 ? since - (next - 1) * BEAT - FALL : Infinity;

    // The paper hangs behind the blade, the first part lowest.
    if (next < parts && parts) {
      const wait = next * BEAT - since;
      const goes = Math.min(Math.max(1 - wait / MOVE, 0), 1);
      let foot = line + Math.round(seats[next].high * goes * goes * (3 - 2 * goes));
      if (next === 0) foot -= Math.round(Math.max((wait - MOVE) / (LEAD - MOVE), 0) ** 2 * (line - top));
      for (let i = next; i < parts && foot > top; i++) {
        foot -= seats[i].high;
        this.piece(field, gx - 17, foot, i, 0, top + 7);
      }
    }

    const falls = Math.min(Math.max((since - next * BEAT) / FALL, 0), 1);
    const rises = Math.min(Math.max((last - 0.05) / RISE, 0), 1);
    const low = next < parts && falls > 0 ? falls * falls : 1 - rises * rises * (3 - 2 * rises);
    this.blade(field, Math.round(top + 9 + (line - 20 - top - 9) * low), seconds, low === 0);

    for (let i = 0; i < next; i++) {
      const flies = since === Infinity ? 1 : Math.min((since - i * BEAT - FALL) / FLY, 1);
      const [x, y] = this.place(i);
      const t = 1 - (1 - flies) ** 2;
      this.piece(field, Math.round(gx - 17 + (x - gx + 17) * t), Math.round(line + (y - line) * t - Math.sin(flies * Math.PI) * 15), i, flies < 1 ? 0 : i === this.chosen ? 2 : 1);
    }

    if (this.torch) this.flame(field, this.torch.x, this.torch.y, seconds);
    this.crowd(field, seconds, Math.max(1 - last / 0.35, 0));
  }

  /** A part of the record. `nailed` is 1 on the board, and 2 for the one that is looked at. Nothing of it shows above `from`. */
  private piece(field: Field, x: number, y: number, i: number, nailed: number, from = 0) {
    const { high } = this.seats[i];
    const bytes = this.bytes[i];
    const lift = nailed === 2 ? 1 : 0;
    const put = (left: number, top: number, wide: number, tall: number, ink: number) => {
      const above = Math.max(from - top, 0);
      if (above < tall) field.rect(left, top + above, wide, tall - above, ink);
    };
    if (nailed) field.rect(x + 1 + lift, y + 1 + lift, PIECE, high, 0);
    [x, y] = [x - lift, y - lift];
    put(x, y, PIECE, high, nailed === 2 ? 13 : 12);
    put(x, y + high - 1, PIECE, 1, 10);
    put(x + PIECE - 1, y, 1, high, 11);
    const rows = Math.ceil(bytes.length / ROW);
    const head = y + ((high - rows * PITCH + 1) >> 1);
    bytes.forEach((byte, k) => put(x + 2 + (k % ROW) * PITCH, head + Math.floor(k / ROW) * PITCH, 3, 3, byte < 0 ? 1 : byte === 0 ? 11 : 10 - Math.floor((byte / 256) * 6)));
    if (nailed) {
      field.rect(x + (PIECE >> 1) - 1, y - 1, 3, 3, 8);
      field.dot(x + (PIECE >> 1) - 1, y - 1, 11);
    }
  }

  /** The blade under its weight, on a rope. It is never quite clean. */
  private blade(field: Field, y: number, seconds: number, rests: boolean) {
    const { x: gx, top, ground } = this;
    field.rect(gx, top + 7, 1, Math.max(y - top - 7, 0), 10);
    field.rect(gx - 19, y, 39, 6, 3);
    field.rect(gx - 19, y, 39, 1, 7);
    field.rect(gx - 19, y + 5, 39, 1, 1);
    for (let dx = 0; dx < 37; dx++) {
      const long = Math.round(18 - dx * 0.27);
      const wet = 2 + Math.round(noise(dx * 5 + 70) * 3.4);
      for (let j = 0; j < long; j++) field.dot(gx - 18 + dx, y + 6 + j, j >= long - wet ? (j === long - 1 ? 9 : 8) : (dx + j) % 23 < 2 ? 13 : dx + j * 0.6 > 34 ? 10 : j < 2 ? 11 : 12);
    }
    if (!rests) return;
    for (let i = 0; i < 3; i++) {
      const t = (seconds * 0.55 + i / 3) % 1;
      const dx = [4, 15, 27][i];
      const from = y + 6 + Math.round(18 - dx * 0.27);
      const fall = Math.max(t - 0.45, 0) / 0.55;
      const at = from + Math.round((ground - 7 - from) * fall * fall);
      field.rect(gx - 18 + dx, t < 0.45 ? from : at, 1, t < 0.45 ? 1 + Math.round(t * 4) : 3, 9);
    }
    // What fell down before.
    field.rect(gx - 16, ground - 7, 29, 1, 8);
    field.rect(gx - 9, ground - 8, 15, 1, 8);
    field.rect(gx - 5, ground - 8, 5, 1, 10);
  }

  private flame(field: Field, x: number, y: number, seconds: number) {
    const beat = Math.floor(seconds * 11);
    const tall = 10 + Math.round(Math.sin(seconds * 6.1) + noise(beat) * 2);
    for (let j = 0; j < tall; j++) {
      const t = j / tall;
      const half = 3.4 * Math.sin(Math.min(t * 2.4 + 0.55, Math.PI));
      const sway = Math.sin(seconds * 5 + j * 0.5) * t * 1.8;
      for (let dx = -4; dx <= 4; dx++) {
        const off = Math.abs(dx - sway);
        if (off < half) field.dot(x + dx, y - j, off < half * 0.45 && t < 0.6 ? 13 : off < half * 0.75 ? 11 : 9);
      }
    }
  }

  /** The heads of those who watch. They jump at every cut. */
  private crowd(field: Field, seconds: number, joy: number) {
    for (let i = 0; i * 12 < field.width + 8; i++) {
      const x = i * 12 + Math.floor(noise(i * 9 + 800) * 7) - 3;
      const r = 5;
      const bob = Math.sin(seconds * (1.1 + noise(i * 9 + 802)) + i * 2) * 0.8 - joy * 4 * noise(i * 9 + 803);
      const y = Math.round(field.height - 9 + noise(i * 9 + 804) * 5 + bob);
      // Shoulders, and a head with the light of the square around it.
      field.rect(x - r - 1, y + r, r * 2 + 3, 12, 0);
      field.rect(x - r - 1, y + r, r * 2 + 3, 1, 4);
      for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) if (Math.hypot(dx, dy) < r - 0.2) field.dot(x + dx, y + dy, Math.hypot(dx, dy) > r - 1.3 && dy < 1 ? 6 : 0);
      const kind = noise(i * 9 + 805);
      if (kind > 0.82) {
        // A pointed hat.
        for (let j = 0; j < 8; j++) {
          field.rect(x - 4 + (j >> 1), y - r + 1 - j, 9 - j, 1, 0);
          field.dot(x - 4 + (j >> 1), y - r + 1 - j, 6);
        }
        field.rect(x - r - 2, y - r + 2, r * 2 + 5, 1, 6);
      } else if (kind < 0.16) {
        // A fork.
        const [fx, fy] = [x + r + 3, y - 15];
        field.rect(fx, fy, 1, 22, 4);
        field.rect(fx - 2, fy, 5, 1, 6);
        for (const dx of [-2, 0, 2]) field.rect(fx + dx, fy - 4, 1, 4, 8);
      }
    }
  }
}
