// The vault of one address. A wallet is a chest that its worth rains into as coins: an empty one stays dark, a rich one
// runs over. A coin stands there itself, large as a wheel, and a program is a machine whose cogs turn.

import type { Box, Place, Show } from "./panorama";
import { Field, mix, noise } from "./pixels";
import { moon } from "./scenery";

export type Kind = "wallet" | "coin" | "program";
type Spot = { x: number; y: number; r: number };
type Coin = { x: number; y: number; falls: number; over?: boolean };

const [WIDE, HIGH, LID] = [92, 31, 25];
/** Coins of a chest that is as full as it gets, and what it is worth then. */
const [MOST, RICH] = [210, 6];
/** The half height of a coin that stands in the vault. */
const LARGE = 37;

export class Vault implements Show {
  glow = 5;
  stale = false;
  width = 0;
  height = 0;
  /** Where the page lays the pictures of coins: into the heap, or onto the large one. */
  spots: Spot[] = [];
  /** Seconds until the last coin lies still. */
  settles = 0;
  built?: () => void;
  private kind: Kind | null = null;
  private full = 0;
  private faces = 0;
  private x = 0;
  private floor = 0;
  private window = { x: 0, top: 0, half: 0, spring: 0, foot: 0 };
  private torches: [x: number, y: number][] = [];
  private candles: [x: number, y: number][] = [];
  private coins: Coin[] = [];
  private front = new Field(0, 0);
  private began = -1;

  /** What the address is, its worth in dollars if anybody knows it, and how many pictures of coins lie in the chest. */
  hold(kind: Kind, worth: number | null, faces: number) {
    [this.kind, this.faces] = [kind, faces];
    this.full = Math.min(Math.max(Math.log10((worth ?? 0) + 1), 0) / RICH, 1);
    this.began = -1;
    this.stale = true;
  }

  sky = (x: number, y: number) => this.open(x, y);

  build(still: Field, { room, phone }: Place) {
    const { width, height } = still;
    [this.width, this.height] = [width, height];
    this.x = Math.round(phone ? width / 2 : (room.left + room.right) / 2 + 4);
    this.floor = height - (phone ? 30 : 27);
    const { x, floor } = this;
    const half = phone ? 19 : 23;
    const top = floor - HIGH - LID - (phone ? 62 : 66);
    this.window = { x, top, half, spring: top + Math.round(half * 1.73), foot: floor - HIGH - LID + 1 };
    moon(still, x + 3, top + Math.round(half * 1.35), phone ? 14 : 17);
    this.torches = [[x - (phone ? 52 : 66), floor - 62], [x + (phone ? 52 : 66), floor - 62]];
    this.candles = phone ? [] : [[88, floor + 4], [96, floor + 8], [105, floor + 5]];
    this.wall(still, phone ? { left: 0, top: 0, right: 0, bottom: 0 } : room);
    this.ground(still);
    for (const [tx, ty] of this.torches) holder(still, tx, ty);
    for (const [i, [cx, cy]] of this.candles.entries()) candle(still, cx, cy, 9 + ((i * 5) % 9));
    if (!phone) skull(still, 70, floor + 1);
    if (this.kind === "wallet" || this.kind === null) this.chest(still);
    if (this.kind === "coin") still.rect(x - 34, floor - 1, 69, 6, 2), still.rect(x - 34, floor - 1, 69, 1, 9);
    this.fill(phone);
    this.built?.();
  }

  /** Whether one looks through the window there. */
  private open(px: number, py: number): boolean {
    const { x, top, half, spring, foot } = this.window;
    const dx = Math.abs(px - x);
    if (py < top || py > foot || dx > half) return false;
    return py >= spring || Math.hypot(dx + half, py - spring) <= half * 2;
  }

  private wall(still: Field, room: Box) {
    const { x, floor, torches, window: at } = this;
    for (let y = 0; y < floor; y++) {
      for (let px = 0; px < still.width; px++) {
        if (this.open(px, y)) continue;
        const near = this.open(px - 3, y) || this.open(px + 3, y) || this.open(px, y + 3) || this.open(px, y - 3);
        const rim = near && (this.open(px - 1, y) || this.open(px + 1, y) || this.open(px, y + 1) || this.open(px, y - 1));
        const course = Math.floor(y / 7);
        const along = px + (course & 1) * 8;
        const joint = y % 7 === 0 || along % 16 === 0;
        let shade = 0.75 + (noise(Math.floor(along / 16) * 57 + course * 391) - 0.5) * 0.7 + (px > room.left ? 0.5 : 0);
        for (const [tx, ty] of torches) shade += 4.6 * Math.exp(-Math.hypot(px - tx, (y - ty) * 0.85) / 22);
        // The moon falls through the window onto what stands under it.
        if (y > at.foot - 26 && Math.abs(px - x) < at.half + (y - at.foot + 26) * 0.6) shade += 0.9;
        if (joint) shade -= 1.1;
        else if (y % 7 === 1) shade += 0.35;
        if (near) shade = 3.4 + (y % 5 === 0 ? -1.4 : 0);
        still.dot(px, y, rim ? (px > x ? 8 : 11) : mix(Math.max(shade, 0), px, y));
      }
    }
    // Iron in the window.
    for (let y = at.top; y <= at.foot; y++) for (const bar of [x - Math.round(at.half / 3), x + Math.round(at.half / 3)]) if (this.open(bar, y)) still.dot(bar, y, 0);
    for (const y of [at.spring + 1, at.spring + 17]) for (let px = x - at.half; px <= x + at.half; px++) if (this.open(px, y)) still.dot(px, y, 0);
  }

  private ground(still: Field) {
    const { x, floor } = this;
    for (let y = floor; y < still.height; y++) {
      const deep = (y - floor + 5) / 5;
      const row = Math.floor(Math.log2(deep) * 2.2);
      const edge = Math.floor(Math.log2((y - floor + 4) / 5) * 2.2) !== row;
      for (let px = 0; px < still.width; px++) {
        const along = (px - x) / deep + (row & 1) * 11;
        const joint = Math.abs(along % 22) < 0.8 / deep || edge;
        const lit = 3.4 * Math.exp(-(((px - x) / 62) ** 2) - ((y - floor - 7) / 16) ** 2);
        still.dot(px, y, mix(Math.max(1.3 + lit + (noise(Math.floor(along / 22) * 31 + row * 77) - 0.5) * 0.8 - (joint ? 1.3 : 0), 0), px, y));
      }
    }
    still.rect(0, floor, still.width, 1, 5);
  }

  /** The chest stands open. Its lid is part of the wall behind, its front is laid over the coins. */
  private chest(still: Field) {
    const { x, floor } = this;
    const rim = floor - HIGH + 6;
    for (let j = 0; j < LID; j++) {
      const out = Math.round((WIDE >> 1) * Math.sqrt(1 - ((LID - j) / (LID + 3)) ** 4 * 0.22) - 1);
      const y = rim - LID + j;
      for (let k = -out; k <= out; k++) {
        const band = Math.abs(Math.abs(k) - 27) < 3;
        const edge = j < 2 || Math.abs(k) > out - 2;
        still.dot(x + k, y, edge ? (j === 0 ? 12 : k < 0 ? 9 : 6) : band ? 4 : mix(1.2 + (j / LID) * 0.8, x + k, y));
      }
    }
    const front = new Field(WIDE + 4, HIGH + 1);
    for (let y = 0; y < HIGH; y++) {
      const inside = y < 6;
      const out = (WIDE >> 1) + (y >= 6 && y < 9 ? 1 : 0);
      for (let k = -out; k <= out; k++) {
        if (inside && Math.abs(k) < out - 2) continue;
        const band = Math.abs(Math.abs(k) - 27) < 3 || Math.abs(k) > out - 5;
        const plank = (y - 9) % 7 === 0;
        const near = 1 - Math.abs(k + 16) / WIDE;
        let shade = band ? 5.6 + near * 2.4 : 3.2 + near * 2.2 + (noise(k * 0.6 + y * 91) - 0.5) * 0.9;
        if (plank && !band) shade = 1.4;
        if (y === 6) shade = 12;
        else if (y === 7 || y === 8) shade = 8.4;
        else if (y > HIGH - 3) shade = band ? 5 : 2;
        if (inside) shade = 6;
        front.dot(k + (WIDE >> 1) + 2, y, mix(shade, k + 128, y));
      }
    }
    for (const k of [-27, 27]) for (let y = 11; y < HIGH - 3; y += 6) front.dot(k + (WIDE >> 1) + 2, y, 12);
    // The lock.
    const middle = (WIDE >> 1) + 2;
    front.rect(middle - 6, 7, 13, 12, 1);
    front.rect(middle - 5, 7, 11, 11, 10);
    front.rect(middle - 5, 7, 11, 1, 13);
    front.rect(middle + 4, 8, 1, 10, 8);
    front.rect(middle - 1, 10, 3, 3, 1);
    front.rect(middle, 13, 1, 3, 1);
    this.front = front;
    for (let k = -(WIDE >> 1) - 2; k <= (WIDE >> 1) + 2; k++) still.dot(x + k, floor + 1, 0);
  }

  /** Lays out where every coin will lie, the lowest first, and where the pictures go. */
  private fill(phone: boolean) {
    const { x, floor, full, kind } = this;
    this.coins = [];
    this.spots = [];
    if (kind === "coin") this.spots = [{ x, y: floor - LARGE - 1, r: LARGE - 7 }];
    if (kind === "program" || kind === null) return;
    const many = Math.round((kind === "coin" ? 0.42 : 1) * MOST * full ** 1.25);
    const rim = floor - HIGH + 6;
    const heap = kind === "coin" ? 9 : full * 27;
    for (let i = 0; i < many; i++) {
      const up = i / Math.max(many, 1);
      const reach = kind === "coin" ? 62 - up * 20 : (WIDE / 2 - 7) * Math.sqrt(Math.max(1 - up * 0.86, 0.04));
      const side = (noise(i * 5 + 3) * 2 - 1) * reach;
      if (kind === "coin" && Math.abs(side) < 24) continue;
      this.coins.push({ x: Math.round(x + side), y: Math.round(kind === "coin" ? floor + 7 - up * heap * (1 - Math.abs(side) / 90) : rim + 5 - up * heap * (1 - (Math.abs(side) / WIDE) ** 2) - noise(i * 5 + 4) * 2), falls: i / 95 });
    }
    // What does not fit into it hangs over its front and lies on the ground.
    if (kind === "wallet" && full > 0.72) for (let i = 0; i < (full - 0.72) * 170; i++) {
      const [side, out] = [noise(i * 3 + 700) > 0.5 ? 1 : -1, noise(i * 3 + 701)];
      const over = i % 3 === 0;
      this.coins.push(over
        ? { x: Math.round(x + side * (12 + out * 26)), y: Math.round(rim - 1 + noise(i * 3 + 702) ** 2 * 9), falls: many / 95 + i * 0.03, over }
        : { x: Math.round(x + side * (WIDE / 2 + 3 + out ** 1.6 * 26)), y: Math.round(floor + 3 + noise(i * 3 + 702) * 11), falls: many / 95 + i * 0.03 });
    }
    this.settles = this.coins.reduce((last, { falls }) => Math.max(last, falls), 0) + 0.7;
    if (kind === "wallet" && full > 0.05) {
      const r = phone ? 11 : 9;
      const top = rim - heap;
      this.spots = [{ x, y: top - r + 7, r }, { x: x - r * 2 - 5, y: top - r + 13, r }, { x: x + r * 2 + 5, y: top - r + 12, r }].slice(0, this.faces).map((spot) => ({ ...spot, y: Math.round(Math.min(spot.y, rim - r - 1)) }));
    }
  }

  paint(field: Field, seconds: number) {
    if (this.began < 0) this.began = seconds;
    const since = seconds - this.began;
    const { x, floor, kind, full } = this;
    for (const [i, [tx, ty]] of this.torches.entries()) flame(field, tx, ty - 5, 9, seconds + i * 1.7);
    for (const [i, [cx, cy]] of this.candles.entries()) flame(field, cx + 1, cy - 9 - ((i * 5) % 9) - 1, 4, seconds * 1.1 + i * 2.3);
    this.air(field, seconds);
    if (kind === "program") return this.machine(field, seconds);
    this.rain(field, since, false);
    if (kind === "coin") {
      for (let dy = -LARGE; dy <= LARGE; dy++) {
        for (let dx = -LARGE; dx <= LARGE + 5; dx++) {
          const [face, back] = [Math.hypot(dx, dy), Math.hypot(dx - 5, dy)];
          if (face > LARGE + 0.3 && back > LARGE + 0.3) continue;
          const light = (-dx * 0.6 - dy * 0.8) / LARGE;
          const y = floor - LARGE - 1 + dy;
          if (face > LARGE + 0.3) field.dot(x + dx, y, (dy & 1) === 0 ? 4 : 7);
          else field.dot(x + dx, y, face > LARGE - 1.4 ? (light > -0.2 ? 13 : 9) : face > LARGE - 6 ? mix(10 + light * 2, x + dx, y) : face > LARGE - 7.2 ? 5 : 1);
        }
      }
    } else if (this.front.width) {
      for (const { x: sx, y: sy, r } of since > this.settles ? this.spots : []) ring(field, sx, sy, r + 2);
      field.lay(this.front, x - (WIDE >> 1) - 2, floor - HIGH);
      this.rain(field, since, true);
    }
    // Light runs over the coins.
    const shown = this.coins.length;
    for (let i = 0; i < Math.min(shown / 14, 9); i++) {
      const beat = Math.floor(seconds * 0.7 + i * 0.37);
      const coin = this.coins[Math.floor(noise(beat * 13 + i * 101) * shown)];
      const at = (seconds * 0.7 + i * 0.37) % 1;
      if (at > 0.34 || since < coin.falls + 1.2 || (kind === "wallet" && coin.y > floor - HIGH + 5 && Math.abs(coin.x - x) < WIDE / 2)) continue;
      const long = at < 0.1 || at > 0.24 ? 1 : 2;
      field.rect(coin.x - long, coin.y, long * 2 + 1, 1, 13);
      field.rect(coin.x, coin.y - long, 1, long * 2 + 1, 13);
    }
    // Nobody lives in an empty chest but a moth.
    if (kind === "wallet" && full < 0.05) {
      const [mx, my] = [x + Math.sin(seconds * 0.9) * 24 + Math.sin(seconds * 2.3) * 5, floor - HIGH - 12 + Math.sin(seconds * 1.7) * 9];
      const wide = Math.floor(seconds * 9) % 2 ? 2 : 1;
      field.rect(Math.round(mx) - wide, Math.round(my) - 1, wide, 2, 11);
      field.rect(Math.round(mx) + 1, Math.round(my) - 1, wide, 2, 11);
      field.dot(Math.round(mx), Math.round(my), 6);
    }
  }

  private rain(field: Field, since: number, over: boolean) {
    for (const coin of this.coins) {
      const falling = since - coin.falls;
      if (falling < 0 || !!coin.over !== over) continue;
      const y = Math.min(coin.y, coin.y - 95 + 210 * falling * falling);
      if (y > 2) disc(field, coin.x, Math.round(y));
    }
  }

  /** Dust in the light of the window, sparks over the torches, and now and then a rat that wants to be somewhere else. */
  private air(field: Field, seconds: number) {
    const { x, floor, window: at } = this;
    for (let i = 0; i < 16; i++) {
      const way = (seconds * (0.035 + noise(i * 7) * 0.03) + noise(i * 7 + 1)) % 1;
      const y = Math.round(at.foot + 2 + way * (floor - at.foot - 4));
      field.dot(Math.round(x + (noise(i * 7 + 2) * 2 - 1) * (at.half + way * 30) + Math.sin(seconds + i) * 2), y, way < 0.15 || way > 0.85 ? 5 : 9);
    }
    for (const [i, [tx, ty]] of this.torches.entries()) for (let k = 0; k < 4; k++) {
      const way = (seconds * 0.55 + k * 0.27 + i * 0.13) % 1;
      field.dot(Math.round(tx + Math.sin(k * 9 + seconds * 2) * (1 + way * 5)), Math.round(ty - 14 - way * 20), way < 0.4 ? 11 : way < 0.7 ? 8 : 5);
    }
    const run = (seconds % 17) / 5;
    if (run < 1) rat(field, Math.round(-12 + run * (field.width + 24)), floor + 12, Math.floor(seconds * 14) % 2);
  }

  /** Three cogs that drive each other. */
  private machine(field: Field, seconds: number) {
    const { x, floor } = this;
    cog(field, x - 22, floor - 30, 27, 14, seconds * 0.5);
    cog(field, x + 23, floor - 41, 17, 9, -seconds * 0.5 * (14 / 9) + 0.2);
    cog(field, x + 26, floor - 12, 11, 6, seconds * 0.5 * (14 / 6) + 0.1);
  }
}

const DISC = [[2, 3], [0, 7], [0, 7], [2, 3]] as const;

/** A coin that lies flat. */
function disc(field: Field, x: number, y: number) {
  DISC.forEach(([from, wide], j) => {
    for (let k = 0; k < wide; k++) field.dot(x - 3 + from + k, y - 2 + j, j === 3 ? 7 : j === 0 ? 13 : k === 0 || (j === 2 && k > 3) ? 9 : 11);
  });
  field.rect(x - 3, y + 1, 7, 1, 6);
}

/** The rim of a coin that shows its face. */
function ring(field: Field, x: number, y: number, r: number) {
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r + 1; dx++) {
    const far = Math.hypot(dx, dy);
    if (far <= r + 0.3) field.dot(x + dx, y + dy, far > r - 1 ? (dx + dy > r * 0.5 ? 8 : 13) : 1);
    else if (Math.hypot(dx - 1, dy) <= r + 0.3) field.dot(x + dx, y + dy, 6);
  }
}

function rat(field: Field, x: number, y: number, step: number) {
  field.rect(x, y - 3, 6, 3, 1);
  field.rect(x + 6, y - 3, 3, 2, 2);
  field.rect(x + 1, y - 4, 4, 1, 7);
  field.dot(x + 6, y - 4, 7);
  field.dot(x + 7, y - 3, 11);
  field.rect(x - 5, y - 1, 5, 1, 5);
  field.dot(x + 1 + step, y, 0);
  field.dot(x + 5 - step, y, 0);
}

function cog(field: Field, x: number, y: number, r: number, teeth: number, turn: number) {
  for (let dy = -r - 3; dy <= r + 3; dy++) {
    for (let dx = -r - 3; dx <= r + 3; dx++) {
      const far = Math.hypot(dx, dy);
      const angle = Math.atan2(dy, dx) - turn;
      const out = Math.cos(angle * teeth) > 0.1 ? r + 3 : r - 0.5;
      if (far > out) continue;
      const light = (-dx * 0.5 - dy * 0.85) / r;
      const hole = far < r * 0.2 || (far > r * 0.42 && far < r * 0.7 && Math.cos(angle * 5) > -0.25);
      if (hole) continue;
      field.dot(x + dx, y + dy, far > out - 1.3 ? (light > 0 ? 12 : 7) : mix(6.2 + light * 2.4 - (far < r * 0.42 ? 0.9 : 0), x + dx, y + dy));
    }
  }
}

function flame(field: Field, x: number, y: number, high: number, seconds: number) {
  const tall = high * (0.86 + 0.14 * Math.sin(seconds * 11) + 0.08 * Math.sin(seconds * 23));
  for (let j = 0; j < tall; j++) {
    const up = j / tall;
    const half = (high * 0.3) * Math.sin(Math.min(up * 1.25 + 0.42, 1) * Math.PI * 0.5) * (1 - up ** 2.2);
    const lean = Math.sin(seconds * 6 + j * 0.45) * up * 1.4;
    for (let k = Math.round(-half); k <= Math.round(half); k++) field.dot(Math.round(x + k + lean), y - j, Math.abs(k) < half * 0.5 && up < 0.55 ? 13 : up < 0.75 && Math.abs(k) < half * 0.9 ? 11 : 9);
  }
}

function holder(still: Field, x: number, y: number) {
  still.rect(x - 3, y - 4, 7, 3, 3);
  still.rect(x - 3, y - 4, 7, 1, 8);
  still.rect(x - 2, y - 1, 5, 3, 2);
  still.rect(x - 1, y + 2, 3, 11, 2);
  still.rect(x - 1, y + 2, 1, 11, 6);
  still.rect(x - 4, y + 12, 9, 2, 3);
}

function candle(still: Field, x: number, y: number, high: number) {
  still.rect(x - 1, y - high, 5, high, 8);
  still.rect(x - 1, y - high, 1, high, 10);
  still.rect(x - 1, y - high, 5, 1, 12);
  still.rect(x + 2, y - high + 1, 1, 4, 11);
  still.rect(x - 4, y - 1, 11, 2, 3);
  still.rect(x - 4, y - 1, 11, 1, 6);
}

function skull(still: Field, x: number, y: number) {
  const rows = ["..bbbbbb..", ".bccccccb.", "bccccccccb", "bcccccccca", "bc00cc00ca", "bc00cc00ca", "acccc0ccca", ".acccccca.", "..c0c0c0..", "..a0a0a0.."];
  rows.forEach((row, j) => [...row].forEach((ink, k) => ink !== "." && still.dot(x + k, y - 10 + j, ink === "0" ? 0 : ink === "b" ? 11 : ink === "c" ? 10 : 8)));
}
